/// <reference types="node" />
// "Add to Library" — a signed-in member's copy action inside the Settings
// popover, and the visitor's Sign in row that returns them to the gallery.
// The member is the seeded retention account (`retention-qa`, free tier,
// no galleries): adopting mints its first gallery, so the spec also proves
// the copy lands editable and openable.

import { test as base, expect } from "@playwright/test";
import { showChrome } from "./playwright-helpers";
import { readFileSync } from "node:fs";
import { SignJWT } from "jose";

const MEMBER_ACCOUNT = "dbid:AAATESTretention";

const devEnv = (() => {
  const env: Record<string, string> = {};
  try {
    for (const line of readFileSync(new URL("../.env.local", import.meta.url), "utf8").split("\n")) {
      const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
      if (match) env[match[1]] = match[2].replace(/^"(.*)"$/, "$1");
    }
  } catch {
    // .env.local exists only in a dev checkout.
  }
  return env;
})();

const sessionSecret = process.env.HOST_API_JWT_SECRET ?? devEnv.HOST_API_JWT_SECRET ?? "";
const sessionCookie = async (accountId: string): Promise<string> =>
  `manorama_session=${await new SignJWT({ sub: accountId })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("2h")
    .sign(new TextEncoder().encode(sessionSecret))}`;

const test = base.extend({
  context: async ({ context }, use) => {
    await context.setExtraHTTPHeaders({ Cookie: await sessionCookie(MEMBER_ACCOUNT) });
    await use(context);
  },
});

const BASE = process.env.GALLERY_URL ?? "http://localhost:8787";
const OWNER = process.env.GALLERY_OWNER ?? "thecontrarian";
const SLUG = process.env.GALLERY_SLUG ?? "dev-dropbox";
const GALLERY = `${BASE}/${OWNER}/${SLUG}`;

test.beforeEach(async ({ request, page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const reset = await request.post(`${BASE}/.dev-seed/reset`);
  expect(reset.status(), "dev seed reset — is this `bun run dev`?").toBe(204);
});

const enter = async (page: import("@playwright/test").Page, url = GALLERY) => {
  await page.goto(url, { waitUntil: "domcontentloaded" });
  const curtain = page.locator("[data-curtain]");
  if (await curtain.isVisible()) await curtain.click();
  await showChrome(page);
};

const openSettings = async (page: import("@playwright/test").Page) => {
  await page.locator("[data-chrome-bottom]").getByRole("button", { name: "Gallery Settings" }).click();
  const popover = page.getByRole("dialog", { name: "Gallery Settings" });
  await expect(popover).toBeVisible();
  return popover;
};

test.describe("the role rows in the Settings popover", () => {
  test("a member adds the gallery to their own library and lands on the copy", async ({ page }) => {
    await enter(page);
    const popover = await openSettings(page);
    const row = popover.getByRole("button", { name: "Add to Library" });
    await expect(row).toBeVisible();
    await row.click();
    // The copy lands under the member's slug — dev-dropbox's title slugs
    // to `kashmir` — and the member is its owner now: the popover's
    // management rows are theirs.
    await page.waitForURL(/\/retention-qa\/kashmir$/, { timeout: 15_000, waitUntil: "commit" });
    await enter(page, page.url());
    const owned = await openSettings(page);
    // The owner's management drills one level into More Settings — the
    // owner panel there hosts the rows the Library sheet does.
    await owned.getByRole("button", { name: "More Settings", exact: true }).click();
    // Both sheet layers stay mounted through the drill — scope to the
    // drilled layer's title rather than the shared .m-owner-panel class.
    await expect(owned.locator(".m-owner-panel-title")).toBeVisible();
    await expect(owned.getByRole("button", { name: "Remove from Library" })).toBeVisible();
    await expect(owned.getByRole("button", { name: "Manage gallery" })).toHaveCount(0);
    await expect(owned.getByRole("button", { name: "Add to Library" })).toHaveCount(0);
  });

  test("a gallery-cap refusal explains the limit and links to the existing allowance and upgrade surface", async ({ page }) => {
    await page.route('**/api/galleries/adopt', (route) => route.fulfill({ status: 403, json: {
      code: 'GALLERY_LIMIT', error: 'Free accounts can have up to 9 galleries. Remove a gallery or upgrade to Visionary to add another.',
    } }));
    await enter(page);
    const popover = await openSettings(page);
    await popover.getByRole('button', { name: 'Add to Library', exact: true }).click();
    await expect(popover.getByRole('alert')).toContainText('Free accounts can have up to 9 galleries');
    await expect(popover.getByRole('link', { name: 'View allowance' })).toHaveAttribute('href', '/retention-qa?settings=1');
    await expect(page).toHaveURL(GALLERY);
  });

  test("a second adopt resolves to the existing copy, not a duplicate", async ({ page }) => {
    await enter(page);
    const popover = await openSettings(page);
    const row = popover.getByRole("button", { name: "Add to Library" });
    await row.click();
    await page.waitForURL(/\/retention-qa\/kashmir$/, { timeout: 15_000, waitUntil: "commit" });
    // Back on the owner's original — adopting again lands on the same copy.
    await enter(page);
    await (await openSettings(page)).getByRole("button", { name: "Add to Library" }).click();
    await page.waitForURL(/\/retention-qa\/kashmir$/, { timeout: 15_000, waitUntil: "commit" });
  });
});

test.describe("the visitor door", () => {
  test.use({ context: async ({ browser }, use) => {
    const context = await browser.newContext();
    await use(context);
    await context.close();
  } });

  test("a visitor sees Sign in that round-trips back to the gallery", async ({ page }) => {
    await enter(page);
    const popover = await openSettings(page);
    const row = popover.getByRole("link", { name: "Sign in" });
    await expect(row).toBeVisible();
    await expect(row).toHaveAttribute("href", `/?next=${encodeURIComponent(`/${OWNER}/${SLUG}`)}`);
    await row.click();
    await page.waitForURL(/\/\?next=/, { timeout: 10_000, waitUntil: "commit" });
    // Every provider button carries the return path into the OAuth flow —
    // after sign-in the member lands back on the gallery, adopt-ready.
    // The provider buttons are the sign-in list anchors since the landing
    // rework (46638001) — the .signin-pill class is gone.
    const provider = page.locator(".home-signin-list a").first();
    await expect(provider).toHaveAttribute("href", new RegExp(`^/auth/\\w+\\?next=${encodeURIComponent(`/${OWNER}/${SLUG}`)}`));
  });
});
