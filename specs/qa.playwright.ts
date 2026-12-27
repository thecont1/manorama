/// <reference types="node" />
// manorama acceptance spec — the gallery-qa skill, executable.
// Deps: npm i -D @playwright/test @axe-core/playwright
// Env: GALLERY_URL (default http://localhost:8787), GALLERY_OWNER, GALLERY_SLUG
// Selector conventions expected in the app: [data-curtain], [data-stage], [data-nav-arrow].
// The stage carries no info button: `I` opens the in-gallery sheet, while
// `⇧I` deep-links into the standalone C2PA viewer (falling back to the
// in-gallery sheet for sources the viewer can't fetch).
// The info sheet's accessible name is its title — "Photograph N of M".
//
// The admin surface requires a Manorama session — Dropbox sign-in mints an
// HS256 `manorama_session` cookie (app/lib/session.ts). Every context
// and request here carries a dev-minted cookie for the seeded test owner:
// `bun run dev` seeds `dbid:AAATESTowner1` as owner slug `thecontrarian` via
// the manorama-dev-seed vite plugin. The cookie is signed with the dev
// server's own HOST_API_JWT_SECRET (read from .env.local), so authentication
// exercises the production code path — a server without the seed simply has
// no such user and refuses the admin tests loudly.

import { test as base, expect } from "@playwright/test";
import {
  liftCurtain,
  readCurtainDissolveObservation,
  showChrome,
  watchCurtainDissolve,
} from "./playwright-helpers";
import type { APIRequestContext, PlaywrightWorkerArgs } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { readFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { SignJWT } from "jose";

type PlaywrightApi = PlaywrightWorkerArgs["playwright"];

const DEV_ACCOUNT = "dbid:AAATESTowner1";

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

const sessionCookie = async (accountId = DEV_ACCOUNT): Promise<string> =>
  `manorama_session=${await new SignJWT({ sub: accountId })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("2h")
    .sign(new TextEncoder().encode(sessionSecret))}`;

const test = base.extend({
  context: async ({ context }, use) => {
    await context.setExtraHTTPHeaders({ Cookie: await sessionCookie() });
    await use(context);
  },
  request: async ({ playwright }, use) => {
    const request = await playwright.request.newContext({
      extraHTTPHeaders: { Cookie: await sessionCookie() },
    });
    await use(request);
    await request.dispose();
  },
});

const BASE = process.env.GALLERY_URL ?? "http://localhost:8787";
const OWNER = process.env.GALLERY_OWNER ?? "thecontrarian";
const SLUG = process.env.GALLERY_SLUG ?? "dev-dropbox";
const GALLERY = `${BASE}/${OWNER}/${SLUG}`;
const CONTROL_NAME = /^(photograph|video) \d+ of \d+$/i;

const viewports = [
  { name: "phone", width: 375, height: 812, hasTouch: true },
  { name: "desktop", width: 1440, height: 900, hasTouch: false },
  { name: "wide", width: 2560, height: 1440, hasTouch: false },
];

async function dismissCurtain(
  page: import("@playwright/test").Page,
  url = GALLERY,
) {
  await page.goto(url, { waitUntil: "domcontentloaded" });
  const curtain = page.locator("[data-curtain]");
  await expect(curtain).toBeVisible();
  await expect(
    page.locator('[component-name="/app/islands/Viewer.tsx"]'),
  ).toHaveAttribute("data-hono-live", "");
  await curtain.click();
  await expect(curtain).toBeHidden();
  // Coarse-pointer entries now open straight into element fullscreen — the
  // product behaviour the mobile-fullscreen spec pins. Every other assertion
  // in this matrix measures geometry and interaction, states identical in
  // and out of fullscreen, while CDP refuses viewport resizes inside it —
  // so the helper steps back out rather than inheriting the window state.
  await page.evaluate(() => document.fullscreenElement?.ownerDocument.exitFullscreen());
  await expect
    .poll(() => page.evaluate(() => document.fullscreenElement === null))
    .toBe(true);
}

// The admin specs mutate the seeded in-memory repositories (slug edits,
// reorders, creates). The dev seed plugin's reset seam restores canonical
// state so a case's outcome never depends on what ran before it.
test.beforeEach(async ({ request, page }) => {
  // Reduced motion keeps animated chrome click-stable for every spec.
  // RULE: a spec that asserts an animation mid-flight (curtain fading,
  // the logo bob, sweeps) must re-emulate no-preference first — under
  // reduce the transitions collapse and intermediate states die fast.
  await page.emulateMedia({ reducedMotion: "reduce" });
  const reset = await request.post(`${BASE}/.dev-seed/reset`);
  expect(reset.status(), "dev seed reset — is this `bun run dev`?").toBe(204);
});

async function imageCount(page: import("@playwright/test").Page) {
  return page.locator("[data-track] [data-index]").count();
}

async function ensureStripSettled(page: import("@playwright/test").Page) {
  await expect
    .poll(async () => {
      const a = await page.evaluate(() => document.querySelector("[data-track]")!.getBoundingClientRect().left);
      await new Promise((r) => setTimeout(r, 160));
      const b = await page.evaluate(() => document.querySelector("[data-track]")!.getBoundingClientRect().left);
      return a === b;
    }, { timeout: 8000 })
    .toBe(true);
}

// A frame heals into its decoded dims on load and the strip shifts the
// transform to compensate — on raw track.left that reads as motion (the
// teleports the repeated-drags spec guards against below). Specs that
// measure drag/glide geometry wait out the mounted window's decodes so
// every pixel they read is finger-driven, not a heal.
async function waitForMountedDecodes(page: import("@playwright/test").Page) {
  await expect
    .poll(async () =>
      // Read frames, not just mounted imgs: a HEIC frame's real image only
      // mounts after libheif converts — while it converts, the frame waits
      // inside the mount window with no img at all, so an in-window frame
      // without one is active conversion work the geometry must not measure
      // around. The mount window is marked by the frame's progress span:
      // frames outside it never mount media, and since the preview became
      // the placeholder layer their .frame-ph is a resolved rendition URL by
      // design — geometry-inert until the window reaches them, so they count
      // as settled rather than blocking the poll forever.
      page.locator("[data-track] .viewer-frame").evaluateAll((frames) =>
        frames.length > 0 &&
        // The first paint predates the window effect: every frame is briefly
        // img-less, and without this gate the poll would pass before the
        // window it exists to wait on has even rendered.
        frames.some((frame) => frame.querySelector("img.frame-img")) &&
        frames.every((frame) => {
          // Video frames settle through VideoSlide, not this poll — their
          // poster .frame-ph is a URL too, so they are excluded up front.
          if (frame.getAttribute("data-media-type") === "video") return true;
          const imgs = frame.querySelectorAll("img.frame-img");
          if (!imgs.length) {
            if (!frame.querySelector(".viewer-frame-progress")) return true;
            const phSrc = frame.querySelector("img.frame-ph")?.getAttribute("src") ?? "";
            return !phSrc || phSrc.startsWith("data:");
          }
          return Array.from(imgs).every((el) => {
            const img = el as HTMLImageElement;
            if (!img.complete) return false;
            if (img.naturalWidth > 0) return true;
            // A failed fetch is not settled while the Viewer's stall
            // watchdog can still re-request it: `mreload` bumps to 2
            // attempts, lazy and non-URL sources are never retried, and
            // only then is the hole permanent enough to measure around.
            if (img.loading === "lazy") return true;
            const src = img.getAttribute("src") ?? "";
            if (!/^https?:\/\//i.test(src) && !src.startsWith("/")) return true;
            const reload = /[?&]mreload=(\d+)/.exec(src);
            return reload !== null && Number(reload[1]) >= 2;
          });
        }),
      ),
    )
    .toBe(true);
}

/** Opens the in-gallery info sheet via its I shortcut. */
async function openInfoDialog(page: import("@playwright/test").Page) {
  await page.keyboard.press("i");
}

async function ensureNavArrows(page: import("@playwright/test").Page) {
  if ((await page.locator("[data-nav-arrow]").count()) === 0) {
    await showChrome(page);
    await page
      .getByRole("button", { name: "Gallery Settings", exact: true })
      .click();
    await page
      .getByRole("switch", { name: /^arrows$/i })
      .click();
    // The sheet stays open on a change — dismiss it before the stage is
    // needed, or the scrim eats the next click. Waiting for the scrim to
    // actually clear matters under load: Escape can land before the
    // sheet finishes mounting.
    await page.keyboard.press("Escape");
    await expect(page.locator(".m-scrim--open")).toHaveCount(0);
  }
}

// Arrow-key strip advances dock the next frame's left edge, and the
// reported index only updates once the >=1.1s settle glide completes.
// On viewports narrower than a frame, one press is a mid-frame chunk —
// keep pressing (bounded) until the docked frame actually changes.
async function advanceToNextImage(page: import("@playwright/test").Page) {
  const docked = () =>
    page.locator("[aria-current='true']").getAttribute("data-index");
  const before = await docked();
  for (let press = 0; press < 6; press += 1) {
    await page.keyboard.press("ArrowRight");
    const moved = await expect
      .poll(docked, { timeout: 2600 })
      .not.toBe(before)
      .then(() => true)
      .catch(() => false);
    if (moved) return;
  }
}

// Strip navigations glide with a distance-scaled ease (>=1.1s): a track
// position measured mid-flight is meaningless, so wait until translate3d
// holds still before asserting on it.
async function waitForTrackSettled(page: import("@playwright/test").Page) {
  await expect
    .poll(
      () =>
        page.evaluate(
          () =>
            new Promise<boolean>((resolve) => {
              const track = document.querySelector("[data-track]")!;
              const first = track.getBoundingClientRect().left;
              window.setTimeout(
                () =>
                  resolve(track.getBoundingClientRect().left === first),
                160,
              );
            }),
        ),
      { timeout: 9000 },
    )
    .toBe(true);
}

test("curtain shows the mark, title, caption and open hint", async ({
  page,
}) => {
  await page.goto(GALLERY, { waitUntil: "domcontentloaded" });
  await expect(page.locator("[data-curtain-title]")).toBeVisible();
  // Real albums may carry no caption — the element renders empty and
  // zero-height, so the contract is presence + typeface, not visibility.
  await expect(page.locator("[data-curtain-caption]")).toBeAttached();
  // The mark is the shared 140×47 logo box; the hint is fixed copy.
  const mark = page.locator(".curtain-mark");
  await expect(mark).toBeAttached();
  const box = await mark.boundingBox();
  expect(box?.width).toBe(140);
  expect(box?.height).toBe(47);
  await expect(page.locator(".curtain-prompt")).toHaveText("Tap to open");
  await expect(page.locator(".curtain-kicker")).toHaveCount(0);
  await expect(page.getByText("a single album")).toHaveCount(0);
  await expect(
    page.getByText(/tap, click or press enter to enter/i),
  ).toHaveCount(0);
  await expect(page.locator("[data-curtain-title]")).toHaveCSS(
    "font-family",
    /Bricolage Grotesque/i,
  );
  // Prototype hierarchy: 36px title, 17px caption — no display-size type.
  await expect(page.locator("[data-curtain-title]")).toHaveCSS(
    "font-size",
    "36px",
  );
  await expect(page.locator("[data-curtain-caption]")).toHaveCSS(
    "font-family",
    /Bricolage Grotesque/i,
  );
});

test("curtain is a frosted veil, not an opaque page", async ({ page }) => {
  await page.goto(GALLERY, { waitUntil: "domcontentloaded" });
  const curtain = page.locator("[data-curtain]");
  // The first photograph sits behind a 28px frost plus scrim — a veil
  // the photograph reads through, never a solid page in front of it.
  await expect(curtain).toHaveCSS("backdrop-filter", /blur\(28px\)/);
  // Reduced motion (the suite default) is a plain 0.2s fade.
  await expect(curtain).toHaveCSS("transition-duration", /0\.2s/);
});

test("curtain dissolves in place — nothing moves — before it hides", async ({
  page,
}) => {
  // The dissolve itself is asserted — under the suite-wide reduced
  // motion emulation the fade is 0.2s and `fading` is hard to catch,
  // so run it with motion on.
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto(GALLERY, { waitUntil: "domcontentloaded" });
  const curtain = await watchCurtainDissolve(page);
  await curtain.click();
  await expect(curtain).toBeHidden();
  const observation = await readCurtainDissolveObservation(page);
  // The veil fades where it stands — no lift, no translate, ever. The
  // in-page probe owns these transient beats; polling them from Node races
  // the fade when the parallel suite starves the test process.
  expect(observation?.sawFading).toBe(true);
  expect(observation?.transformWhileFading).toBe("none");
});

test("curtain words fade first while the frost keeps dissolving", async ({
  page,
}) => {
  // The 0.35s/1.1s split is asserted — motion required (see above).
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto(GALLERY, { waitUntil: "domcontentloaded" });
  const curtain = await watchCurtainDissolve(page);
  // The island owns the word fade; a pre-hydration click is answered by
  // curtain-boot, which never fades the copy (see liftCurtain).
  await expect(curtain).toBeVisible();
  await expect(
    page.locator('[component-name="/app/islands/Viewer.tsx"]'),
  ).toHaveAttribute("data-hono-live", "");
  await curtain.click();
  await expect(curtain).toBeHidden();
  const observation = await readCurtainDissolveObservation(page);
  // Words take 0.35s; the veil takes 1.1s — once the copy is gone the
  // frost must still be mid-flight, then the whole curtain hides.
  expect(observation?.sawFading).toBe(true);
  expect(observation?.entryWhileFading).toBe(true);
  expect(observation?.wordClear?.whileFading).toBe(true);
  expect(observation?.wordClear?.beforeHidden).toBe(true);
  expect(observation?.wordClear?.curtainOpacity).toBeGreaterThan(0);
});

test("curtain accepts an upward swipe before it dissolves", async ({
  page,
}) => {
  // Fading class asserted — motion required.
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto(GALLERY, { waitUntil: "domcontentloaded" });
  const curtain = await watchCurtainDissolve(page);
  await page.mouse.move(300, 520);
  await page.mouse.down();
  await page.mouse.move(300, 360, { steps: 4 });
  await page.mouse.up();
  await expect(curtain).toBeHidden();
  const observation = await readCurtainDissolveObservation(page);
  expect(observation?.sawFading).toBe(true);
});

for (const vp of viewports) {
  test.describe(vp.name, () => {
    test.use({
      viewport: { width: vp.width, height: vp.height },
      hasTouch: vp.hasTouch,
    });

    test("the G selector shows every photograph and jumps on click", async ({ page }) => {
      await dismissCurtain(page)
      // The hono-live stamp precedes the keyboard listener's effect — the
      // decode settle is what gives the effect its event-loop turns, and
      // fixture media decodes too fast to provide it incidentally.
      await waitForMountedDecodes(page)
      const count = await imageCount(page)
      // A keypress is single-shot: if it lands before the listener's effect
      // attaches — a real race on a busy runner, not a product refusal —
      // nothing ever arrives to open the selector. Press the way a visitor
      // would — again when nothing happens — checking between presses so a
      // registered press is never toggled back closed.
      const strip = page.locator(".viewer-filmstrip")
      for (let attempt = 0; attempt < 3; attempt++) {
        await page.keyboard.press("g")
        try {
          await expect(strip).toBeVisible({ timeout: 3_000 })
          break
        } catch {
          if (attempt === 2) throw new Error("the G selector never opened")
        }
      }
      await expect(strip).toBeVisible()
      const box = await strip.boundingBox()
      expect(box).not.toBeNull()
      expect(Math.abs((box!.y + box!.height / 2) - vp.height / 2)).toBeLessThan(3)
      await expect(strip.locator("[data-grid-item]")).toHaveCount(count)
      await expect(strip.locator("[aria-current='true']")).toHaveCount(1)
      await strip.locator("[data-grid-item]").nth(Math.min(2, count - 1)).click()
      await expect(strip).toBeHidden()
      await ensureStripSettled(page)
      await expect(page.locator("[data-track] [aria-current='true']")).toHaveAttribute("data-index", String(Math.min(2, count - 1) + 1))
      // A stray Enter after the selector closes must not step the gallery
      // from the restored focus on the next-arrow (or any previous focus).
      await page.keyboard.press("Enter")
      await expect(strip).toBeVisible()
      await expect(page.locator("[data-track] [aria-current='true']")).toHaveAttribute("data-index", String(Math.min(2, count - 1) + 1))
    })

    test("drag-scrolling the selector doesn't navigate; Escape and scrim dismiss", async ({ page }) => {
      await dismissCurtain(page)
      const before = await page.locator("[data-track] [aria-current='true']").getAttribute("data-index")
      await page.keyboard.press("g")
      const frame = page.locator(".viewer-filmstrip-frame")
      const frameBox = await frame.boundingBox()
      expect(frameBox).not.toBeNull()
      // The picker is a wrapping matrix — on wide viewports thirty small
      // thumbs can fit without overflowing, which would leave nothing to
      // scroll. Force tall rows so the frame genuinely overflows.
      await frame.locator(".viewer-filmstrip-item").evaluateAll((items) =>
        items.forEach((item) => {
          (item as HTMLElement).style.height = "60vh";
        }),
      );
      const initial = await frame.evaluate((node) => node.scrollTop)
      await page.mouse.move(frameBox!.x + frameBox!.width / 2, frameBox!.y + frameBox!.height * .7)
      await page.mouse.down()
      await page.mouse.move(frameBox!.x + frameBox!.width / 2, frameBox!.y + frameBox!.height * .2, { steps: 5 })
      await page.mouse.up()
      await expect.poll(() => frame.evaluate((node) => node.scrollTop)).not.toBe(initial)
      await expect(frame).toBeVisible()
      await expect(page.locator("[data-track] [aria-current='true']")).toHaveAttribute("data-index", before!)
      await page.keyboard.press("Escape")
      await expect(frame).toBeHidden()
      await page.keyboard.press("g")
      await expect(frame).toBeVisible()
      // The full-screen filmstrip covers the scrim edge to edge, so a real
      // pointer can never reach it; dispatch the event to prove the scrim's
      // dismissal wiring still works.
      await page.locator(".filmstrip-scrim").dispatchEvent("pointerdown", { bubbles: true })
      await expect(frame).toBeHidden()
    })

    test("the selector pink box follows arrows and hover; Enter commits", async ({ page }) => {
      await dismissCurtain(page)
      const count = await imageCount(page)
      await page.keyboard.press("g")
      const strip = page.locator(".viewer-filmstrip")
      const active = strip.locator("[data-grid-active]")
      const startIndex = await active.evaluate((item) => {
        const items = [...item.parentElement!.querySelectorAll<HTMLElement>('[data-grid-item]')]
        return items.indexOf(item as HTMLElement)
      })
      await expect(active).toHaveCSS("box-shadow", /rgb\(252, 15, 192\)/)
      await page.keyboard.press("ArrowRight")
      await page.keyboard.press("ArrowRight")
      const arrowIndex = (startIndex + 2) % count
      await expect(strip.locator("[data-grid-item]").nth(arrowIndex)).toHaveAttribute("data-grid-active", "true")
      await expect(strip.locator("[data-grid-item]").nth(arrowIndex)).toBeFocused()
      const hoverIndex = (arrowIndex + 2) % count
      await strip.locator("[data-grid-item]").nth(hoverIndex).hover()
      await expect(strip.locator("[data-grid-item]").nth(hoverIndex)).toHaveAttribute("data-grid-active", "true")
      await expect(page.locator("[data-track] [aria-current='true']")).toHaveAttribute("data-index", String(startIndex + 1))
      await page.keyboard.press("Enter")
      await expect(strip).toHaveClass(/is-closing/)
      await expect(strip).toBeHidden()
      await expect(page.locator("[data-track] [aria-current='true']")).toHaveAttribute("data-index", String(hoverIndex + 1))
    })

    test("exactly one visible control during viewing", async ({ page }) => {
      await dismissCurtain(page);
      // The chrome's 3s window must lapse before the rest state counts —
      // wait for the bars to actually report hidden, not a fixed sleep.
      await expect(page.locator("[data-chrome-bottom]")).not.toHaveClass(/is-visible/, { timeout: 8000 });
      // The 200ms fade must finish too — hidden pills still carry opacity.
      await page.waitForTimeout(300);
      const audit = await page.evaluate(() => {
        const stage = document.querySelector("[data-stage]")!;
        const rect = stage.getBoundingClientRect();
        const visible = [...document.querySelectorAll("body *")]
          .filter((el) => {
            const r = el.getBoundingClientRect();
            const s = getComputedStyle(el);
            const overStage =
              r.left < rect.right &&
              r.right > rect.left &&
              r.top < rect.bottom &&
              r.bottom > rect.top;
            return (
              overStage &&
              !el.closest("[data-stage]") &&
              el.matches('button, [role="button"], a') &&
              r.width > 0 &&
              s.display !== "none" &&
              s.visibility !== "hidden" &&
              parseFloat(s.opacity) > 0.05
            );
          })
          .map((el) => el.getAttribute("aria-label") ?? el.tagName);
        return { visible, arrowBar: stage.classList.contains("has-arrow-bar") };
      });
      // Rule 1: nothing floats on the photograph at rest — the count
      // lives in the temporary chrome now, so the resting stage is bare
      // whether the arrows reserve their bar or not.
      expect(audit.visible).toHaveLength(0);
    });

    test("chrome bars dock top and bottom and open their panels", async ({
      page,
    }) => {
      await dismissCurtain(page);
      await showChrome(page);
      const stage = await page
        .locator("[data-stage]")
        .evaluate((el) => el.getBoundingClientRect());
      const top = await page
        .locator("[data-chrome-top]")
        .evaluate((el) => el.getBoundingClientRect());
      const bottom = await page
        .locator("[data-chrome-bottom]")
        .evaluate((el) => el.getBoundingClientRect());
      // Top bar inside the stage's top edge; bottom row inside the bottom.
      expect(top.top).toBeGreaterThanOrEqual(stage.top - 1);
      expect(top.top).toBeLessThan(stage.top + 40);
      expect(bottom.bottom).toBeLessThanOrEqual(stage.bottom + 1);
      expect(bottom.bottom).toBeGreaterThan(stage.bottom - 60);
      // The owner session renders Library; management lives one level
      // inside the Settings popover rather than on its own pill.
      await expect(
        page.locator("[data-chrome-library]"),
      ).toHaveAttribute("href", /\//);
      await page.getByRole("button", { name: "Gallery Settings", exact: true }).click();
      const settingsDialog = page.getByRole("dialog", { name: "Settings" });
      await expect(settingsDialog).toBeVisible();
      // The owner's management drills in one level: the view page's role
      // slot is the More Settings row, and the panel lives on its page.
      await settingsDialog.getByRole("button", { name: "More Settings", exact: true }).click();
      await expect(
        settingsDialog.getByRole("heading", { name: "More Settings" }),
      ).toBeVisible();
      await expect(
        settingsDialog.locator(".m-actionrow").filter({ hasText: /^Name/ }),
      ).toBeVisible();
      await expect(
        settingsDialog.getByRole("button", { name: "Manage gallery" }),
      ).toHaveCount(0);
      // Back to the view page for the layout assertions below.
      await page.keyboard.press("Escape");
      // Vertical scroll keeps the bars working in their docks.
      await page.getByRole("radio", { name: "Scroll" }).click();
      await expect(page.locator("[data-stage]")).toHaveClass(/mode-vertical/);
      await page.keyboard.press("Escape");
      await openInfoDialog(page);
      const info = page.getByRole("dialog", { name: CONTROL_NAME });
      await expect(info).toBeVisible();
      await expect(info.locator("[data-c2pa-panel]")).toBeInViewport();
    });

    test("controls surface when the curtain clears, then tuck away", async ({
      page,
    }) => {
      await page.goto(GALLERY, { waitUntil: "domcontentloaded" });
      const bottom = page.locator("[data-chrome-bottom]");
      // No controls while the veil is up — only the curtain.
      await expect(bottom).not.toHaveClass(/is-visible/);
      await page.locator("[data-curtain]").click();
      await expect(page.locator("[data-curtain]")).toBeHidden();
      // The bars reveal themselves once the photograph is clear — the
      // visitor is not asked to discover the tap.
      await expect(bottom).toHaveClass(/is-visible/);
      await expect(page.locator("[data-chrome-top]")).toHaveClass(
        /is-visible/,
      );
      // Three idle seconds later they tuck away again.
      await expect(bottom).not.toHaveClass(/is-visible/, {
        timeout: 8000,
      });
      // Hidden bars are inert — nothing inside can take focus or a tap.
      await expect(bottom).toHaveAttribute("inert", "");
      await expect(bottom).toHaveAttribute("aria-hidden", "true");
      await expect(page.locator("[data-chrome-top]")).toHaveAttribute(
        "inert",
        "",
      );
    });

    test("tap toggles chrome while wheel and drag never summon it", async ({
      page,
    }) => {
      await dismissCurtain(page);
      const bottom = page.locator("[data-chrome-bottom]");
      const stage = page.locator("[data-stage]");
      await expect(bottom).not.toHaveClass(/is-visible/, { timeout: 8000 });
      const box = (await stage.boundingBox())!;
      // A wheel gesture moves photographs, not chrome.
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.wheel(0, 320);
      await page.waitForTimeout(300);
      await expect(bottom).not.toHaveClass(/is-visible/);
      // A tap toggles it on, a second tap toggles it off.
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await expect(bottom).toHaveClass(/is-visible/);
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await expect(bottom).not.toHaveClass(/is-visible/);
      // And a drag is travel, not a tap — it must not leave the bars on.
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width / 2 - 120, box.y + box.height / 2, { steps: 5 });
      await page.mouse.up();
      await page.waitForTimeout(300);
      await expect(bottom).not.toHaveClass(/is-visible/);
    });

    test("the skip button summons controls and focus holds them open", async ({
      page,
    }) => {
      await dismissCurtain(page);
      const bottom = page.locator("[data-chrome-bottom]");
      await expect(bottom).not.toHaveClass(/is-visible/, { timeout: 8000 });
      // Tab is itself a reveal cue — the bars answer the keyboard before
      // any tab stop is reached.
      await page.keyboard.press("Tab");
      await expect(bottom).toHaveClass(/is-visible/);
      // Any other key sends them away again.
      await page.keyboard.press("Escape");
      await expect(bottom).not.toHaveClass(/is-visible/);
      // The skip button is the tab-order entry point: off-viewport until
      // focused, so activation is the DOM click a keyboard Enter sends.
      await page
        .getByRole("button", { name: "Show controls" })
        .dispatchEvent("click");
      await expect(bottom).toHaveClass(/is-visible/);
      await expect(
        page.getByRole("button", { name: "Gallery Settings", exact: true }),
      ).toBeFocused();
      // Focus inside the chrome pauses the auto-hide — past three
      // seconds the bars are still up while a pill is focused.
      await page.waitForTimeout(3400);
      await expect(bottom).toHaveClass(/is-visible/);
    });

    test("a signed-out visitor gets neither Library nor gallery management", async ({
      browser,
    }) => {
      // No session cookie — the public-link visitor sees Settings, Info
      // and the position count, and nothing that exits or manages.
      const context = await browser.newContext({
        viewport: { width: vp.width, height: vp.height },
        hasTouch: vp.hasTouch,
      });
      const page = await context.newPage();
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.goto(GALLERY, { waitUntil: "domcontentloaded" });
      await page.locator("[data-curtain]").click();
      const bottom = page.locator("[data-chrome-bottom]");
      await expect(bottom).toHaveClass(/is-visible/);
      await expect(page.locator("[data-chrome-library]")).toHaveCount(0);
      await expect(
        bottom.getByRole("button", { name: "Gallery Settings", exact: true }),
      ).toBeVisible();
      await expect(
        bottom.getByRole("button", { name: "Info", exact: true }),
      ).toBeVisible();
      // Position still opens the picker; no Share control exists.
      await expect(
        page.locator("[data-chrome-position]"),
      ).toBeVisible();
      // The popover offers the sign-in door only — management rows are
      // the owner's, the adopt row a member's.
      await bottom.getByRole("button", { name: "Gallery Settings", exact: true }).click();
      const visitorSettings = page.getByRole("dialog", { name: "Settings" });
      await expect(visitorSettings.getByRole("link", { name: "Sign in" })).toBeVisible();
      await expect(visitorSettings.getByRole("button", { name: "Manage gallery" })).toHaveCount(0);
      await expect(visitorSettings.getByRole("button", { name: "Add to Library" })).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: /^share$/i }),
      ).toHaveCount(0);
      await context.close();
    });

    test("keyboard navigation preserves a clean URL and refresh returns to the first image", async ({
      page,
    }) => {
      // `load` waits on every live provider image the viewer fetches, and
      // upstream latency is unbounded — a single slow original stalls the
      // event past the test timeout even though the page is fully usable
      // (verified: zero pending requests at stall). Sync on
      // domcontentloaded like the admin specs; the assertions below poll.
      await page.goto(`${GALLERY}?source=gallery#img-2`, {
        waitUntil: "domcontentloaded",
      });
      await expect(page).toHaveURL(GALLERY);
      await liftCurtain(page);
      await advanceToNextImage(page);
      await expect(page).toHaveURL(GALLERY);
      const docked = await page
        .locator("[aria-current='true']")
        .getAttribute("data-index");
      await openInfoDialog(page);
      await expect(
        page.getByRole("dialog", { name: `Photograph ${docked} of ${await imageCount(page)}` }),
      ).toBeVisible();
      await page.keyboard.press("Escape");
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(page).toHaveURL(GALLERY);
      await liftCurtain(page);
      await openInfoDialog(page);
      await expect(
        page.getByRole("dialog", { name: `Photograph 1 of ${await imageCount(page)}` }),
      ).toBeVisible();
      await page.keyboard.press("Escape");
      await page.keyboard.press("Home");
      await expect(page).toHaveURL(GALLERY);
    });

    test("strip keeps source proportions and the complete image height", async ({
      page,
    }) => {
      await dismissCurtain(page);
      // Measure only real photographs: every frame also mounts a .frame-ph
      // placeholder whose inline SVG has its own intrinsic size — a bare
      // `[data-track] img` sweep lets placeholders pass the naturalWidth>1
      // filter and fail the aspect check by exactly stage−naturalHeight.
      // .frame-img mounts only inside the ±3 active window; decode them all
      // so naturalWidth/naturalHeight are the real pixels, not 0.
      await page.evaluate(() =>
        Promise.all(
          [
            ...document.querySelectorAll<HTMLImageElement>(
              "[data-track] img.frame-img",
            ),
          ].map((image) => image.decode().catch(() => undefined)),
        ),
      );
      const geometry = await page.evaluate(() => {
        const stage = document
          .querySelector<HTMLElement>("[data-stage]")!
          .getBoundingClientRect();
        return [
          ...document.querySelectorAll<HTMLImageElement>(
            "[data-track] img.frame-img",
          ),
        ]
          .filter((image) => image.naturalWidth > 1 && image.naturalHeight > 1)
          .slice(0, 3)
          .map((image) => {
            const rect = image.getBoundingClientRect();
            const frame = image
              .closest<HTMLElement>(".viewer-frame")!
              .getBoundingClientRect();
            const naturalRatio = image.naturalWidth / image.naturalHeight;
            return {
              // Contain-fit runs against the frame's real box: its
              // aspect-ratio comes from *stored* manifest dims, which can
              // drift ~0.2% from the decoded pixels (thumbnail-probed vs
              // original). Never upsized past natural size.
              expectedHeight: Math.min(
                frame.height,
                frame.width / naturalRatio,
                image.naturalHeight,
              ),
              height: rect.height,
              renderedRatio: rect.width / rect.height,
              sourceRatio: naturalRatio,
            };
          });
      });
      expect(geometry).not.toHaveLength(0);
      for (const image of geometry) {
        expect(Math.abs(image.height - image.expectedHeight)).toBeLessThanOrEqual(
          1,
        );
        expect(Math.abs(image.renderedRatio - image.sourceRatio)).toBeLessThan(
          0.002,
        );
      }
    });

    test("portrait-to-landscape uses the visible mobile viewport without cropping image height", async ({
      page,
    }) => {
      await page.setViewportSize({ width: 375, height: 812 });
      await dismissCurtain(page);
      await page
        .locator("[data-track] img.frame-img")
        .first()
        .evaluate((image: HTMLImageElement) => image.decode());
      await page.setViewportSize({ width: 812, height: 375 });
      await expect
        .poll(() =>
          page.evaluate(() => {
            const stage = document.querySelector<HTMLElement>("[data-stage]")!;
            return stage.style.getPropertyValue("--viewer-stage-height");
          }),
        )
        .toBe("375px");
      const geometry = await page.evaluate(() => {
        const stage = document.querySelector<HTMLElement>("[data-stage]")!;
        const image =
          document.querySelector<HTMLImageElement>(
            "[data-track] img.frame-img",
          )!;
        const stageRect = stage.getBoundingClientRect();
        const imageRect = image.getBoundingClientRect();
        const frameStyle = getComputedStyle(
          image.closest(".viewer-frame") as HTMLElement,
        );
        return {
          gutterY:
            parseFloat(frameStyle.marginTop) + parseFloat(frameStyle.marginBottom),
          cssHeight: stage.style.getPropertyValue("--viewer-stage-height"),
          imageHeight: imageRect.height,
          innerHeight: window.innerHeight,
          stageHeight: stageRect.height,
          visualHeight: window.visualViewport?.height ?? window.innerHeight,
          // The arrow bar is a deliberate reservation, not a viewport
          // change: the stage (and so the image) is exactly 64px shorter.
          barOffset: stage.classList.contains("has-arrow-bar") ? 64 : 0,
        };
      });
      expect(geometry.cssHeight).toBe(`${Math.round(geometry.visualHeight)}px`);
      expect(
        Math.abs(geometry.stageHeight - (geometry.visualHeight - geometry.barOffset)),
      ).toBeLessThanOrEqual(1);
      /* The spaced canvas gives every strip frame a 10px gutter above
         and below; the height-first photograph fills the frame's
         border box, so it stands that gutter short of the stage. */
      expect(
        Math.abs(
          geometry.imageHeight - (geometry.stageHeight - geometry.gutterY),
        ),
      ).toBeLessThanOrEqual(1);
      expect(geometry.stageHeight).toBeLessThanOrEqual(
        geometry.innerHeight + 1,
      );
    });

    test("touch upward swipe dissolves the opening curtain", async ({ page }) => {
      test.skip(!vp.hasTouch, "Touch input is specific to the phone viewport.");
      // Fading class asserted — motion required.
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await page.goto(GALLERY, { waitUntil: "domcontentloaded" });
      const client = await page.context().newCDPSession(page);
      const curtain = await watchCurtainDissolve(page);
      await expect(curtain).toBeVisible();
      // The island must own the gesture. A pre-hydration swipe is answered by
      // curtain-boot, and an island hydrating mid-dissolve hides the veil
      // instantly — correct, but it can skip `fading` before the assertion
      // polls. curtain-boot.playwright.ts covers the pre-hydration path.
      await expect(
        page.locator('[component-name="/app/islands/Viewer.tsx"]'),
      ).toHaveAttribute("data-hono-live", "");
      await client.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [{ x: 188, y: 600, id: 1 }],
      });
      await client.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x: 188, y: 440, id: 1 }],
      });
      await client.send("Input.dispatchTouchEvent", {
        type: "touchEnd",
        touchPoints: [],
      });
      await expect(curtain).toBeHidden();
      const observation = await readCurtainDissolveObservation(page);
      expect(observation?.sawFading).toBe(true);
    });

    test("drag pans the canvas one-to-one and glides briefly without snapping", async ({
      page,
    }) => {
      // Glide only exists where motion is allowed — the suite-wide
      // reduced-motion fixture would correctly zero it.
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await dismissCurtain(page);
      await waitForMountedDecodes(page);
      await ensureStripSettled(page);
      const x0 = await page.evaluate(
        () =>
          document.querySelector("[data-track]")!.getBoundingClientRect().left,
      );
      await page.mouse.move(vp.width / 2, vp.height / 2);
      await page.mouse.down();
      await page.mouse.move(vp.width / 2 - 160, vp.height / 2, { steps: 8 });
      const xDuringDrag = await page.evaluate(
        () =>
          document.querySelector("[data-track]")!.getBoundingClientRect().left,
      );
      expect(Math.abs(xDuringDrag - x0 + 160)).toBeLessThanOrEqual(3);
      await page.mouse.up();
      await page.waitForTimeout(120);
      const xAfterRelease = await page.evaluate(
        () =>
          document.querySelector("[data-track]")!.getBoundingClientRect().left,
      );
      expect(xAfterRelease).toBeLessThan(xDuringDrag);
      expect(xAfterRelease - xDuringDrag).toBeGreaterThanOrEqual(-160);
    });

    test("the first photograph keeps the gutter off the screen's left edge", async ({
      page,
    }) => {
      await dismissCurtain(page);
      await ensureStripSettled(page);
      const gaps = await page.evaluate(() => {
        const stage = document.querySelector("[data-stage]")!.getBoundingClientRect();
        const frames = [
          ...document.querySelectorAll<HTMLElement>(
            "[data-stage] [data-track] [data-index]",
          ),
        ];
        const first = frames[0].getBoundingClientRect();
        const second = frames[1].getBoundingClientRect();
        return {
          lead: first.left - stage.left,
          between: second.left - first.right,
        };
      });
      expect(gaps.lead).toBeGreaterThan(4);
      expect(Math.abs(gaps.lead - gaps.between)).toBeLessThanOrEqual(2);
    });

    test("vertical scroll answers a mouse drag", async ({ page }) => {
      await dismissCurtain(page);
      await showChrome(page);
      await page.getByRole("button", { name: "Gallery Settings", exact: true }).click();
      await page.getByRole("radio", { name: "Scroll" }).click();
      await expect(page.locator("[data-stage]")).toHaveClass(/mode-vertical/);
      await page.keyboard.press("Escape");
      const stage = page.locator("[data-stage]");
      await page.mouse.move(vp.width / 2, vp.height - 200);
      await page.mouse.down();
      await page.mouse.move(vp.width / 2, vp.height - 360, { steps: 8 });
      await page.mouse.up();
      await expect
        .poll(() => stage.evaluate((el) => el.scrollTop))
        .toBeGreaterThan(60);
      /* The `>60` poll answers as soon as the fling crosses the
         threshold — mid-glide. A drag started into a moving stage is
         ignored by design, and one 160px drag cannot guarantee a
         return from wherever the release glide settles. Wait for the
         stage to come to rest, then repeat the down-drag until the
         top is in reach. Same contract (drag scrolls; dragging back
         returns toward the top), honest about glide distance. */
      const top = () => stage.evaluate((el) => el.scrollTop);
      let prev = await top();
      for (;;) {
        await page.waitForTimeout(200);
        const now = await top();
        if (now === prev) break;
        prev = now;
      }
      for (let i = 0; i < 12; i++) {
        if ((await top()) < 60) break;
        await page.mouse.move(vp.width / 2, vp.height - 360);
        await page.mouse.down();
        await page.mouse.move(vp.width / 2, vp.height - 200, { steps: 8 });
        await page.mouse.up();
        await page.waitForTimeout(250);
      }
      expect(await top()).toBeLessThan(60);
    });

    test("the first photograph keeps the foot off the screen's top edge", async ({
      page,
    }) => {
      await dismissCurtain(page);
      await showChrome(page);
      await page
        .getByRole("button", { name: "Gallery Settings", exact: true })
        .click();
      await page.getByRole("radio", { name: "Scroll" }).click();
      await expect(page.locator("[data-stage]")).toHaveClass(/mode-vertical/);
      await page.keyboard.press("Escape");
      const stage = page.locator("[data-stage]");
      // Scroll origin is the first frame: the sticky backdrop pins to the
      // scrollport without owning scroll space, so scrollTop 0 already
      // rests the lead photograph one track-padding below the stage top.
      await stage.evaluate((el) => {
        el.scrollTo({ top: 0 });
      });
      await expect
        .poll(() => stage.evaluate((el) => el.scrollTop))
        .toBe(0);
      const gaps = await stage.evaluate((el) => {
        const stageTop = el.getBoundingClientRect().top;
        const frames = [
          ...el.querySelectorAll<HTMLElement>("[data-index]"),
        ];
        return {
          lead: frames[0].getBoundingClientRect().top - stageTop,
          between:
            frames[1].getBoundingClientRect().top -
            frames[0].getBoundingClientRect().bottom,
        };
      });
      expect(gaps.lead).toBeGreaterThan(4);
      expect(Math.abs(gaps.lead - gaps.between)).toBeLessThanOrEqual(2);
    });

    test("touch swipe moves directly and floats farther without snapping", async ({
      page,
    }) => {
      test.skip(!vp.hasTouch, "Touch input is specific to the phone viewport.");
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await dismissCurtain(page);
      const client = await page.context().newCDPSession(page);
      const start = await page
        .locator("[data-track]")
        .evaluate((track) => track.getBoundingClientRect().left);
      await client.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [{ x: 300, y: 360, id: 1 }],
      });
      for (const x of [290, 280, 270, 260, 250, 240, 230, 220]) {
        await client.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: [{ x, y: 360, id: 1 }],
        });
        await page.waitForTimeout(12);
      }
      const during = await page
        .locator("[data-track]")
        .evaluate((track) => track.getBoundingClientRect().left);
      expect(Math.abs(during - start)).toBeGreaterThanOrEqual(60);
      await client.send("Input.dispatchTouchEvent", {
        type: "touchEnd",
        touchPoints: [],
      });
      await page.waitForTimeout(80);
      const after = await page
        .locator("[data-track]")
        .evaluate((track) => track.getBoundingClientRect().left);
      expect(after).toBeLessThan(during);
      expect(after - during).toBeGreaterThanOrEqual(-240);
    });

    test("fast touch flicks glide substantially farther than slow drags", async ({
      page,
    }) => {
      test.skip(!vp.hasTouch, "Touch input is specific to the phone viewport.");
      // Glide only exists where motion is allowed; emulation persists
      // across this spec's per-measure reloads.
      await page.emulateMedia({ reducedMotion: "no-preference" });
      const measure = async (pause: number) => {
        await page.goto(GALLERY, { waitUntil: "domcontentloaded" });
        await page.locator("[data-curtain]").click();
        await expect(page.locator("[data-curtain]")).toBeHidden();
        await waitForMountedDecodes(page);
        await ensureStripSettled(page);
        const client = await page.context().newCDPSession(page);
        // A real touch gives the stage an active pointer to capture; the
        // moves and the release are then dispatched in-page on that pointer
        // with wall-clock pauses. CDP round-trips under parallel load stretch
        // an 8ms flick into a slow drag (each dispatch costs 10–30ms), which
        // collapsed the fast/slow ratio the test exists to pin.
        await client.send("Input.dispatchTouchEvent", {
          type: "touchStart",
          touchPoints: [{ x: 340, y: 360, id: 1 }],
        });
        const release = await page.evaluate(async (gap) => {
          const stage = document.querySelector(".viewer-stage") as HTMLElement;
          const track = document.querySelector("[data-track]") as HTMLElement;
          const spin = (ms: number) => { const until = performance.now() + ms; while (performance.now() < until) { /* busy: real wall-clock gap */ } };
          for (const x of [325, 310, 295, 280, 265, 250, 235, 220]) {
            stage.dispatchEvent(new PointerEvent("pointermove", { pointerId: 1, pointerType: "touch", isPrimary: true, clientX: x, clientY: 360, bubbles: true }));
            spin(gap);
          }
          // The drag target renders on a queued frame; read the release
          // position only after it has landed, or the glide distance
          // includes the last unrendered drag pixels.
          await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          const at = track.getBoundingClientRect().left;
          stage.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1, pointerType: "touch", isPrimary: true, clientX: 220, clientY: 360, bubbles: true }));
          return at;
        }, pause);
        await client.send("Input.dispatchTouchEvent", {
          type: "touchEnd",
          touchPoints: [],
        });
        await page.waitForTimeout(1000);
        const settled = await page
          .locator("[data-track]")
          .evaluate((track) => track.getBoundingClientRect().left);
        return Math.abs(settled - release);
      };
      // 80ms per 15px step is a slow drag the viewer's 100ms sample window
      // reads as slow (two samples, ~0.375 px/ms); at 55ms the window held
      // the same two samples over a shorter span and the "slow" glide was
      // half the fast one even with honest timing. The 2.5 ratio stands.
      const slowGlide = await measure(80);
      const fastGlide = await measure(8);
      console.log(`glide measurements: slow=${slowGlide.toFixed(1)} fast=${fastGlide.toFixed(1)} ratio=${(fastGlide / slowGlide).toFixed(2)}`);
      expect(slowGlide).toBeGreaterThan(55);
      // The ratio is the product promise and it is load-immune: parallel
      // workers stretch the dispatched flick's timing, so both glides
      // shrink together and fast/slow survives. The absolute floor is only
      // the momentum-exists anchor, so it sits under the slowest hardware
      // this lane runs on — a quiet machine glides well past 240, a loaded
      // one 186–231, shared CI runners measure 120–136 across runs, and
      // dead momentum would land in the slow-drag range the ratio already
      // separates. 90 keeps a margin under the worst CI measurement while
      // staying far above anything a dead implementation could reach.
      expect(fastGlide).toBeGreaterThan(90);
      expect(fastGlide).toBeGreaterThan(slowGlide * 2.5);
    });

    test("repeated touch drags cross image boundaries as one continuous canvas", async ({
      page,
    }) => {
      test.skip(!vp.hasTouch, "Touch input is specific to the phone viewport.");
      await dismissCurtain(page);
      await waitForMountedDecodes(page);
      const client = await page.context().newCDPSession(page);
      // The product promise is the canvas under the finger being
      // continuous — but [data-track].left is not that contract. When a
      // live original finishes decoding, the heal path (Viewer.tsx
      // ~2110–2126) widens its frame and rewrites the transform by the
      // same delta so viewed pixels stay put: raw track coordinates can
      // teleport hundreds of px while nothing on screen moved. Measure
      // the frame under the finger instead — it must track move-by-move,
      // and only a directly adjacent neighbour may take over under the
      // point (the canvas gutter between frames is a few pixels, far
      // inside the teleport tolerance below).
      const sample = (x: number) =>
        page.evaluate((fx) => {
          const registry = ((window as any).__touchProbe ??= new Map());
          const els = ((window as any).__touchProbeEls ??= []);
          const nextKey = ((window as any).__touchProbeKey ??= { value: 0 });
          const el = document
            .elementFromPoint(fx, 400)
            ?.closest<HTMLElement>("[data-index], [data-endcard]");
          if (!el) return null;
          if (!registry.has(el)) {
            registry.set(el, nextKey.value);
            els[nextKey.value] = el;
            nextKey.value += 1;
          }
          return {
            key: registry.get(el) as number,
            left: el.getBoundingClientRect().left,
            width: el.offsetWidth,
          };
        }, x);
      const positions: ({ key: number; left: number; width: number; gesture: number } | null)[] = [];
      for (let gesture = 0; gesture < 5; gesture += 1) {
        await client.send("Input.dispatchTouchEvent", {
          type: "touchStart",
          touchPoints: [{ x: 360, y: 400, id: 1 }],
        });
        for (const x of [
          340, 320, 300, 280, 260, 240, 220, 200, 180, 160, 140, 120, 100, 80,
          60, 40, 20,
        ]) {
          await client.send("Input.dispatchTouchEvent", {
            type: "touchMove",
            touchPoints: [{ x, y: 400, id: 1 }],
          });
          await page.waitForTimeout(8);
          const sampled = await sample(x);
          positions.push(sampled ? { ...sampled, gesture } : null);
        }
        await client.send("Input.dispatchTouchEvent", {
          type: "touchEnd",
          touchPoints: [],
        });
        // Release continuity is the same contract — sample once more
        // under the resting finger after touchEnd lands. The next
        // gesture's finger lands elsewhere, so comparisons restart there.
        await page.waitForTimeout(16);
        const released = await sample(20);
        positions.push(released ? { ...released, gesture } : null);
        // Frames the drag just revealed mount and heal here — let those
        // reflows land in the inter-gesture gap, where the comparisons
        // restart, instead of mid-sample inside the next gesture.
        if (gesture < 4) {
          await waitForMountedDecodes(page);
          await ensureStripSettled(page);
        }
      }
      const failures: string[] = [];
      for (let i = 1; i < positions.length; i += 1) {
        const prev = positions[i - 1];
        const curr = positions[i];
        if (!curr) {
          failures.push(`sample ${i}: no frame under the finger`);
          continue;
        }
        if (!prev || prev.gesture !== curr.gesture) continue;
        if (curr.key === prev.key) {
          if (Math.abs(curr.left - prev.left) > 100) {
            failures.push(
              `sample ${i}: the frame under the finger jumped ${(curr.left - prev.left).toFixed(0)}px`,
            );
          }
          continue;
        }
        // A new element under the finger is only legitimate as an
        // abutting handoff: frames hang edge-to-edge, so the adjacent
        // edges of the old and new frames must meet within tolerance.
        // A heal relayout can land between the two samples and leave
        // prev's rect stale, so a miss is re-measured atomically before
        // it counts.
        const adjacentGap = (a: { left: number; width: number }, b: { left: number; width: number }) =>
          b.left < a.left
            ? a.left - (b.left + b.width)
            : b.left - (a.left + a.width);
        let gap = adjacentGap(prev, curr);
        if (Math.abs(gap) > 100) {
          gap = await page.evaluate(([pk, ck]) => {
            const els = (window as any).__touchProbeEls as HTMLElement[] | undefined;
            const p = els?.[pk];
            const c = els?.[ck];
            if (!p || !c || !p.isConnected || !c.isConnected) return 0;
            const pr = p.getBoundingClientRect();
            const cr = c.getBoundingClientRect();
            return cr.left < pr.left
              ? pr.left - (cr.left + cr.width)
              : cr.left - (pr.left + pr.width);
          }, [prev.key, curr.key]);
        }
        if (Math.abs(gap) > 100) {
          failures.push(
            `sample ${i}: the finger teleported ${(curr.left - prev.left).toFixed(0)}px to a different frame`,
          );
        }
      }
      expect(failures).toEqual([]);
      // Total travel still uses the track: heal corrections only ever
      // pull it further left, so the one-sided bound stays honest.
      const travelled = await page
        .locator("[data-track]")
        .evaluate((track) => track.getBoundingClientRect().left);
      expect(travelled).toBeLessThan(-1500);
    });

    test("repeated wheel input stays responsive and keeps the decoded image window bounded", async ({
      page,
    }) => {
      await dismissCurtain(page);
      const result = await page.evaluate(async () => {
        const stage = document.querySelector<HTMLElement>("[data-stage]")!;
        const started = performance.now();
        for (let count = 0; count < 120; count += 1) {
          stage.dispatchEvent(
            new WheelEvent("wheel", {
              bubbles: true,
              cancelable: true,
              deltaY: 48,
            }),
          );
        }
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        );
        const activeImages = [
          ...document.querySelectorAll<HTMLImageElement>(
            '[data-track] img[data-active="true"]',
          ),
        ].length;
        return {
          elapsed: performance.now() - started,
          activeImages,
          trackLeft: document
            .querySelector("[data-track]")!
            .getBoundingClientRect().left,
        };
      });
      expect(result.elapsed).toBeLessThan(1000);
      expect(result.trackLeft).toBeLessThan(0);
      // The strip keeps a ±3 decoded window around the current frame
      // plus a bounded MRU tail of recently-left frames (≤ 6) — 13 max.
      expect(result.activeImages).toBeLessThanOrEqual(13);
    });

    test("strip retains recently-panned frames beyond its decoded window", async ({
      page,
    }) => {
      await dismissCurtain(page);
      const count = () =>
        page.locator('[data-track] img[data-active="true"]').count();
      // At rest only the ±3 window is decoded.
      await expect.poll(count).toBeLessThanOrEqual(7);
      // A long pan leaves frames behind the window still mounted — the
      // retention tail — while the whole set stays bounded.
      await page.evaluate(() => {
        const stage = document.querySelector<HTMLElement>("[data-stage]")!;
        const track = document.querySelector<HTMLElement>("[data-track]")!;
        const fifth = track.querySelector<HTMLElement>('[data-index="5"]')!;
        const currentX =
          stage.getBoundingClientRect().left - track.getBoundingClientRect().left;
        const steps = Math.ceil((fifth.offsetLeft - currentX + 48) / 48);
        for (let n = 0; n < steps; n += 1) {
          stage.dispatchEvent(
            new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 48 }),
          );
        }
      });
      await expect
        .poll(async () =>
          Number(
            await page
              .locator('[data-track] [aria-current="true"]')
              .getAttribute("data-index"),
          ),
        )
        .toBeGreaterThanOrEqual(5);
      await expect.poll(count).toBeGreaterThan(7);
      expect(await count()).toBeLessThanOrEqual(13);
    });

    test("modal contains every control and dismisses three ways", async ({
      page,
    }) => {
      await dismissCurtain(page);
      // Buttons deliberately skip mouse focus (preventButtonFocus), so
      // the focus-restore path is exercised the way a keyboard user hits
      // it: raise the chrome, focus the position pill, open the info
      // sheet with I, then dismiss — focus returns to the control that
      // opened the chain.
      await showChrome(page);
      await page.locator("[data-chrome-position]").focus();
      await page.keyboard.press("i");
      const modal = page.getByRole("dialog", { name: CONTROL_NAME });
      await expect(modal).toBeVisible();
      // The provenance sheet carries the frame's own rows; view modes
      // and shortcuts live in the Display sheet instead.
      for (const label of [/file/i, /size/i, /content credentials/i]) {
        await expect(modal.getByText(label).first()).toBeVisible();
      }
      await page.keyboard.press("Escape");
      await expect(modal).not.toBeVisible();
      // focus returns to the stage control that opened the chain
      await expect(page.locator("[data-chrome-position]")).toBeFocused();
      // Second dismissal path: the panel's close control.
      await openInfoDialog(page);
      await expect(modal).toBeVisible();
      await modal
        .getByRole("button", { name: "Close", exact: true })
        .click();
      await expect(modal).not.toBeVisible();
      // Third: the sheet's scrim.
      await openInfoDialog(page);
      await expect(modal).toBeVisible();
      await page.locator(".m-scrim").click({ position: { x: 4, y: 4 } });
      await expect(modal).not.toBeVisible();
    });

    test("fullscreen is offered only where element fullscreen is supported", async ({
      page,
    }) => {
      await dismissCurtain(page);
      const supported = await page.evaluate(() =>
        Boolean(
          document.fullscreenEnabled &&
          document.querySelector<HTMLElement>("[data-stage]")
            ?.requestFullscreen,
        ),
      );
      // Fullscreen lives in the display-settings panel.
      await showChrome(page);
      await page.getByRole("button", { name: "Gallery Settings", exact: true }).click();
      await expect(
        page.getByRole("switch", { name: /fullscreen/i }),
      ).toHaveCount(supported ? 1 : 0);
    });

    test("arrows are opt-in for vertical, on elsewhere, and navigate", async ({
      page,
    }) => {
      await dismissCurtain(page);
      // Arrows ship on in strip mode except on coarse pointers, where the
      // toggle in display settings brings them back.
      await ensureNavArrows(page);
      await expect(page.locator("[data-nav-arrow]")).toHaveCount(2);
      await showChrome(page);
      await page.getByRole("button", { name: "Gallery Settings", exact: true }).click();
      await page
        .getByRole("switch", { name: /^arrows$/i })
        .click();
      await expect(page.locator("[data-nav-arrow]")).toHaveCount(0);
      await page.keyboard.press("Escape");
      await showChrome(page);
      await page.getByRole("button", { name: "Gallery Settings", exact: true }).click();
      await page
        .getByRole("switch", { name: /^arrows$/i })
        .click();
      await expect(page.locator("[data-nav-arrow]")).toHaveCount(2);
      await page.keyboard.press("Escape");
      // Vertical keeps the toggle but defaults arrows off — the feed
      // scrolls natively, so they appear only on request.
      await showChrome(page);
      await page.getByRole("button", { name: "Gallery Settings", exact: true }).click();
      await page.getByRole("radio", { name: "Scroll" }).click();
      await expect(page.locator("[data-stage]")).toHaveClass(/mode-vertical/);
      await page.keyboard.press("Escape");
      await expect(page.locator("[data-nav-arrow]")).toHaveCount(0);
      await page.keyboard.press("Escape");
      await showChrome(page);
      await page.getByRole("button", { name: "Gallery Settings", exact: true }).click();
      await page
        .getByRole("switch", { name: /^arrows$/i })
        .click();
      await expect(page.locator("[data-nav-arrow]")).toHaveCount(2);
      await page.keyboard.press("Escape");
      // Enabled vertical arrows dock in the same reserved bar as every
      // other mode — ↑ at the left corner, ↓ at the right, beneath the
      // photographs rather than floating on them.
      await expect(page.locator("[data-nav-arrow]").first()).toHaveText("↑");
      await expect(page.locator("[data-nav-arrow]").last()).toHaveText("↓");
      await expect(page.locator("[data-stage]")).toHaveClass(/has-arrow-bar/);
      const arrowsGeo = await page.evaluate(() => {
        const stage = document
          .querySelector("[data-stage]")!
          .getBoundingClientRect();
        const buttons = [...document.querySelectorAll("[data-nav-arrow]")].map(
          (el) => el.getBoundingClientRect(),
        );
        return {
          stageBottom: stage.bottom,
          viewportH: window.innerHeight,
          viewportW: window.innerWidth,
          buttons: buttons.map((r) => ({
            top: r.top,
            left: r.left,
            right: r.right,
          })),
        };
      });
      // The stage cedes the bar; both buttons sit below it, never on a
      // photograph — ↑ in the left third, ↓ in the right.
      expect(
        Math.abs(arrowsGeo.stageBottom - (arrowsGeo.viewportH - 64)),
      ).toBeLessThan(2);
      expect(arrowsGeo.buttons[0].top).toBeGreaterThanOrEqual(
        arrowsGeo.stageBottom - 1,
      );
      expect(arrowsGeo.buttons[1].top).toBeGreaterThanOrEqual(
        arrowsGeo.stageBottom - 1,
      );
      expect(arrowsGeo.buttons[0].left).toBeLessThan(arrowsGeo.viewportW * 0.3);
      expect(arrowsGeo.buttons[1].right).toBeGreaterThan(
        arrowsGeo.viewportW * 0.7,
      );
      // ↓ docks the next photograph at the feed's top edge — stepped
      // from the on-screen position, not a stale index — and ↑ returns.
      const stageTop = () =>
        page
          .locator("[data-stage]")
          .evaluate((el) => el.getBoundingClientRect().top);
      const frameTop = (n: number) =>
        page
          .locator(`[data-index='${n}']`)
          .evaluate((el) => el.getBoundingClientRect().top);
      await page.getByRole("button", { name: /next photograph/i }).click();
      await expect
        .poll(async () => Math.abs((await frameTop(2)) - (await stageTop())), {
          timeout: 4000,
        })
        .toBeLessThan(24);
      await page
        .getByRole("button", { name: /previous photograph/i })
        .click();
      await expect
        .poll(async () => Math.abs((await frameTop(1)) - (await stageTop())), {
          timeout: 4000,
        })
        .toBeLessThan(24);
      // Hiding again restores the quiet default.
      await showChrome(page);
      await page.getByRole("button", { name: "Gallery Settings", exact: true }).click();
      await page
        .getByRole("switch", { name: /^arrows$/i })
        .click();
      await expect(page.locator("[data-nav-arrow]")).toHaveCount(0);
      await page.keyboard.press("Escape");
      // Single mode brings them back, stepping one image at a time.
      await showChrome(page);
      await page.getByRole("button", { name: "Gallery Settings", exact: true }).click();
      await page.getByRole("radio", { name: "One by one" }).click();
      await expect(page.locator("[data-stage]")).toHaveClass(/mode-single/);
      await page.keyboard.press("Escape");
      await expect(page.locator("[data-nav-arrow]")).toHaveCount(2);
      await page.getByRole("button", { name: /next photograph/i }).click();
      // The two-beat fade commits the index after the out-fade + decode
      // — poll for the dock instead of reading the same frame.
      let docked = "1";
      await expect
        .poll(async () => {
          docked =
            (await page
              .locator("[data-stage] [aria-current='true']")
              .getAttribute("data-index")) ?? "1";
          return Number(docked);
        })
        .toBeGreaterThan(1);
      await openInfoDialog(page);
      await expect(
        page.getByRole("dialog", { name: `Photograph ${docked} of ${await imageCount(page)}` }),
      ).toBeVisible();
    });

    test("nav arrows are opt-in on every pointer; enabled arrows dock at the bottom corners", async ({
      page,
    }) => {
      await dismissCurtain(page);
      // Arrows are off by default on every pointer — Display settings
      // opt them in per gallery.
      await expect(page.locator("[data-nav-arrow]")).toHaveCount(0);
      await ensureNavArrows(page);
      const stage = await page
        .locator("[data-stage]")
        .evaluate((el) => el.getBoundingClientRect());
      const boxes = await page
        .locator("[data-nav-arrow]")
        .evaluateAll((els) =>
          els.map((el) => {
            const r = el.getBoundingClientRect();
            return { left: r.left, right: r.right, bottom: r.bottom };
          }),
        );
      // ← hugs the bottom-left corner, → the bottom-right.
      expect(boxes[0].left).toBeLessThan(stage.left + stage.width * 0.3);
      expect(boxes[1].right).toBeGreaterThan(
        stage.right - stage.width * 0.3,
      );
      expect(boxes[0].bottom).toBeGreaterThan(stage.bottom - 100);
      expect(boxes[1].bottom).toBeGreaterThan(stage.bottom - 100);
    });

    test("the position count tracks the active photograph and opens the picker", async ({
      page,
    }) => {
      await dismissCurtain(page);
      const seq = page.locator("[data-chrome-position]");
      await expect(seq).toHaveText(`1 of ${await imageCount(page)}`);
      await expect(seq).toHaveAttribute(
        "aria-label",
        `Photograph 1 of ${await imageCount(page)} — open kashmir`,
      );

      // The count tracks the reported index as the strip advances.
      await advanceToNextImage(page);
      await expect(seq).toHaveText(`2 of ${await imageCount(page)}`);

      // The pill is a button — clicking it raises the selector.
      await showChrome(page);
      await seq.click();
      await expect(page.locator(".viewer-filmstrip")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.locator(".viewer-filmstrip")).toBeHidden();
    });

    test("one-by-one slides both frames together and reverses on back", async ({
      page,
    }) => {
      // The slide is motion — opt back out of the suite-wide
      // reduced-motion emulation so the transition actually runs. The
      // mode comes from persisted prefs, not the bobbing settings tab,
      // which is intentionally click-unstable under no-preference.
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await page.context().addInitScript(
        (slug) =>
          window.localStorage.setItem(
            `manorama:view:${slug}`,
            JSON.stringify({ mode: "single" }),
          ),
        SLUG,
      );
      await dismissCurtain(page);
      await expect(page.locator("[data-stage]")).toHaveClass(/mode-single/);
      // Sample both keyframes at exactly the same point, independent of
      // the test runner's polling rate.
      await page.addStyleTag({ content: ".viewer-track--single[data-slide] .viewer-frame { animation-play-state: paused; animation-delay: -100ms; }" });
      for (const [key, direction, target] of [["ArrowRight", 1, "2"], ["ArrowLeft", -1, "1"]] as const) {
        await page.keyboard.press(key);
        const pair = await page.locator("[data-track][data-slide]").evaluate((track) => {
          const frame = (name: string) => track.querySelector<HTMLElement>(".viewer-frame--" + name)!;
          const left = (name: string) => frame(name).getBoundingClientRect().left - track.getBoundingClientRect().left;
          const result = { from: left("leaving"), to: left("entering"), width: track.getBoundingClientRect().width,
            opacity: ["leaving", "entering"].map(name => getComputedStyle(frame(name)).opacity) };
          for (const animation of track.getAnimations({ subtree: true })) {
            if (animation instanceof CSSAnimation && animation.animationName.startsWith("single-")) animation.finish();
          }
          return result;
        });
        expect(pair.from * direction).toBeLessThan(0);
        expect(pair.to * direction).toBeGreaterThan(0);
        expect(Math.abs(pair.to - pair.from)).toBeCloseTo(pair.width, 0);
        expect(pair.opacity).toEqual(["1", "1"]);
        await expect(page.locator("[data-track][data-slide]")).toHaveCount(0);
        await expect(page.locator(".viewer-frame[aria-current=true]")).toHaveAttribute("data-index", target);
      }
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.keyboard.press("ArrowRight");
      await expect(page.locator(".viewer-frame[aria-current=true]")).toHaveAttribute("data-index", "2");
      await expect(page.locator("[data-track][data-slide]")).toHaveCount(0);
    });

    test("extended range is reserved for the photograph on the stage", async ({
      page,
    }) => {
      await dismissCurtain(page);
      const ranges = await page.evaluate(() => {
        if (!CSS.supports("dynamic-range-limit", "standard")) return null;
        const limit = (el: Element) => getComputedStyle(el).getPropertyValue("dynamic-range-limit");
        const images = [...document.querySelectorAll("img")];
        return {
          root: limit(document.documentElement),
          stage: [...new Set(images.filter((img) => img.matches(".viewer-frame .frame-img")).map(limit))],
          elsewhere: [...new Set(images.filter((img) => !img.matches(".viewer-frame .frame-img")).map(limit))],
          stageCount: images.filter((img) => img.matches(".viewer-frame .frame-img")).length,
        };
      });
      // An engine without the property has nothing to limit.
      test.skip(ranges === null, "dynamic-range-limit is not supported by this browser");
      expect(ranges!.root).toBe("standard");
      expect(ranges!.stageCount).toBeGreaterThan(0);
      expect(ranges!.stage).toEqual(["no-limit"]);
      expect(ranges!.elsewhere.filter((value) => value !== "standard")).toEqual([]);
    });

    test("one-by-one keeps the photograph under the finger for the whole swipe", async ({
      page,
    }) => {
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await page.context().addInitScript(
        (slug) =>
          window.localStorage.setItem(
            `manorama:view:${slug}`,
            JSON.stringify({ mode: "single" }),
          ),
        SLUG,
      );
      await dismissCurtain(page);
      const stage = page.locator("[data-stage]");
      await expect(stage).toHaveClass(/mode-single/);
      const box = (await stage.boundingBox())!;
      const cx = box.x + box.width / 2;
      const cy = box.y + box.height / 2;
      const current = page.locator(".viewer-frame[aria-current=true]");
      const track = page.locator("[data-track]");
      // Where the three frames sit, measured from the track's own left edge.
      const lefts = () => track.evaluate((el) => {
        const origin = el.getBoundingClientRect().left;
        const active = el.querySelector<HTMLElement>('.viewer-frame[aria-current="true"]')!;
        const left = (frame: Element | null) => frame ? Math.round(frame.getBoundingClientRect().left - origin) : null;
        const next = active.nextElementSibling?.classList.contains("viewer-frame") ? active.nextElementSibling : null;
        return {
          drag: el.getAttribute("data-drag"),
          current: left(active),
          next: left(next),
          nextOpacity: next ? getComputedStyle(next).opacity : null,
          width: Math.round(el.getBoundingClientRect().width),
        };
      });
      const drag = async (dx: number, steps: number, hold: number) => {
        await page.mouse.move(cx, cy);
        await page.mouse.down();
        await page.mouse.move(cx + dx, cy, { steps });
        if (hold) await page.waitForTimeout(hold);
      };
      const rested = async (index: string) => {
        await expect(track).not.toHaveAttribute("data-drag", /.*/);
        await expect(track).not.toHaveAttribute("data-slide", /.*/);
        await expect(current).toHaveAttribute("data-index", index);
        expect((await lefts()).current).toBe(0);
      };

      // Mid-swipe, before the finger lifts: the photograph has travelled
      // with it and the next one is alongside, a stage width away.
      const far = -Math.round(box.width * 0.45);
      await drag(far, 8, 150);
      const mid = await lefts();
      expect(mid.drag).toBe("active");
      expect(mid.current).toBe(far + 6);
      expect(mid.next).toBe(far + 6 + mid.width);
      expect(mid.nextOpacity).toBe("1");
      await expect(current).toHaveAttribute("data-index", "1");
      // The release finishes the journey from there; it does not restart it.
      await page.addStyleTag({ content: ".viewer-track--single[data-slide] .viewer-frame { animation-play-state: paused; }" });
      await page.mouse.up();
      const leaving = await page.locator("[data-track][data-slide]").evaluate((el) => {
        const frame = el.querySelector<HTMLElement>(".viewer-frame--leaving")!;
        const left = Math.round(frame.getBoundingClientRect().left - el.getBoundingClientRect().left);
        for (const animation of el.getAnimations({ subtree: true })) {
          if (animation instanceof CSSAnimation && animation.animationName.startsWith("single-")) animation.finish();
        }
        return left;
      });
      expect(leaving).toBe(far + 6);
      await rested("2");

      // A short, slow drag is a change of mind: it springs back.
      await drag(-30, 4, 150);
      expect((await lefts()).current).toBe(-24);
      await page.mouse.up();
      await rested("2");

      // A quick flick the same short distance carries through.
      await page.addStyleTag({ content: ".viewer-track--single[data-slide] .viewer-frame { animation-play-state: running !important; }" });
      await drag(60, 3, 0);
      await page.mouse.up();
      await rested("1");

      // Past the first photograph there is nothing to bring in.
      await drag(200, 6, 150);
      const edge = await lefts();
      expect(edge.current).toBeGreaterThan(0);
      expect(edge.current).toBeLessThan(80);
      await page.mouse.up();
      await rested("1");

      // Caught while it springs back, it stays where it was caught: the
      // give at the edge is not applied a second time.
      const caught = await track.evaluate(async (el) => {
        const frame = () => el.querySelector<HTMLElement>('.viewer-frame[aria-current="true"]')!;
        const at = () => frame().getBoundingClientRect().left - el.getBoundingClientRect().left;
        const stage = el.closest<HTMLElement>("[data-stage]")!;
        stage.setPointerCapture = () => {};
        stage.releasePointerCapture = () => {};
        const send = (type: string, x: number) => frame().dispatchEvent(new PointerEvent(type, {
          bubbles: true, isPrimary: true, pointerId: 7, pointerType: "touch", clientX: x, clientY: 300 }));
        send("pointerdown", 100);
        send("pointermove", 300);
        const pulled = at();
        send("pointercancel", 300);
        // Hold the spring at its very start, so the catch is exact.
        el.getAnimations({ subtree: true }).forEach((animation) => { animation.pause(); animation.currentTime = 0; });
        send("pointerdown", 200);
        const held = at();
        send("pointermove", 220);
        const moved = at();
        send("pointercancel", 220);
        return { pulled, held, moved };
      });
      expect(caught.pulled).toBeGreaterThan(40);
      expect(caught.held).toBeCloseTo(caught.pulled, 0);
      expect(caught.moved - caught.held).toBeCloseTo(20 * 0.28, 0);
      await rested("1");

      // A jump past the neighbour is not catchable: the photograph being
      // left is not beside the one arriving, so a touch lets it finish.
      await page.addStyleTag({ content: ".viewer-track--single[data-slide] .viewer-frame { animation-play-state: paused !important; animation-delay: -100ms !important; }" });
      await page.keyboard.press("g");
      await page.locator(".viewer-filmstrip-item").nth(3).click();
      const jump = page.locator("[data-track][data-slide]");
      await expect(jump).toHaveCount(1);
      const touched = await jump.evaluate((el) => {
        const leaving = el.querySelector<HTMLElement>(".viewer-frame--leaving")!;
        leaving.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, isPrimary: true, pointerId: 8, pointerType: "touch", clientX: 200, clientY: 300 }));
        const state = { drag: el.getAttribute("data-drag"), from: leaving.dataset.index };
        leaving.dispatchEvent(new PointerEvent("pointercancel", { bubbles: true, isPrimary: true, pointerId: 8, pointerType: "touch", clientX: 200, clientY: 300 }));
        return state;
      });
      expect(touched).toEqual({ drag: null, from: "1" });
      await expect(jump.locator(".viewer-frame--leaving")).toHaveAttribute("data-index", "1");
      await rested("4");
      await page.keyboard.press("Home");
      await rested("1");

      // Reduced motion: nothing rides the finger, the swipe still steps.
      await page.emulateMedia({ reducedMotion: "reduce" });
      await drag(-120, 4, 0);
      expect((await lefts()).drag).toBeNull();
      await page.mouse.up();
      await rested("2");
    });

    test("vertical view complements Strip without pairing or altering source proportions", async ({
      page,
    }) => {
      // The walk decodes real provider originals — multi-MB fetches through
      // the proxy — so the per-frame wait needs headroom beyond 30s.
      test.setTimeout(120000);
      await dismissCurtain(page);
      await expect(page.locator('[data-portrait-pair="true"]')).toHaveCount(0);
      // The radios are visually hidden inside their labels — drive the
      // label, the element a pointer actually hits.
      await showChrome(page);
      await page.getByRole("button", { name: "Gallery Settings", exact: true }).click();
      await page.getByRole("radio", { name: "Scroll" }).click();
      await expect(page.locator("[data-stage]")).toHaveClass(/mode-vertical/);
      await page.keyboard.press("Escape");
      // Vertical mode mounts .frame-img only for the ACTIVE frame, so the
      // spec walks the sequence and samples each orientation the first
      // time a frame of that kind activates — real album order decides
      // which index that is, and an album may lack one entirely.
      const total = await imageCount(page);
      const samples: Record<
        string,
        {
          stageWidth: number; stageHeight: number; dpr: number;
          gutterX: number;
          width: number; height: number;
          naturalWidth: number; naturalHeight: number;
          sourceRatio: number; renderedRatio: number;
        }
      > = {};
      for (let i = 0; i < total && !(samples.landscape && samples.portrait); i++) {
        const sample = await page.evaluate(async () => {
          const stage = document.querySelector<HTMLElement>("[data-stage]")!;
          const frame = document.querySelector<HTMLElement>(
            '.viewer-frame[aria-current="true"]',
          );
          const image =
            frame?.querySelector<HTMLImageElement>("img.frame-img");
          if (!frame || !image) return null;
          try {
            await Promise.race([
              image.decode(),
              new Promise((_, reject) =>
                setTimeout(() => reject(new Error("decode timeout")), 8000),
              ),
            ]);
          } catch {
            return null;
          }
          // decode() resolves before the onLoad heal that corrects staged
          // geometry when stored dims disagree with the real file — wait two
          // frames so the measurement sees the settled size.
          await new Promise((resolve) =>
            requestAnimationFrame(() =>
              requestAnimationFrame(() => setTimeout(resolve, 60)),
            ),
          );
          const rect = image.getBoundingClientRect();
          return {
            orientation: frame.dataset.orientation!,
            stageWidth: stage.clientWidth,
            stageHeight: stage.clientHeight,
            dpr: window.devicePixelRatio,
            /* Vertical rails are staging slack, not frame CSS: under a
               visible canvas the app stages each frame against a box
               20px narrower than the stage and centres it, so width
               never touches the stage edges. The bare stage ('none',
               embedded demo only) stages against the raw width. */
            gutterX: stage.classList.contains("bg-none") ? 0 : 20,
            width: rect.width,
            height: rect.height,
            naturalWidth: image.naturalWidth,
            naturalHeight: image.naturalHeight,
            sourceRatio: image.naturalWidth / image.naturalHeight,
            renderedRatio: rect.width / rect.height,
          };
        });
        if (sample) samples[sample.orientation] ??= sample;
        if (i + 1 < total && !(samples.landscape && samples.portrait)) await advanceToNextImage(page);
      }
      if (!samples.landscape || !samples.portrait) {
        test.skip(true, "seeded album contains only one orientation");
      }
      const geometry = {
        stageWidth: samples.landscape!.stageWidth,
        stageHeight: samples.landscape!.stageHeight,
        landscape: samples.landscape!,
        portrait: samples.portrait!,
      };
      /* Vertical scroll fits width-first: display width is the stage
         width minus the canvas rails the spaced frames carry either
         side (measured, never assumed), bounded by natural pixels at
         the effective DPR (capped at 2), and bounded again by stage
         height times the source ratio — every orientation fits inside
         the viewport height rather than running long. */
      const effectiveDpr = Math.min(geometry.landscape.dpr || 1, 2);
      const landscapeTarget = Math.min(
        geometry.stageWidth - geometry.landscape.gutterX,
        geometry.stageHeight * geometry.landscape.sourceRatio,
        geometry.landscape.naturalWidth / effectiveDpr,
      );
      expect(
        Math.abs(geometry.landscape.width - landscapeTarget),
      ).toBeLessThanOrEqual(1);
      expect(
        Math.abs(geometry.landscape.height - landscapeTarget / geometry.landscape.sourceRatio),
      ).toBeLessThanOrEqual(2);
      const portraitTarget = Math.min(
        geometry.stageWidth - geometry.portrait.gutterX,
        geometry.stageHeight * geometry.portrait.sourceRatio,
        geometry.portrait.naturalWidth / effectiveDpr,
      );
      expect(
        Math.abs(geometry.portrait.width - portraitTarget),
      ).toBeLessThanOrEqual(1);
      expect(
        Math.abs(geometry.portrait.height - portraitTarget / geometry.portrait.sourceRatio),
      ).toBeLessThanOrEqual(2);
      expect(
        Math.abs(
          geometry.landscape.renderedRatio - geometry.landscape.sourceRatio,
        ),
      ).toBeLessThan(0.01);
      expect(
        Math.abs(
          geometry.portrait.renderedRatio - geometry.portrait.sourceRatio,
        ),
      ).toBeLessThan(0.01);
    });

    test("Strip arrows make a continuous sub-viewport advance", async ({
      page,
    }) => {
      await dismissCurtain(page);
      // A mid-measure heal teleports track.left the same way as the drag
      // specs — wait out the mounted window's decodes before reading it.
      await waitForMountedDecodes(page);
      // Hidden by default on coarse pointers — enable where the run needs them.
      await ensureNavArrows(page);
      await expect(page.locator("[data-nav-arrow]")).toHaveCount(2);
      const before = await page
        .locator("[data-track]")
        .evaluate((track) => track.getBoundingClientRect().left);
      const viewportWidth = await page
        .locator("[data-stage]")
        .evaluate((stage) => stage.clientWidth);
      // The advance docks the NEXT FRAME's left edge at the stage edge,
      // capped at one viewport — on a phone a portrait frame is ~256px,
      // far under any fraction of the viewport, so the contract is the
      // docking distance itself, not a minimum travel.
      const docking = await page.locator("[data-stage]").evaluate((stage) => {
        const track = stage.querySelector<HTMLElement>("[data-track]")!;
        const base = -new DOMMatrixReadOnly(
          getComputedStyle(track).transform,
        ).e;
        const frames = [
          ...track.querySelectorAll<HTMLElement>(
            "[data-index], [data-endcard]",
          ),
        ];
        let frame = frames[0] ?? null;
        for (const candidate of frames) {
          if (candidate.offsetLeft > base + 1) break;
          frame = candidate;
        }
        const next = frame?.nextElementSibling as HTMLElement | null;
        return { base, nextOffsetLeft: next?.offsetLeft ?? null };
      });
      const expected = Math.min(
        viewportWidth,
        Math.max(0, (docking.nextOffsetLeft ?? docking.base + viewportWidth) - docking.base),
      );
      await page.getByRole("button", { name: /next photograph/i }).click();
      await waitForTrackSettled(page);
      const after = await page
        .locator("[data-track]")
        .evaluate((track) => track.getBoundingClientRect().left);
      const advance = Math.abs(after - before);
      expect(Math.abs(advance - expected)).toBeLessThanOrEqual(2);
      expect(advance).toBeLessThanOrEqual(viewportWidth + 1);
    });

    test("the strip ends on a 'The End.' card instead of wrapping", async ({
      page,
      playwright,
    }) => {
      // Spawned fixtures carry truthful dims — the strip never heals
      // mid-spec, so end-of-strip assertions aren't racing decode-time
      // width corrections. The finale is a sliver narrower than every
      // stage: it never reaches the left edge, which is what used to
      // stall the counter one short of the total.
      const request = await retentionApi(playwright);
      await spawnGalleries(request, [
        {
          slug: `endcap-${vp.name}`,
          images: [
            ...[0, 1, 2, 3, 4].map((i) => fixtureImage(`cap-w${i}`, 2400, 1600)),
            ...[5, 6, 7].map((i) => fixtureImage(`cap-p${i}`, 1200, 1800)),
            fixtureImage("cap-last", 300, 1200),
          ],
        },
      ]);
      await request.dispose();
      await dismissCurtain(page, `${BASE}/${RETENTION_OWNER}/endcap-${vp.name}`);
      const endcap = page.locator("[data-endcard]");
      await expect(endcap).toHaveCount(1);
      await expect(endcap).toHaveText(/The\s*End\./);
      // A borderless faux frame: wordmark type 3×, 40px side padding,
      // the stage's height inside its 10px canvas gutters — wider
      // than the old fixed 100px.
      const stageBox = await page.locator("[data-stage]").boundingBox();
      const capBox = await endcap.boundingBox();
      const capGutterY = await endcap.evaluate((el) => {
        const cs = getComputedStyle(el);
        return parseFloat(cs.marginTop) + parseFloat(cs.marginBottom);
      });
      expect(capBox!.width).toBeGreaterThan(110);
      expect(Math.abs(capBox!.height + capGutterY - stageBox!.height)).toBeLessThan(2);

      await ensureNavArrows(page);
      await page.keyboard.press("Escape");
      // Reaching the last photograph alone does NOT reveal the card —
      // the pan range ends at the photo's right edge. The counter still
      // counts it: the finale never reaches the left edge, so the docked
      // end must report the final image.
      const total = 9;
      await page.keyboard.press("End");
      await waitForTrackSettled(page);
      await expect(page.locator("[data-chrome-position]")).toHaveText(`${total} of ${total}`);
      const hidden = await endcap.boundingBox();
      expect(hidden!.x).toBeGreaterThanOrEqual(
        stageBox!.x + stageBox!.width - 1,
      );

      // Stepping past the end slides it in flush with the stage's right.
      await page.getByRole("button", { name: /next photograph/i }).click();
      await waitForTrackSettled(page);
      const shown = await endcap.boundingBox();
      /* The card docks flush by its margin box: the spaced canvas
         leaves the same 10px gutter after the finale as between
         every pair of neighbours. */
      const capTrailing = await endcap.evaluate(
        (el) => parseFloat(getComputedStyle(el).marginRight) || 0,
      );
      expect(
        Math.abs(
          shown!.x + shown!.width + capTrailing - (stageBox!.x + stageBox!.width),
        ),
      ).toBeLessThan(2);

      // The card carries a quiet Rewind that runs the strip home in a
      // fixed 0.75s ease-in-out and re-arms the reveal.
      const reset = endcap.getByRole("button", { name: /^rewind$/i });
      await expect(reset).toBeVisible();
      await reset.click();
      await waitForTrackSettled(page);
      await expect(page.locator("[data-chrome-position]")).toHaveText("1 of 9");
      await expect(
        page.locator("[aria-current='true']"),
      ).toHaveAttribute("data-index", "1");
      const rearmed = await endcap.boundingBox();
      expect(rearmed!.x).toBeGreaterThanOrEqual(
        stageBox!.x + stageBox!.width - 1,
      );

      // Reveal it once more for the no-wrap checks.
      await page.keyboard.press("End");
      await waitForTrackSettled(page);
      await page.getByRole("button", { name: /next photograph/i }).click();
      await waitForTrackSettled(page);

      // And the arrow stops there — no wrap back to the first image.
      // (The card staying flush-right is the check: a healed frame can
      // legitimately re-anchor the track transform, so compare the
      // card's box rather than the track's origin.)
      await page.getByRole("button", { name: /next photograph/i }).click();
      await waitForTrackSettled(page);
      const stillShown = await endcap.boundingBox();
      expect(
        Math.abs(
          stillShown!.x + stillShown!.width + capTrailing - (stageBox!.x + stageBox!.width),
        ),
      ).toBeLessThan(2);
      // aria-current is the leftmost visible frame — on wide stages
      // that is an earlier photo, so the no-wrap check is "not 1".
      await expect(
        page.locator("[aria-current='true']"),
      ).not.toHaveAttribute("data-index", "1");

      // The card ends every layout — in Scroll it is a footer frame in
      // the feed itself rather than a slid-in faux frame.
      await showChrome(page);
      await page.getByRole("button", { name: "Gallery Settings", exact: true }).click();
      await page.getByRole("radio", { name: "Scroll" }).click();
      await expect(page.locator("[data-stage]")).toHaveClass(/mode-vertical/);
      const feedCard = page.locator(".viewer-endcap--feed");
      await expect(feedCard).toHaveCount(1);
      await expect(feedCard).toHaveText(/The\s*End\./);
      await expect(feedCard.getByRole("button", { name: /^rewind$/i })).toBeAttached();
    });

    test("enabled arrows live in a reserved 64px bar beneath the photographs", async ({
      page,
    }) => {
      await dismissCurtain(page);
      const stage = page.locator("[data-stage]");
      await ensureNavArrows(page);
      await expect(stage).toHaveClass(/has-arrow-bar/);
      // The stage cedes exactly the bar: viewport minus 64px (plus any
      // safe-area inset, which is 0 in every matrix viewport).
      const geo = await page.evaluate(() => {
        const s = document.querySelector("[data-stage]")!.getBoundingClientRect();
        return {
          stageBottom: s.bottom,
          stageHeight: s.height,
          stageRight: s.right,
          viewportH: window.innerHeight,
          viewportW: window.innerWidth,
        };
      });
      expect(Math.abs(geo.stageBottom - (geo.viewportH - 64))).toBeLessThan(2);
      expect(Math.abs(geo.stageHeight - (geo.viewportH - 64))).toBeLessThan(2);
      // Both buttons sit inside the bar — below the stage, never on a
      // photograph — with ← at the left corner and → at the right.
      const bar = page.locator(".stage-arrows");
      const barBox = await bar.boundingBox();
      expect(Math.abs(barBox!.height - 64)).toBeLessThan(2);
      expect(barBox!.y).toBeGreaterThanOrEqual(geo.stageBottom - 1);
      const [prevBox, nextBox] = await page.locator("[data-nav-arrow]").evaluateAll(
        (els) => els.map((el) => el.getBoundingClientRect()),
      );
      expect(prevBox.top).toBeGreaterThanOrEqual(geo.stageBottom - 1);
      expect(nextBox.top).toBeGreaterThanOrEqual(geo.stageBottom - 1);
      expect(prevBox.left).toBeLessThan(geo.viewportW * 0.3);
      expect(nextBox.right).toBeGreaterThan(geo.viewportW * 0.7);
      // Turning arrows off hands the height straight back to the stage.
      await showChrome(page);
      await page.getByRole("button", { name: "Gallery Settings", exact: true }).click();
      await page.getByRole("switch", { name: /^arrows$/i }).click();
      await expect(stage).not.toHaveClass(/has-arrow-bar/);
      const restored = await page.evaluate(
        () => document.querySelector("[data-stage]")!.getBoundingClientRect().height,
      );
      expect(Math.abs(restored - geo.viewportH)).toBeLessThan(2);
    });

    test("one-by-one ends on the end card as an overlay; prev closes it", async ({
      page,
    }) => {
      await page.context().addInitScript(
        (slug) =>
          window.localStorage.setItem(
            `manorama:view:${slug}`,
            JSON.stringify({ mode: "single" }),
          ),
        SLUG,
      );
      await dismissCurtain(page);
      await expect(page.locator("[data-stage]")).toHaveClass(/mode-single/);
      const card = page.locator(".viewer-endcap--single");
      await expect(card).not.toHaveClass(/is-open/);
      await expect(card).toBeHidden();
      await page.keyboard.press("End");
      // Next on the last photograph fades the card in over it.
      await page.keyboard.press("ArrowRight");
      await expect(card).toHaveClass(/is-open/);
      await expect(card).toHaveText(/The\s*End\./);
      await expect(card.getByRole("button", { name: /^rewind$/i })).toBeVisible();
      // Rewind is the card's only exit by design — the chrome's own Library
      // pill is the way back, not a second door under "The End."
      await expect(
        card.getByRole("button", { name: /^library$/i }).or(card.getByRole("link", { name: /^library$/i })),
      ).toHaveCount(0);
      // Prev simply closes the card — the last photograph is still live.
      await page.keyboard.press("ArrowLeft");
      await expect(card).not.toHaveClass(/is-open/);
      await expect(page.locator("[aria-current='true']")).toHaveAttribute(
        "data-index",
        `${await imageCount(page)}`,
      );
      // Rewind from a fresh reveal lands on the first photograph.
      await page.keyboard.press("ArrowRight");
      await card.getByRole("button", { name: /^rewind$/i }).click();
      await expect(page.locator("[aria-current='true']")).toHaveAttribute("data-index", "1");
    });

    test("rewind is a fixed 0.75s ride home, or an instant jump under reduced motion", async ({
      page,
    }) => {
      const trackX = () =>
        page.locator("[data-track]").evaluate((el) => {
          const t = getComputedStyle(el).transform;
          return t === "none" ? 0 : new DOMMatrixReadOnly(t).e;
        });
      // Motion on first: the ride takes real time but lands inside a
      // bounded window — a deliberate return, never a wrap-jump.
      const rewindBtn = () =>
        page.locator("[data-endcard]").getByRole("button", { name: /^rewind$/i });
      const revealEndcard = async () => {
        // A narrow stage needs two presses: the first only end-docks the
        // last photograph, the second reveals the card. Wide stages do
        // it in one — the loop covers both without pressing past.
        const next = page.getByRole("button", { name: /next photograph/i });
        // A hop can pull several fresh frames into the lazy-load window at
        // once on a wide stage — their heals inflate the card's offset
        // faster than one advance covers, so the bound has to outlive the
        // decode cascade, not just the strip's length.
        for (let i = 0; i < 16; i++) {
          await next.click();
          await waitForTrackSettled(page);
          await waitForMountedDecodes(page);
          const box = await rewindBtn().boundingBox();
          if (box && box.x + box.width / 2 < page.viewportSize()!.width) return;
        }
        throw new Error("endcard never slid on stage");
      };
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await dismissCurtain(page);
      await ensureNavArrows(page);
      await page.keyboard.press("End");
      await waitForTrackSettled(page);
      // Frames at the strip's tail mount + decode on the End ride — let
      // their heals land before the reveal measures the card's slide.
      await waitForMountedDecodes(page);
      await revealEndcard();
      await rewindBtn().click();
      // Still travelling well after the click — not an instant snap.
      await page.waitForTimeout(300);
      expect(await trackX()).toBeLessThan(-1);
      // And it lands inside the fixed-duration ride, on the first photo.
      await expect.poll(trackX, { timeout: 2500 }).toBe(0);
      await expect(page.locator("[aria-current='true']")).toHaveAttribute("data-index", "1");
      // Reduced motion lands immediately — far inside the 750ms ride.
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.keyboard.press("End");
      await waitForTrackSettled(page);
      await revealEndcard();
      const quickStart = Date.now();
      await rewindBtn().click();
      await expect(page.locator("[aria-current='true']")).toHaveAttribute("data-index", "1");
      expect(await trackX()).toBe(0);
      expect(Date.now() - quickStart).toBeLessThan(500);
    });

    test("dragging past the last photograph reveals the endcard", async ({
      page,
      playwright,
    }) => {
      const request = await retentionApi(playwright);
      await spawnGalleries(request, [
        {
          slug: `endcap-drag-${vp.name}`,
          images: [
            ...[0, 1, 2].map((i) => fixtureImage(`cap-d${i}`, 2400, 1600)),
            fixtureImage("cap-d-last", 300, 1200),
          ],
        },
      ]);
      await request.dispose();
      await dismissCurtain(page, `${BASE}/${RETENTION_OWNER}/endcap-drag-${vp.name}`);
      const stageBox = await page.locator("[data-stage]").boundingBox();
      await page.keyboard.press("End");
      await waitForTrackSettled(page);
      const endcap = page.locator("[data-endcard]");
      expect(
        (await endcap.boundingBox())!.x,
      ).toBeGreaterThanOrEqual(stageBox!.x + stageBox!.width - 1);
      // A pull past the strip's end carries the card in with the drag.
      const cx = stageBox!.x + stageBox!.width / 2;
      const cy = stageBox!.y + stageBox!.height / 2;
      await page.mouse.move(cx, cy);
      await page.mouse.down();
      await page.mouse.move(cx - 160, cy, { steps: 12 });
      await page.mouse.up();
      await waitForTrackSettled(page);
      const shown = await endcap.boundingBox();
      expect(shown!.x).toBeLessThan(stageBox!.x + stageBox!.width - 1);
    });

    test("no layout shift while images load", async ({ page, playwright }) => {
      // Runs on a spawned gallery whose manifest dims match the real
      // pixels: frames are born at their final geometry, so nothing
      // reflows. (Thumbnail-probed manifests self-correct on decode —
      // that reflow is the heal doing its job, not layout instability.)
      const request = await retentionApi(playwright);
      await spawnGalleries(request, [
        {
          slug: `cls-${vp.name}`,
          images: ["cls-a", "cls-b", "cls-c"].map((id, i) =>
            fixtureImage(id, 2400 - i * 200, 1600),
          ),
        },
      ]);
      await request.dispose();
      await dismissCurtain(page, `${BASE}/${RETENTION_OWNER}/cls-${vp.name}`);
      const cls = await page.evaluate(
        () =>
          new Promise<number>((resolve) => {
            let cls = 0;
            new PerformanceObserver((list) => {
              for (const e of list.getEntries() as any)
                if (!e.hadRecentInput) cls += e.value;
            }).observe({ type: "layout-shift", buffered: true });
            setTimeout(() => resolve(cls), 3000);
          }),
      );
      expect(cls).toBeLessThan(0.02);
    });

    test("accessibility: axe clean on stage and modal", async ({ page }) => {
      await dismissCurtain(page);
      expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
      await openInfoDialog(page);
      expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    });

    test("c2pa: credentialed image validates, unsigned shows quiet state", async ({
      page,
    }) => {
      await dismissCurtain(page);
      await openInfoDialog(page);
      const panel = page.getByRole("dialog").locator("[data-c2pa-panel]");
      await expect(panel).toBeVisible();
      await expect(panel).not.toContainText(/error/i);
      // valid summary OR the neutral no-credentials line — never a broken panel
      await expect(panel).toContainText(
        /content credentials|no content credentials/i,
      );
    });
  });
}

test("alternate modes switch instantly and preserve the current image", async ({
  page,
}) => {
  await dismissCurtain(page);
  await advanceToNextImage(page);
  const total = await imageCount(page);
  // Mode radios live in the display-settings panel and are visually
  // hidden — drive their labels. Position reports through the info dialog.
  await showChrome(page);
  await page.getByRole("button", { name: "Gallery Settings", exact: true }).click();
  await page
    .getByRole("radio", { name: "Scroll" })
    .click();
  await expect(page.locator("[data-stage]")).toHaveClass(/mode-vertical/);
  await page.keyboard.press("Escape");
  await openInfoDialog(page);
  await expect(page.getByRole("dialog", { name: `Photograph 2 of ${total}` })).toBeVisible();
  await page.keyboard.press("Escape");
  await showChrome(page);
  await page.getByRole("button", { name: "Gallery Settings", exact: true }).click();
  await page
    .getByRole("radio", { name: "One by one" })
    .click();
  await expect(page.locator("[data-stage]")).toHaveClass(/mode-single/);
  await page.keyboard.press("Escape");
  await openInfoDialog(page);
  await expect(page.getByRole("dialog", { name: `Photograph 2 of ${total}` })).toBeVisible();
  await expect(page).toHaveURL(GALLERY);
});

test("`⇧I` deep-links the current image into the standalone C2PA viewer", async ({
  page,
  context,
  request,
}) => {
  const spawn = await request.post(`${BASE}/.dev-seed/spawn`, {
    data: {
      accountId: "dbid:AAATESTretention",
      galleries: [
        {
          slug: "info-qa",
          layout: "strip",
          images: [
            {
              id: "i0",
              filename: "a.jpg",
              src: "/api/test/a.jpg",
              width: 800,
              height: 600,
              alt: "a",
            },
            {
              id: "i1",
              filename: "b.jpg",
              src: "/api/test/b.jpg",
              width: 800,
              height: 600,
              alt: "b",
            },
          ],
        },
      ],
    },
  });
  expect(spawn.ok()).toBe(true);
  await dismissCurtain(page, `${BASE}/retention-qa/info-qa`);
  const [popup] = await Promise.all([
    context.waitForEvent("page"),
    page.keyboard.press("Shift+I"),
  ]);
  await expect
    .poll(() => popup.url())
    .toMatch(/^https:\/\/c2pa\.creds\.im\/app\/\?uri=/);
  // The deep link carries the absolute image URL — relative proxy srcs are
  // resolved against the gallery origin before encoding.
  expect(decodeURIComponent(popup.url())).toContain(
    `${BASE}/api/test/a.jpg`,
  );
  await popup.close();
  // The gallery itself never navigated.
  await expect(page).toHaveURL(`${BASE}/retention-qa/info-qa`);
});

test("`⇧I` falls back to the in-gallery sheet when the viewer cannot fetch the source", async ({
  page,
  request,
}) => {
  const spawn = await request.post(`${BASE}/.dev-seed/spawn`, {
    data: {
      accountId: "dbid:AAATESTretention",
      galleries: [
        {
          slug: "info-qa-data",
          layout: "strip",
          images: [
            {
              id: "d0",
              filename: "a.jpg",
              src: testPng(800, 600),
              width: 800,
              height: 600,
              alt: "a",
            },
            {
              id: "d1",
              filename: "b.jpg",
              src: testPng(800, 600),
              width: 800,
              height: 600,
              alt: "b",
            },
          ],
        },
      ],
    },
  });
  expect(spawn.ok()).toBe(true);
  await dismissCurtain(page, `${BASE}/retention-qa/info-qa-data`);
  // A data: URI cannot travel to the external viewer — the sheet opens in place.
  await page.keyboard.press("Shift+I");
  await expect(
    page.getByRole("dialog", { name: CONTROL_NAME }),
  ).toBeVisible();
});

test("the info sheet shows the photograph's caption", async ({
  page,
  request,
}) => {
  const spawn = await request.post(`${BASE}/.dev-seed/spawn`, {
    data: {
      accountId: "dbid:AAATESTretention",
      galleries: [
        {
          slug: "caption-qa",
          images: [
            {
              id: "c-a",
              filename: "a.png",
              src: testPng(800, 600),
              width: 800,
              height: 600,
              alt: "a",
              caption: "Caption A",
            },
            {
              id: "c-b",
              filename: "b.png",
              src: testPng(800, 600),
              width: 800,
              height: 600,
              alt: "b",
            },
          ],
        },
      ],
    },
  });
  expect(spawn.ok()).toBe(true);
  await dismissCurtain(page, `${BASE}/retention-qa/caption-qa`);
  await openInfoDialog(page);
  const modal = page.getByRole("dialog", { name: CONTROL_NAME });
  await expect(modal).toBeVisible();
  await expect(modal.getByText("Caption A")).toBeVisible();
  // Uncaptioned items simply omit the row — advance and confirm.
  await page.keyboard.press("Escape");
  await page.keyboard.press("ArrowRight");
  await openInfoDialog(page);
  await expect(
    modal.getByRole("term", { name: /^caption$/i }),
  ).toHaveCount(0);
});

test.describe("display and info sheets", () => {
  test("layout and canvas segments apply live, stay open, and persist", async ({
    page,
  }) => {
    await dismissCurtain(page);
    await showChrome(page);
    await page.getByRole("button", { name: "Gallery Settings", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Settings" });
    await expect(dialog).toBeVisible();

    await dialog.getByRole("radio", { name: "Scroll" }).click();
    await expect(page.locator("[data-stage]")).toHaveClass(/mode-vertical/);
    await expect(dialog).toBeVisible();

    await dialog.getByRole("radio", { name: "Dark" }).click();
    await expect(page.locator(".viewer-stage.bg-dark")).toHaveCount(1);
    await expect(dialog).toBeVisible();

    await page.reload({ waitUntil: "domcontentloaded" });
    await dismissCurtain(page);
    await expect(page.locator("[data-stage]")).toHaveClass(/mode-vertical/);
    await expect(page.locator(".viewer-stage.bg-dark")).toHaveCount(1);

    await showChrome(page);
    await page.getByRole("button", { name: "Gallery Settings", exact: true }).click();
    await dialog.getByRole("radio", { name: "Strip" }).click();
    /* The Blank canvas was retired with the artwork integration — the
       second pairing (Light) round-trips persistence instead. */
    await dialog.getByRole("radio", { name: "Light" }).click();
    await expect(page.locator("[data-stage]")).toHaveClass(/mode-strip/);
    await expect(page.locator(".viewer-stage.bg-light")).toHaveCount(1);
    await page.reload({ waitUntil: "domcontentloaded" });
    await dismissCurtain(page);
    await expect(page.locator("[data-stage]")).toHaveClass(/mode-strip/);
    await expect(page.locator(".viewer-stage.bg-light")).toHaveCount(1);
  });

  test("escape closes the display sheet once and returns focus to its pill", async ({
    page,
  }) => {
    await dismissCurtain(page);
    await showChrome(page);
    const pill = page.getByRole("button", { name: "Gallery Settings", exact: true });
    await pill.click();
    const dialog = page.getByRole("dialog", { name: "Settings" });
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).not.toBeVisible();
    await expect(pill).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog).not.toBeVisible();
  });

  test("the popover anchors to the bottom nav and fills the space between the bars", async ({
    page,
  }) => {
    await dismissCurtain(page);
    await showChrome(page);
    await page.getByRole("button", { name: "Gallery Settings", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Settings" });
    await expect(dialog).toBeVisible();
    const card = (await dialog.boundingBox())!;
    const nav = await page
      .locator("[data-chrome-bottom]")
      .evaluate((el) => el.getBoundingClientRect());
    const viewport = page.viewportSize()!;
    // Fully inside the viewport with at least the 14px margin rule.
    expect(card.x).toBeGreaterThanOrEqual(13);
    expect(card.x + card.width).toBeLessThanOrEqual(viewport.width - 13);
    expect(card.y).toBeGreaterThanOrEqual(0);
    expect(card.y + card.height).toBeLessThanOrEqual(viewport.height);
    // Centred on the nav's centre line when the card fits unclamped —
    // on phone the 14px margins win over the centre.
    const cardCentre = card.x + card.width / 2;
    const navCentre = nav.x + nav.width / 2;
    if (card.width <= viewport.width - 28) {
      expect(Math.abs(cardCentre - navCentre)).toBeLessThanOrEqual(2);
    }
    // The card floats just above the nav it anchors to. The popover's
    // 10px enter animation reads as a flush gap if measured mid-flight —
    // re-measure until the geometry settles (same rule as the phone pass
    // below).
    await expect(async () => {
      const settledCard = (await dialog.boundingBox())!;
      const settledNav = await page
        .locator("[data-chrome-bottom]")
        .evaluate((el) => el.getBoundingClientRect());
      expect(settledNav.top - (settledCard.y + settledCard.height)).toBeGreaterThanOrEqual(8);
      expect(settledNav.top - (settledCard.y + settledCard.height)).toBeLessThanOrEqual(60);
    }).toPass({ timeout: 5000 });
    // The owner gets inline management, never a Details handoff, and the
    // shortcuts section always closes the sheet.
    await expect(dialog.getByRole("button", { name: "Manage gallery" })).toHaveCount(0);
    const sections = dialog.locator(".m-sheet-section");
    const count = await sections.count();
    await expect(sections.nth(count - 1).getByText("Keyboard shortcuts")).toHaveCount(1);
    const viewBox = await dialog.locator("[data-settings-view]").boundingBox();
    const roleBox = await dialog.locator("[data-settings-role]").boundingBox();
    // One column at every width: the role group stacks under View — the
    // two-column split starved the owner rows into clipped values.
    expect(roleBox!.y).toBeGreaterThanOrEqual(viewBox!.y + viewBox!.height - 1);
    expect(Math.abs(viewBox!.x - roleBox!.x)).toBeLessThanOrEqual(4);
    // The body never overflows the card horizontally — nothing inside may
    // touch the card's edges but the containers themselves.
    const bodyOverflow = await dialog.locator(".m-sheet-body").evaluate(
      (el) => el.scrollWidth - el.clientWidth,
    );
    expect(bodyOverflow).toBeLessThanOrEqual(0);

    // The same rules on a phone-width window: one column, and the 14px
    // margins take precedence over the nav-centre anchor.
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await page.setViewportSize({ width: 375, height: 812 });
    await showChrome(page);
    await page.getByRole("button", { name: "Gallery Settings", exact: true }).click();
    await expect(dialog).toBeVisible();
    const smallCard = (await dialog.boundingBox())!;
    const smallNav = await page
      .locator("[data-chrome-bottom]")
      .evaluate((el) => el.getBoundingClientRect());
    expect(smallCard.x).toBeGreaterThanOrEqual(13);
    expect(smallCard.x + smallCard.width).toBeLessThanOrEqual(375 - 13);
    expect(smallCard.y).toBeGreaterThanOrEqual(0);
    expect(smallCard.y + smallCard.height).toBeLessThanOrEqual(812);
    // The popover's 10px enter animation reads as a flush gap if measured
    // mid-flight — re-measure until the geometry settles.
    await expect(async () => {
      const settledCard = (await dialog.boundingBox())!;
      const settledNav = await page
        .locator("[data-chrome-bottom]")
        .evaluate((el) => el.getBoundingClientRect());
      expect(settledNav.top - (settledCard.y + settledCard.height)).toBeGreaterThanOrEqual(8);
      expect(settledNav.top - (settledCard.y + settledCard.height)).toBeLessThanOrEqual(60);
    }).toPass({ timeout: 5000 });
    const smallView = await dialog.locator("[data-settings-view]").boundingBox();
    const smallRole = await dialog.locator("[data-settings-role]").boundingBox();
    // Narrow keeps the same single-column order.
    expect(smallRole!.y).toBeGreaterThanOrEqual(smallView!.y + smallView!.height - 1);
  });

  test("the owner edits the gallery name inline and it persists", async ({
    page,
  }) => {
    await dismissCurtain(page);
    await showChrome(page);
    await page.getByRole("button", { name: "Gallery Settings", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Settings" });
    // Management rows live one level deep — the More Settings page.
    await dialog.getByRole("button", { name: "More Settings", exact: true }).click();
    // Typing inside an editor must not reach the viewer's shortcuts —
    // the "g" completes the name, it does not open the picker. The row's
    // accessible name carries its value, so locate the label inside it.
    await dialog
      .locator(".m-actionrow")
      .filter({ has: page.locator(".m-actionrow-label", { hasText: "Name" }) })
      .first()
      .click();
    const field = dialog.locator(".m-owner-edit input");
    await expect(field).toBeVisible();
    await expect(field).toBeFocused();
    await expect(field).not.toHaveValue("");
    await field.fill("Gallery ta");
    await page.keyboard.press("g");
    await expect(page.locator(".viewer-filmstrip")).toHaveCount(0);
    await expect(field).toHaveValue("Gallery tag");
    await field.press("Enter");
    await expect(dialog.locator(".m-owner-edit")).toHaveCount(0);
    // A reload proves the PATCH landed — the curtain and the panel agree.
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.locator("[data-curtain-title]")).toContainText("Gallery tag");
  });

  test("keyboard shortcuts render only where a fine pointer exists", async ({
    page,
  }) => {
    await dismissCurtain(page);
    await showChrome(page);
    await page.getByRole("button", { name: "Gallery Settings", exact: true }).click();
    const fine = await page.evaluate(() => matchMedia("(pointer: fine)").matches);
    await expect(
      page.getByRole("dialog", { name: "Settings" }).getByText("Keyboard shortcuts"),
    ).toHaveCount(fine ? 1 : 0);
  });

  test("display hints sit beside labels wide and below the control narrow", async ({
    page,
  }) => {
    await dismissCurtain(page);
    await showChrome(page);
    await page.getByRole("button", { name: "Gallery Settings", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Settings" });
    const field = dialog.locator(".m-sheet-field", { hasText: "Canvas" }).first();
    const label = await field.locator(".m-sheet-label").boundingBox();
    const hint = await field.locator(".m-sheet-hint").boundingBox();
    const control = await field.locator(".m-segmented").boundingBox();
    const narrow = await page.evaluate(() => matchMedia("(max-width: 30em)").matches);
    if (narrow) {
      // The hint drops under the control instead of squeezing beside the label.
      expect(hint!.y).toBeGreaterThanOrEqual(control!.y + control!.height - 1);
      expect(hint!.x).toBeLessThanOrEqual(label!.x + 4);
    } else {
      expect(Math.abs(hint!.y - label!.y)).toBeLessThanOrEqual(4);
      expect(hint!.x).toBeGreaterThan(label!.x + label!.width);
    }
    // Neither arrangement may overlap or overflow the field.
    const hint2 = await field.locator(".m-sheet-hint").boundingBox();
    const fieldBox = await field.boundingBox();
    expect(hint2!.x + hint2!.width).toBeLessThanOrEqual(fieldBox!.x + fieldBox!.width + 1);
  });

  test("display controls keep only selected fills on the sheet surface", async ({
    page,
    request,
  }) => {
    const slug = "display-controls";
    const spawn = await request.post(`${BASE}/.dev-seed/spawn`, {
      data: { accountId: DEV_ACCOUNT, galleries: [{ slug }] },
    });
    expect(spawn.status()).toBe(200);
    expect((await spawn.json()).results[0].ok).toBe(true);
    await dismissCurtain(page, `${BASE}/${OWNER}/${slug}`);
    await showChrome(page);
    await page.getByRole("button", { name: "Gallery Settings", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Settings" });
    const view = dialog.locator("[data-settings-view]");

    for (const name of ["Layout", "Canvas"]) {
      const group = view.getByRole("radiogroup", { name, exact: true });
      await expect(group).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      const selected = group.getByRole("radio", { checked: true });
      await expect(selected).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    }

    const arrows = view.getByRole("switch", { name: "Arrows" });
    if ((await arrows.getAttribute("aria-checked")) === "true") await arrows.click();
    const track = arrows.locator(".m-switch-track");
    await expect(track).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await arrows.click();
    await expect(arrows).toHaveAttribute("aria-checked", "true");
    await expect(track).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  });

  test("axe is clean with the display sheet and the info sheet open", async ({
    page,
  }) => {
    await dismissCurtain(page);
    await showChrome(page);
    await page.getByRole("button", { name: "Gallery Settings", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    await page.keyboard.press("Escape");
    await openInfoDialog(page);
    await expect(page.getByRole("dialog", { name: CONTROL_NAME })).toBeVisible();
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  });
});

test("credentials queue: one check per flagged still, retry re-enqueues", async ({
  page,
  request,
}) => {
  const spawn = await request.post(`${BASE}/.dev-seed/spawn`, {
    data: {
      accountId: "dbid:AAATESTretention",
      galleries: [
        {
          slug: "c2pa-queue-qa",
          images: [
            { id: "q-flag", filename: "flagged.png", src: "/c2pa-flagged.png", width: 800, height: 600, alt: "flagged", c2pa: true },
            { id: "q-plain", filename: "plain.png", src: "/c2pa-plain.png", width: 800, height: 600, alt: "plain" },
          ],
        },
      ],
    },
  });
  expect(spawn.ok()).toBe(true);

  let flaggedRequests = 0;
  let plainRequests = 0;
  await page.route("**/c2pa-flagged.png", (route) => {
    flaggedRequests += 1;
    return route.fulfill({
      status: 200,
      contentType: "image/png",
      headers: { "cache-control": "no-store" },
      body: Buffer.from(testPng(4, 4).split(",")[1], "base64"),
    });
  });
  await page.route("**/c2pa-plain.png", (route) => {
    plainRequests += 1;
    return route.fulfill({
      status: 200,
      contentType: "image/png",
      headers: { "cache-control": "no-store" },
      body: Buffer.from(testPng(4, 4).split(",")[1], "base64"),
    });
  });

  await dismissCurtain(page, `${BASE}/retention-qa/c2pa-queue-qa`);
  // The display fetch of the first frame may be in flight — wait for it
  // to settle so the deltas below isolate the credential checks.
  await expect.poll(() => flaggedRequests, { timeout: 15000 }).toBeGreaterThanOrEqual(1);
  const docked = () => page.locator("[data-stage] [aria-current='true']").getAttribute("data-index");
  await expect.poll(docked).toBe("1");
  const panel = page.locator("[data-c2pa-panel]");
  const dialog = page.getByRole("dialog", { name: CONTROL_NAME });
  // Keyboard arrows ride the strip glide, which coalesces on narrow
  // viewports — the picker's thumbnails commit the frame directly.
  const goToFrame = async (itemIndex: number, dockedIndex: string) => {
    // G opens the picker — the chrome pill is inert at rest, so the
    // keyboard path is the deterministic way in.
    await page.keyboard.press("g");
    await expect(page.locator(".viewer-filmstrip")).toBeVisible();
    await page.locator(".viewer-filmstrip-item").nth(itemIndex).click();
    await expect.poll(docked).toBe(dockedIndex);
    await expect(page.locator(".viewer-filmstrip")).toHaveCount(0);
  };

  // Flagged still: open Info → exactly one fetch of its source.
  const beforeFlag = flaggedRequests;
  await openInfoDialog(page);
  await expect(
    panel,
  ).toContainText(/checking content credentials|verified|could not be checked|no content credentials were found/i, { timeout: 30000 });
  await expect.poll(() => flaggedRequests - beforeFlag).toBe(1);
  await page.keyboard.press("Escape");
  await expect(dialog).not.toBeVisible();

  // The unflagged still next door never triggers a check — its panel is
  // the quiet no-credentials line, not the first photo's pending state.
  await goToFrame(1, "2");
  const beforePlain = flaggedRequests + plainRequests;
  await openInfoDialog(page);
  await expect(panel).toContainText(/carries no content credentials/i);
  await page.waitForTimeout(400);
  expect(flaggedRequests + plainRequests).toBe(beforePlain);
  await page.keyboard.press("Escape");
  await expect(dialog).not.toBeVisible();

  // Back on the flagged still: a settled check dedupes the repeat open;
  // when the outcome is unavailable the retry affordance re-enqueues it.
  await goToFrame(0, "1");
  const beforeRetry = flaggedRequests;
  await openInfoDialog(page);
  const retry = panel.getByRole("button", { name: /try again|check on this device/i });
  if (await retry.count()) {
    await retry.click();
    await expect.poll(() => flaggedRequests - beforeRetry, { timeout: 15000 }).toBe(1);
  } else {
    expect(flaggedRequests).toBe(beforeRetry);
  }
});

test("a stalled image re-requests itself instead of staying blank", async ({
  page,
  request,
}) => {
  const spawn = await request.post(`${BASE}/.dev-seed/spawn`, {
    data: {
      accountId: "dbid:AAATESTretention",
      galleries: [
        {
          slug: "watchdog-qa",
          images: [
            {
              id: "w-ok",
              filename: "a.png",
              src: testPng(800, 600),
              width: 800,
              height: 600,
              alt: "a",
            },
            {
              id: "w-dead",
              filename: "dead.png",
              src: "/api/test/definitely-missing.png",
              width: 800,
              height: 600,
              alt: "dead",
            },
          ],
        },
      ],
    },
  });
  expect(spawn.ok()).toBe(true);
  await dismissCurtain(page, `${BASE}/retention-qa/watchdog-qa`);
  // The dead source errors on arrival; the watchdog's fast-path re-requests
  // it cache-busted — no gesture, no reload button.
  const dead = page.locator("[data-image-id='w-dead'] .frame-img");
  await expect(dead).toHaveAttribute("src", /mreload=1/, { timeout: 20000 });
  // The healthy neighbour is never touched.
  await expect(
    page.locator("[data-image-id='w-ok'] .frame-img"),
  ).not.toHaveAttribute("src", /mreload/);
});

test("credentialed image validates through the browser reader", async ({
  page,
}) => {
  await dismissCurtain(page);
  const total = await imageCount(page);
  const panel = page.locator("[data-c2pa-panel]");
  const dialog = page.getByRole("dialog", { name: CONTROL_NAME });
  // Keyboard arrows ride the strip glide, which coalesces on narrow
  // viewports — the picker's thumbnails commit the frame directly.
  const goToFrame = async (itemIndex: number, dockedIndex: string) => {
    // G opens the picker — the chrome pill is inert at rest, so the
    // keyboard path is the deterministic way in.
    await page.keyboard.press("g");
    await expect(page.locator(".viewer-filmstrip")).toBeVisible();
    await page.locator(".viewer-filmstrip-item").nth(itemIndex).click();
    await expect.poll(docked).toBe(dockedIndex);
    await expect(page.locator(".viewer-filmstrip")).toHaveCount(0);
  };
  // Credentialed coverage is a property of the seeded album — iCloud
  // derivatives carry none, Dropbox/Drive/MEGA originals keep them — so
  // the spec walks forward to the first credentialed frame instead of
  // assuming a fixed index. A gallery with none is a skip, not a failure.
  for (let i = 0; i < Math.min(total, 8); i++) {
    await openInfoDialog(page);
    await expect(panel).toBeVisible();
    if (await panel.getByText(/no content credentials/i).count()) {
      await page.keyboard.press("Escape");
      if (i < total - 1) await advanceToNextImage(page);
      continue;
    }
    // Credentialed frames auto-verify when the panel opens; the explicit
    // button only survives if auto-verification hasn't started yet.
    const verify = panel.getByRole("button", {
      name: /check on this device/i,
    });
    if (await verify.count()) await verify.click();
    await expect(panel).toContainText(
      /content credentials verified on this device/i,
      { timeout: 30000 },
    );
    return;
  }
  test.skip(true, "seeded gallery carries no credentialed images");
});

test("public root is the Manorama marketing homepage", async ({
  page,
  request,
}) => {
  const root = await request.get(BASE + "/");
  expect(root.status()).toBe(200);
  // The homepage is the one page the world may find: no noindex header, no
  // noindex meta, and a canonical that says so. Every other route below
  // keeps the noindex posture.
  expect(root.headers()["x-robots-tag"] || "").not.toContain("noindex");
  await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });
  await expect(page.locator(".home main#content")).toBeVisible();
  // The h1 is two spans with no whitespace between them, so the joined
  // text carries no space after the first full stop.
  await expect(page.locator("h1")).toHaveText(
    "Your photographic life.One beautiful Library.",
  );
  await expect(page.locator("link[rel=canonical]")).toHaveAttribute(
    "href",
    "https://manorama.xyz/",
  );
  await expect(page.locator("head meta[name=robots]")).toHaveCount(0);
  // The wordmark ships as a dark/light pair; the light variant is
  // aria-hidden decoration swapped in by theme.
  await expect(page.locator(".home-wordmark img.home-logo-dark")).toHaveAttribute(
    "src",
    "/manorama-merged-logo.png",
  );
  await expect(page.locator(".home-wordmark img.home-logo-light")).toHaveAttribute(
    "src",
    "/manorama-merged-logo-light.png",
  );
  // The sign-in trigger is the door: it is in the first fold, and its
  // popover carries the provider links.
  await expect(page.locator(".home-signin-trigger").first()).toBeVisible();
  await page.locator(".home-signin-trigger").first().click();
  await expect(
    page.locator("#home-account-panel a").first(),
  ).toBeVisible();
  await expect(
    page.locator("#home-account-panel a").first(),
  ).toHaveAttribute("href", /^\/auth\/\w+/);
  // The marketing page is not the dashboard.
  await expect(page.locator(".lib-card")).toHaveCount(0);
});
test("owner admin lists galleries without a selector and remains noindex", async ({
  page,
  request,
}) => {
  const admin = await request.get(BASE + "/" + OWNER);
  expect(admin.status()).toBe(200);
  expect(admin.headers()["x-robots-tag"]).toContain("noindex");
  // domcontentloaded: the admin rail streams ~150 live provider thumbs,
  // so the load event legitimately outlasts a 30s goto. Every assertion
  // below polls a locator — none needs the load event itself.
  await page.goto(BASE + "/" + OWNER, { waitUntil: "domcontentloaded" });
  // The account chrome is the shared top bar — centred mark, Settings
  // gear; the page's own h1 is the galleries heading.
  await expect(page.locator("h1.admin-galleries-heading")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Add Gallery", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Settings", exact: true }),
  ).toBeVisible();
  await expect(page.locator(".lib-card").first()).toBeVisible();
  await expect(page.getByRole("combobox")).toHaveCount(0);
  await expect(page.getByText("manorama / gallery workbench")).toHaveCount(0);
  await expect(page.getByText("Bring a folder. Make a gallery.")).toHaveCount(
    0,
  );
  await expect(
    page.locator(".lib-card").first().locator(".lib-card-sub"),
  ).toContainText(/\d+ photographs?/);
  // The wordmark leads the content column at 2x, its left edge square on
  // the heading's — the "m" sits over the "L" of Library.
  const brandMark = page.locator(".admin-brand-mark");
  await expect(brandMark).toHaveAttribute("src", "/manorama-merged-logo.png");
  const brandGeometry = () => brandMark.evaluate((element) => {
    const box = element.getBoundingClientRect();
    return { x: box.x, width: box.width, height: box.height };
  });
  await expect.poll(async () => (await brandGeometry()).width).toBeGreaterThanOrEqual(180);
  const brandBox = await brandGeometry();
  const headingBox = (await page
    .locator("h1.admin-galleries-heading")
    .boundingBox())!;
  // The mark hangs 16px left of the rail column — a deliberate hang-indent
  // (a1c0e82d reduced it from -28px so narrow viewports stop clipping the
  // glyph). The PNG's own inset then lands the visible stem just left of
  // the heading's edge rather than squarely on it.
  // In the rail the mark scales with the column rather than a fixed 306.
  expect(Math.abs(brandBox.x + 16 - headingBox.x)).toBeLessThan(2);
  expect(brandBox.width).toBeGreaterThanOrEqual(180);
  await expect(page.locator(".admin-section-index")).toHaveCount(0);
  await expect(page.getByText("View gallery")).toHaveCount(0);
  await expect(page.locator(".lib-card .admin-eyebrow")).toHaveCount(0);
  // D2: no URL row on the card — the address lives in Share and Details.
  await expect(page.locator(".lib-card .admin-gallery-url")).toHaveCount(0);
  const firstCard = page.locator(".lib-card").first();
  // D3: the card's links open the public gallery in place — the Library
  // behaves as an app surface, not a website of tabs.
  await expect(firstCard.locator(".lib-card-title")).not.toHaveAttribute(
    "target",
    "_blank",
  );
  await expect(firstCard.locator(".admin-gallery-strip-frame")).toBeVisible();
  // The Photo Editor is one horizontal row (owner-approved 2026-10-10):
  // the frame hugs the thumb row — clamp(96px,16dvh,208px) items plus
  // the frame's hairline borders — rather than a fixed pixel height.
  const stripFrameBox = (await firstCard
    .locator(".admin-gallery-strip-frame")
    .boundingBox())!;
  const stripItemBox = (await firstCard
    .locator(".admin-gallery-strip-item")
    .first()
    .boundingBox())!;
  expect(
    Math.abs(stripFrameBox.height - stripItemBox.height),
  ).toBeLessThanOrEqual(3);
  // D1/D4: no inline edit affordances — one editing path via Details;
  // the card's only chrome is the ··· menu.
  await expect(
    firstCard.getByRole("button", { name: /edit gallery/i }),
  ).toHaveCount(0);
  await expect(
    firstCard.getByRole("button", { name: /actions$/i }),
  ).toBeVisible();
});
test("admin gallery order is a draft until Save", async ({
  page,
}) => {
  await page.goto(`${BASE}/${OWNER}`, { waitUntil: "domcontentloaded" });
  await expect(page.locator('[data-admin-ready="true"]')).toBeVisible({ timeout: 20000 });
  const card = page.locator(".lib-card").first();
  const items = card.locator(".admin-gallery-strip-item");
  expect(await items.count()).toBeGreaterThan(1);
  const firstId = await items.nth(0).getAttribute("data-image-id");
  const secondId = await items.nth(1).getAttribute("data-image-id");
  const writes: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "PATCH") writes.push(request.url());
  });
  await items.nth(1).focus().catch(() => {});
  await page.keyboard.press("ArrowLeft");
  expect(writes).toEqual([]);
  await expect(items.nth(0)).toHaveAttribute("data-image-id", firstId!);
  await card.getByRole("button", { name: /actions$/i }).click();
  await page.getByRole("button", { name: "Gallery Settings", exact: true }).click();
  const detailsSurface = page.locator(".m-sheet").last();
  await expect(detailsSurface).toBeVisible();
  await detailsSurface.locator(".m-actionrow").filter({ hasText: /^Reorder photographs/ }).click();
  // The settings row hands off to the gallery page's picker Edit mode —
  // the same pick-then-place draft, in the photograph matrix.
  const editCells = page.locator(".viewer-edit-cell");
  await expect(editCells.first()).toBeVisible({ timeout: 20000 });
  const save = page.getByRole("button", { name: "Save", exact: true });
  // The terminal slot reads Cancel while the draft is clean — Save only
  // takes it over once a pick lands.
  await expect(save).toHaveCount(0);
  await page.locator(`.viewer-edit-cell [data-image-id="${secondId}"]`).click();
  await page.locator(`.viewer-edit-cell [data-image-id="${firstId}"]`).click();
  expect(writes).toEqual([]);
  await expect(save).toBeEnabled();
  await save.click();
  // Save resolves the PATCH, then reloads the gallery at the on-stage
  // photo — navigating away before that reload would abort the write.
  // The filmstrip only detaches once the replace lands.
  await expect(page.locator('.viewer-filmstrip')).toHaveCount(0, { timeout: 20000 });
  await page.goto(`${BASE}/${OWNER}`, { waitUntil: "domcontentloaded" });
  await expect(page.locator('[data-admin-ready="true"]')).toBeVisible({ timeout: 20000 });
  await expect(card.locator(".admin-gallery-strip-item").nth(0)).toHaveAttribute("data-image-id", secondId!);
  await expect(card.locator(".admin-gallery-strip-item").nth(1)).toHaveAttribute("data-image-id", firstId!);
});

test("admin gallery images do not reorder from a pointer drag on the preview strip", async ({
  page,
}) => {
  await page.goto(`${BASE}/${OWNER}`, { waitUntil: "domcontentloaded" });
  const card = page.locator(".lib-card").first();
  const items = card.locator(".admin-gallery-strip-item");
  const firstId = await items.nth(0).getAttribute("data-image-id");
  const secondId = await items.nth(1).getAttribute("data-image-id");
  const writes: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "PATCH") writes.push(request.url());
  });
  const frame = card.locator(".admin-gallery-strip-frame");
  await frame.evaluate((element) => {
    element.scrollIntoView({ block: "center", inline: "nearest" });
    element.scrollLeft = 0;
  });
  await expect(items.nth(0).locator("img")).toHaveClass(/is-loaded/, { timeout: 30000 });
  const sourceBox = await items.nth(1).boundingBox();
  const targetBox = await items.nth(0).boundingBox();
  expect(sourceBox).not.toBeNull();
  expect(targetBox).not.toBeNull();
  await page.mouse.move(sourceBox!.x + sourceBox!.width / 2, sourceBox!.y + sourceBox!.height / 2);
  await page.mouse.down();
  await page.mouse.move(targetBox!.x + targetBox!.width / 2, targetBox!.y + targetBox!.height / 2, { steps: 8 });
  await page.mouse.up();
  expect(writes).toEqual([]);
  await expect(items.nth(0)).toHaveAttribute("data-image-id", firstId!);
  await expect(items.nth(1)).toHaveAttribute("data-image-id", secondId!);
});

test("admin gallery strip pans with wheel and touch-style pointer input", async ({
  page,
}) => {
  await page.goto(`${BASE}/${OWNER}`, { waitUntil: "domcontentloaded" });
  await expect(page.locator('[data-admin-ready="true"]')).toBeVisible({ timeout: 20000 });
  const frame = page.locator(".admin-gallery-strip-frame").first();
  await expect(frame).toBeVisible();
  await frame.locator(".admin-gallery-strip-item").evaluateAll((elements) =>
    elements.slice(0, 4).forEach((element) => {
      (element as HTMLElement).style.width = "500px";
    }),
  );
  const dimensions = await frame.evaluate((element) => ({
    scrollWidth: (element as HTMLElement).scrollWidth,
    clientWidth: (element as HTMLElement).clientWidth,
  }));
  expect(dimensions.scrollWidth).toBeGreaterThan(dimensions.clientWidth);
  await frame.evaluate((element) => {
    (element as HTMLElement).scrollLeft = 0;
  });
  await frame.dispatchEvent("wheel", { deltaY: 180, deltaX: 0, bubbles: true });
  await expect
    .poll(() =>
      frame.evaluate((element) => (element as HTMLElement).scrollLeft),
    )
    .toBeGreaterThan(0);
  const touchPan = await frame.evaluate((element) => {
    const frame = element as HTMLDivElement;
    frame.scrollLeft = 0;
    frame.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        pointerId: 12,
        pointerType: "touch",
        clientX: 320,
        isPrimary: true,
      }),
    );
    frame.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        pointerId: 13,
        pointerType: "touch",
        clientX: 320,
        isPrimary: false,
      }),
    );
    frame.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        pointerId: 13,
        pointerType: "touch",
        clientX: 100,
        isPrimary: false,
      }),
    );
    frame.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true,
        pointerId: 13,
        pointerType: "touch",
        clientX: 100,
        isPrimary: false,
      }),
    );
    frame.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true,
        pointerId: 12,
        pointerType: "touch",
        clientX: 100,
        isPrimary: true,
      }),
    );
    return frame.scrollLeft;
  });
  expect(touchPan).toBeGreaterThan(0);
});

test("a rail drag suppresses the photo link while a sub-threshold tap opens it", async ({
  page,
}) => {
  await page.goto(`${BASE}/${OWNER}`, { waitUntil: "domcontentloaded" });
  const anchor = page
    .locator(".admin-gallery-strip-frame")
    .first()
    .locator(".admin-gallery-strip-item a")
    .first();
  await expect(anchor.locator("img")).toHaveClass(/is-loaded/, { timeout: 30000 });
  const box = await anchor.boundingBox();
  expect(box).not.toBeNull();
  const cx = box!.x + box!.width / 2;
  const cy = box!.y + box!.height / 2;
  // A drag past the threshold is a pan gesture, not an activation: the
  // anchor's click is suppressed so the gallery does not open mid-drag.
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx + 40, cy, { steps: 6 });
  await page.mouse.up();
  await expect(page).toHaveURL(new RegExp(`/${OWNER}$`));
  // Staying under the threshold leaves ordinary anchor activation intact —
  // Library links are same-page by design.
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx + 3, cy, { steps: 1 });
  await page.mouse.up();
  await page.waitForURL(new RegExp(`/${OWNER}/[^/]+$`), { timeout: 15000 });
});

test("admin gallery title and caption edit through Gallery Settings and persist", async ({
  page,
}) => {
  await page.goto(`${BASE}/${OWNER}`, { waitUntil: "domcontentloaded" });
  await expect(page.locator('[data-admin-ready="true"]')).toBeVisible({ timeout: 20000 });
  const card = page.locator(".lib-card").first();
  // D1: cards carry no inline editing — the one path is the settings sheet.
  await card.getByRole("button", { name: /actions$/i }).click();
  await page.getByRole("button", { name: "Gallery Settings", exact: true }).click();
  const details = page.locator(".m-sheet").last();
  await expect(details).toBeVisible();
  // Name and Caption live on the rest layer, one drill behind the quick
  // actions the sheet opens on.
  await details.getByRole("button", { name: "More Settings", exact: true }).click();
  await details.locator(".m-actionrow").filter({ hasText: /^Name/ }).click();
  const titleInput = page.getByRole("textbox", { name: "Name" });
  await titleInput.fill("Italy, seen slowly");
  await titleInput.press("Enter");
  // The panel announces saves through the global polite live region.
  await expect(page.locator(".m-sr-only[aria-live]")).toContainText("Saved", { timeout: 20000 });
  await expect(card.locator(".lib-card-title")).toHaveText("Italy, seen slowly");
  await details.locator(".m-actionrow").filter({ hasText: /^Caption/ }).click();
  const captionInput = page.getByRole("textbox", { name: "Caption" });
  await captionInput.fill(
    "A quiet sequence of streets, stone, and weather along an Italian journey.",
  );
  await captionInput.press("Control+Enter");
  await expect(page.locator(".m-sr-only[aria-live]")).toContainText("Saved", { timeout: 20000 });
  await expect(card.locator(".lib-card-caption")).toContainText(
    "A quiet sequence",
  );
});

test("admin gallery address edits through Gallery Settings and persists the public address", async ({
  page,
}) => {
  await page.goto(`${BASE}/${OWNER}`, { waitUntil: "domcontentloaded" });
  await expect(page.locator('[data-admin-ready="true"]')).toBeVisible({ timeout: 20000 });
  const card = page.locator(".lib-card").first();
  await card.getByRole("button", { name: /actions$/i }).click();
  await page.getByRole("button", { name: "Gallery Settings", exact: true }).click();
  const details = page.locator(".m-sheet").last();
  await expect(details).toBeVisible();
  await details.getByRole("button", { name: "More Settings", exact: true }).click();
  await details.locator(".m-actionrow").filter({ hasText: /^Address/ }).click();
  const slugInput = page.getByRole("textbox", { name: "Address" });
  const nextSlug = `italy-reframed-${Date.now()}`;
  await slugInput.fill(nextSlug);
  await slugInput.press("Enter");
  // A rename is a move — the panel lands on the gallery's new address.
  await page.waitForURL(new RegExp(`/${OWNER}/${nextSlug}`), { timeout: 20000 });
  await page.goto(`${BASE}/${OWNER}`, { waitUntil: "domcontentloaded" });
  await expect(page.locator('[data-admin-ready="true"]')).toBeVisible({ timeout: 20000 });
  await expect(
    page.locator(`.lib-card[data-gallery-card="${nextSlug}"]`),
  ).toBeVisible();
  await expect(
    page.locator(`.lib-card[data-gallery-card="${nextSlug}"] .lib-card-title`),
  ).toHaveAttribute("href", `/${OWNER}/${nextSlug}`);
});

test.describe("admin responsive layout", () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true });

  test("fits the phone viewport without horizontal overflow", async ({
    page,
  }) => {
    await page.goto(`${BASE}/${OWNER}`, { waitUntil: "domcontentloaded" });
    await expect(page.locator("h1.admin-galleries-heading")).toBeVisible();
    await expect(page.locator('[data-admin-ready="true"]')).toBeVisible({ timeout: 20000 });
    const geometry = await page.evaluate(() => ({
      scrollable: document.documentElement.scrollHeight > window.innerHeight,
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
    }));
    expect(geometry.scrollable).toBe(true);
    expect(geometry.overflowX).toBeLessThanOrEqual(1);
    await expect(page.getByRole("combobox")).toHaveCount(0);
    await expect(page.locator(".admin-section-index")).toHaveCount(0);
    await expect(page.locator(".lib-card").first()).toBeVisible();
    const stripFrame = page.locator(".admin-gallery-strip-frame").first();
    const stripItem = page.locator(".admin-gallery-strip-item").first();
    await expect(stripFrame).toBeVisible();
    await expect(stripItem).toBeVisible();
    const stripFrameBox = (await stripFrame.boundingBox())!;
    const stripItemBox = (await stripItem.boundingBox())!;
    expect(
      Math.abs(stripFrameBox.height - stripItemBox.height),
    ).toBeLessThanOrEqual(3);
  });
});

test("privacy: gallery remains noindex and unknown paths remain absent", async ({
  request,
}) => {
  const res = await request.get(GALLERY);
  expect(res.headers()["x-robots-tag"]).toContain("noindex");
  const missing = await request.get(`${BASE}/not-a-gallery`);
  expect([403, 404]).toContain(missing.status());
});

test.describe("privacy policy page", () => {
  test("renders three persona cards and the shared sections semantically", async ({
    page,
  }) => {
    await page.goto(`${BASE}/privacy`, { waitUntil: "domcontentloaded" });
    await expect(
      page.getByRole("heading", { level: 1, name: /privacy policy/i }),
    ).toBeVisible();
    await expect(page.getByText(/last updated: 25 december 2026/i)).toBeVisible();
    await expect(
      page.locator(".policy-personas > section.policy-card"),
    ).toHaveCount(3);
    for (const name of ["Just looking", "Making galleries", "Pro"]) {
      await expect(page.getByRole("region", { name })).toBeVisible();
    }
    for (const name of [
      /who this is for/i,
      /where photographs go/i,
      /on your device/i,
      /ads and purchases/i,
      /cookies, retention, and your choices/i,
      /services and what comes next/i,
      /contact and changes/i,
    ]) {
      await expect(
        page.getByRole("heading", { level: 2, name }),
      ).toBeVisible();
    }
    const doc = page.locator(".policy-document");
    await expect(doc).toContainText(/encrypted, app-private storage on your device/i);
    await expect(doc).toContainText(/secure device storage/i);
    await expect(doc).toContainText(/the website shows no ads/i);
    await expect(doc).toContainText(/older app versions/i);
    await expect(doc).not.toContainText(/non-personalized third-party website ads/i);
    await expect(doc).toContainText(/revenuecat/i);
  });

  test("the persona entries read as continuous prose, not nested cards", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${BASE}/privacy`, { waitUntil: "domcontentloaded" });
    const columns = await page
      .locator(".policy-personas")
      .evaluate(
        (el) => getComputedStyle(el).gridTemplateColumns.split(" ").length,
      );
    expect(columns).toBe(1);
    // No card chrome interrupts the column — the entries are plain
    // subsections in the shared reading style.
    const chrome = await page
      .locator(".policy-card")
      .first()
      .evaluate((el) => {
        const s = getComputedStyle(el);
        return { border: s.borderTopWidth, background: s.backgroundColor };
      });
    expect(chrome.border).toBe("0px");
    expect(chrome.background).toBe("rgba(0, 0, 0, 0)");
  });

  test("phone stacks the cards in one column without horizontal overflow", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(`${BASE}/privacy`, { waitUntil: "domcontentloaded" });
    const columns = await page
      .locator(".policy-personas")
      .evaluate(
        (el) => getComputedStyle(el).gridTemplateColumns.split(" ").length,
      );
    expect(columns).toBe(1);
    const horizontalOverflow = () =>
      page.evaluate(
        () =>
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth,
      );
    expect(await horizontalOverflow()).toBeLessThanOrEqual(0);
    await page.setViewportSize({ width: 320, height: 812 });
    expect(await horizontalOverflow()).toBeLessThanOrEqual(0);
    await page.setViewportSize({ width: 720, height: 900 });
    expect(await horizontalOverflow()).toBeLessThanOrEqual(0);
  });

  test("print emulation yields a legible black-on-white single column", async ({
    page,
  }) => {
    await page.goto(`${BASE}/privacy`, { waitUntil: "domcontentloaded" });
    await page.emulateMedia({ media: "print" });
    const body = await page
      .locator("body")
      .evaluate((el) => {
        const s = getComputedStyle(el);
        return { background: s.backgroundColor, color: s.color };
      });
    expect(body.background).toBe("rgb(255, 255, 255)");
    expect(body.color).toBe("rgb(0, 0, 0)");
    const paragraphColor = await page
      .locator(".policy-section p")
      .first()
      .evaluate((el) => getComputedStyle(el).color);
    expect(paragraphColor).toBe("rgb(0, 0, 0)");
    const columns = await page
      .locator(".policy-personas")
      .evaluate(
        (el) => getComputedStyle(el).gridTemplateColumns.split(" ").length,
      );
    expect(columns).toBe(1);
  });

  test("axe finds no violations on the policy page", async ({ page }) => {
    await page.goto(`${BASE}/privacy`, { waitUntil: "domcontentloaded" });
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  });
});

test("Manorama-fication adds a gallery directly without an intermediate preview", async ({
  page,
}) => {
  await page.route("**/api/galleries", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    await route.fulfill({
      status: 201,
      contentType: "application/json",
      body: JSON.stringify({
        gallery: {
          slug: "auto-gallery",
          title: "Auto Gallery",
          caption: "",
          date: "",
          imageCount: 0,
          sourceUrl: "https://www.dropbox.com/scl/fo/example",
          createdAt: new Date().toISOString(),
          images: [],
        },
      }),
    });
  });
  await page.goto(`${BASE}/${OWNER}`, { waitUntil: "domcontentloaded" });
  await page.locator(".admin-library-heading").getByRole("button", { name: "Add Gallery" }).click();
  const addDialog = page.getByRole("dialog", { name: "Add a gallery", exact: true });
  await addDialog
    .getByLabel(/shared folder or album link/i)
    .fill("https://www.dropbox.com/scl/fo/example");
  await addDialog.getByRole("button", { name: "Create gallery", exact: true }).click();
  await expect(page.locator(".admin-toast")).toHaveText(
    "Done! Auto Gallery is at the top.",
  );
  await expect(
    page.locator(".lib-card-title", { hasText: "Auto Gallery" }),
  ).toBeVisible();
  await expect(page.locator(".dropbox-scan")).toHaveCount(0);
  await expect(page.getByRole("dialog", { name: "Add a gallery" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Add Gallery", exact: true })).toHaveCount(1);
});


// ── Quick-add, magnifier, and video slides ───────────────────────────
// These exercise the four features added alongside the media union. They
// are written against the same BASE/OWNER/SLUG fixtures as the suite
// above; the video cases need a gallery containing at least one video
// (set GALLERY_VIDEO_SLUG to point at one, else they skip).

const VIDEO_SLUG = process.env.GALLERY_VIDEO_SLUG;

test.describe("quick-add interstitial", () => {
  test("a logged-out visitor sees the branded sign-in detour", async ({ browser }) => {
    // A fresh context: no Access header, no session. iCloud carries its
    // album token in the fragment — a public token the share cannot resolve
    // without, so the round trip must preserve it whole.
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(`${BASE}/https://www.icloud.com/sharedalbum/#B16testtoken`, { waitUntil: "domcontentloaded" });
    await expect(page.locator("[data-quickadd]")).toHaveAttribute("data-mode", "signin");
    await expect(page.locator("[data-quickadd]")).toHaveAttribute("data-provider", "icloud");
    const signin = page.locator('[data-quickadd-signin][href*="/auth/dropbox"]');
    await expect(signin).toBeVisible();
    const href = await signin.getAttribute("href");
    expect(href).toContain("/auth/dropbox?next=");
    expect(decodeURIComponent(href ?? "")).toContain("#B16testtoken");
    await context.close();
  });

  test("the sign-in detour never rides an encrypted key through OAuth", async ({ browser }) => {
    // A MEGA fragment is the decryption key, not a public token: it must
    // not reach the server inside ?next=. The client keeps the round-trip
    // copy in session storage instead — the custody the vault design owns.
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(`${BASE}/https://mega.nz/folder/AbCdEf12#a2V5`, { waitUntil: "domcontentloaded" });
    await expect(page.locator("[data-quickadd]")).toHaveAttribute("data-mode", "signin");
    await expect(page.locator("[data-quickadd]")).toHaveAttribute("data-provider", "mega");
    const signin = page.locator('[data-quickadd-signin][href*="/auth/dropbox"]');
    await expect(signin).toBeVisible();
    const href = await signin.getAttribute("href");
    expect(href).toContain("/auth/dropbox?next=");
    expect(decodeURIComponent(href ?? "")).not.toContain("a2V5");
    await expect
      .poll(() => page.evaluate(() => window.sessionStorage.getItem("manorama:pending-source")))
      .toBe("https://mega.nz/folder/AbCdEf12#a2V5");
    await context.close();
  });

  test("the interstitial is never indexed", async ({ request }) => {
    const response = await request.get(`${BASE}/https://mega.nz/folder/AbCdEf12`);
    expect(response.status()).toBe(200);
    expect(response.headers()["x-robots-tag"]).toContain("noindex");
  });

  test("normal routes are not swallowed by the catch-all", async ({ page }) => {
    await page.goto(GALLERY, { waitUntil: "domcontentloaded" });
    await expect(page.locator("[data-quickadd]")).toHaveCount(0);
    await expect(page.locator("[data-curtain]")).toBeVisible();
  });

  test("a signed-in visitor gets zero-click creation", async ({ page }) => {
    let posted = false;
    await page.route("**/api/galleries", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      posted = true;
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({ galleryUrl: `/${OWNER}/${SLUG}`, gallery: { slug: SLUG } }),
      });
    });
    // A server-scanned provider: encrypted sources scan on the client
    // before the POST, which a fixture link cannot survive — the zero-click
    // contract under test (session in, POST out, gallery opens) is
    // provider-agnostic, so the detour keeps a Dropbox-shaped share.
    await page.goto(`${BASE}/https://www.dropbox.com/scl/fo/ZeroClickAlbum/aa?rlkey=zeroclick&dl=0`, { waitUntil: "domcontentloaded" });
    // The gallery page keeps loading media after the client-side
    // redirect, so networkidle never settles — assert the navigation and
    // the POST directly instead.
    await expect(page).toHaveURL(GALLERY, { timeout: 15000 });
    expect(posted).toBe(true);
  });
});

test.describe("M magnifier (desktop only)", () => {
  test("M summons a lens that follows the pointer, and Esc dismisses it", async ({ browser }) => {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      hasTouch: false,
      extraHTTPHeaders: { Cookie: await sessionCookie() },
    });
    const page = await context.newPage();
    await dismissCurtain(page);

    await expect(page.locator(".magnifier-lens")).toHaveCount(1);
    await expect(page.locator(".magnifier-lens")).toBeHidden();

    await page.mouse.move(700, 450);
    await page.keyboard.press("m");
    const lens = page.locator(".magnifier-lens");
    await expect(lens).toBeVisible();
    // It replaces the cursor over the stage.
    await expect(page.locator(".viewer-stage")).toHaveClass(/is-magnified/);
    const first = await lens.boundingBox();

    await page.mouse.move(1000, 600);
    await page.waitForTimeout(120);
    const second = await lens.boundingBox();
    expect(second?.x).not.toBe(first?.x);

    await page.keyboard.press("Escape");
    await expect(lens).toBeHidden();

    // And M toggles it off as well as on.
    await page.keyboard.press("m");
    await expect(lens).toBeVisible();
    await page.keyboard.press("m");
    await expect(lens).toBeHidden();
    await context.close();
  });

  test("the lens magnifies the point under the cursor, not an offset of it", async ({
    browser,
  }) => {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      hasTouch: false,
      extraHTTPHeaders: { Cookie: await sessionCookie() },
    });
    const page = await context.newPage();
    await dismissCurtain(page);

    // A marker injected into the stage is cloned into the lens world —
    // its transformed position must sit at the lens centre.
    const pt = { x: 400, y: 300 };
    await page.evaluate(({ x, y }) => {
      const marker = document.createElement("div");
      marker.className = "probe-dot";
      marker.style.cssText = `position:absolute;left:${x - 4}px;top:${y - 4}px;width:8px;height:8px;background:#f0f;z-index:99;`;
      document.querySelector("[data-stage]")!.appendChild(marker);
    }, pt);
    await page.mouse.move(pt.x, pt.y);
    await page.keyboard.press("m");
    await expect(page.locator(".magnifier-lens")).toBeVisible();
    await page.waitForTimeout(300);

    const probe = await page.evaluate(() => {
      const lens = document.querySelector(".magnifier-lens")!.getBoundingClientRect();
      const dot = document
        .querySelector(".magnifier-world .probe-dot")!
        .getBoundingClientRect();
      return {
        lens: { x: lens.left + lens.width / 2, y: lens.top + lens.height / 2 },
        dot: { x: dot.left + dot.width / 2, y: dot.top + dot.height / 2 },
      };
    });
    expect(Math.abs(probe.dot.x - probe.lens.x)).toBeLessThanOrEqual(3);
    expect(Math.abs(probe.dot.y - probe.lens.y)).toBeLessThanOrEqual(3);
    await context.close();
  });

  test("the lens stays centred on the cursor in a scrolled vertical feed", async ({
    browser,
  }) => {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      hasTouch: false,
      extraHTTPHeaders: { Cookie: await sessionCookie() },
    });
    const page = await context.newPage();
    await dismissCurtain(page);
    await showChrome(page);
      await page.getByRole("button", { name: "Gallery Settings", exact: true }).click();
    await page.getByRole("radio", { name: "Scroll" }).click();
    await expect(page.locator("[data-stage]")).toHaveClass(/mode-vertical/);
    await page.keyboard.press("Escape");

    // Deep-scroll the feed and wait for the track to settle — frame
    // heights heal as images decode, which grows scrollHeight and can
    // clamp an early scrollTop. The marker is then placed relative to
    // the *settled* scroll offset, straight under the cursor's viewport
    // point — that is where scroll-compensation matters.
    await page.evaluate(() => {
      document.querySelector("[data-stage]")!.scrollTop = 1500;
    });
    await page.waitForTimeout(1500);
    const pt = { x: 720, y: 450 };
    await page.evaluate(({ x, y }) => {
      const stage = document.querySelector("[data-stage]")!;
      const marker = document.createElement("div");
      marker.className = "probe-dot";
      marker.style.cssText = `position:absolute;left:${x - 4}px;top:${stage.scrollTop + y - 4}px;width:8px;height:8px;background:#f0f;z-index:99;`;
      stage.appendChild(marker);
    }, pt);
    await page.mouse.move(pt.x, pt.y);
    await page.keyboard.press("m");
    await expect(page.locator(".magnifier-lens")).toBeVisible();
    await page.waitForTimeout(300);

    const probe = await page.evaluate(() => {
      const lens = document.querySelector(".magnifier-lens")!.getBoundingClientRect();
      const dot = document
        .querySelector(".magnifier-world .probe-dot")!
        .getBoundingClientRect();
      return {
        lens: { x: lens.left + lens.width / 2, y: lens.top + lens.height / 2 },
        dot: { x: dot.left + dot.width / 2, y: dot.top + dot.height / 2 },
      };
    });
    expect(Math.abs(probe.dot.x - probe.lens.x)).toBeLessThanOrEqual(3);
    expect(Math.abs(probe.dot.y - probe.lens.y)).toBeLessThanOrEqual(3);
    await context.close();
  });

  test("the lens is decorative — mirrored content is aria-hidden", async ({ page }) => {
    await dismissCurtain(page);
    await page.mouse.move(700, 450);
    await page.keyboard.press("m");
    await expect(page.locator(".magnifier-lens")).toHaveAttribute("aria-hidden", "true");
  });

  test("opening a modal dismisses the lens", async ({ page }) => {
    await dismissCurtain(page);
    await page.mouse.move(700, 450);
    await page.keyboard.press("m");
    await expect(page.locator(".magnifier-lens")).toBeVisible();
    await showChrome(page);
    await page.getByRole("button", { name: "Gallery Settings", exact: true }).click();
    await expect(page.locator(".magnifier-lens")).toBeHidden();
  });

  test("absent on a coarse-pointer device", async ({ browser }) => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      extraHTTPHeaders: { Cookie: await sessionCookie() },
    });
    const page = await context.newPage();
    await dismissCurtain(page);
    await page.keyboard.press("m");
    await expect(page.locator(".magnifier-lens")).toHaveCount(0);
    await context.close();
  });

  test("the shortcuts row opens the shortcuts sheet where the key works", async ({ page }) => {
    await dismissCurtain(page);
    await showChrome(page);
    await page.getByRole("button", { name: "Gallery Settings", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "Settings" });
    await settings.getByRole("button", { name: "Keyboard shortcuts", exact: true }).click();
    const sheet = page.getByRole("dialog", { name: "Keyboard shortcuts" });
    await expect(sheet.locator(".m-shortcut-list", { hasText: "magnify" })).toBeVisible();
  });
});

test.describe("video slides", () => {
  test.skip(!VIDEO_SLUG, "set GALLERY_VIDEO_SLUG to a gallery containing a video");

  const videoGallery = () => `${BASE}/${OWNER}/${VIDEO_SLUG}`;

  test("no media element mounts before the curtain dissolves, or under a modal", async ({ page }) => {
    // The gating that SSR and source-text tests cannot prove: a video-first
    // gallery stays fully inert behind the curtain, and opening a panel
    // releases the media element rather than leaving it playing underneath.
    await page.goto(videoGallery(), { waitUntil: "domcontentloaded" });
    const videos = page.locator("video.frame-video");
    await expect(page.locator("[data-curtain]")).toBeVisible();
    await expect(videos).toHaveCount(0);

    await dismissCurtain(page, videoGallery());
    await expect(videos).toHaveCount(1);

    await showChrome(page);
    await page.getByRole("button", { name: "Gallery Settings", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
    await expect(videos).toHaveCount(0);
  });

  test("the active slide autoplays muted and looping", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await dismissCurtain(page, videoGallery());
    const video = page.locator("video.frame-video").first();
    await expect(video).toHaveCount(1);
    await expect(video).toHaveJSProperty("muted", true);
    await expect(video).toHaveJSProperty("loop", true);
    await page.waitForTimeout(600);
    await expect(video).toHaveJSProperty("paused", false);
  });

  test("only the active slide mounts a media element", async ({ page }) => {
    await dismissCurtain(page, videoGallery());
    // Adjacent frames are posters only — never a second <video>.
    expect(await page.locator("video.frame-video").count()).toBeLessThan(2);
  });

  test("leaving the slide pauses and rewinds it", async ({ page }) => {
    await dismissCurtain(page, videoGallery());
    await page.waitForTimeout(800);
    await advanceToNextImage(page);
    const remaining = await page.locator("video.frame-video").count();
    if (remaining > 0) {
      const video = page.locator("video.frame-video").first();
      await expect(video).toHaveJSProperty("currentTime", 0);
    }
  });

  test("the megaphone unmutes and the control is a real button", async ({ page }) => {
    await dismissCurtain(page, videoGallery());
    // Play/Mute are temporary controls — they appear with the chrome
    // reveal rather than resting on the photograph.
    await showChrome(page);
    const unmute = page.getByRole("button", { name: /unmute video/i }).first();
    await expect(unmute).toBeVisible();
    await expect(unmute).toHaveAttribute("aria-pressed", "false");
    await unmute.click();
    await expect(page.locator("video.frame-video").first()).toHaveJSProperty("muted", false);
    await expect(page.getByRole("button", { name: /mute video/i }).first()).toHaveAttribute("aria-pressed", "true");
  });

  test("playback controls are keyboard operable", async ({ page }) => {
    await dismissCurtain(page, videoGallery());
    await showChrome(page);
    const toggle = page.getByRole("button", { name: /pause video|play video/i }).first();
    await toggle.focus();
    await page.keyboard.press("Enter");
    await page.waitForTimeout(300);
    await expect(toggle).toBeFocused();
  });

  test("arrow keys stay pure sequence navigation over a video", async ({ page }) => {
    await dismissCurtain(page, videoGallery());
    const before = await page.locator("[aria-current='true']").getAttribute("data-index");
    await advanceToNextImage(page);
    const after = await page.locator("[aria-current='true']").getAttribute("data-index");
    expect(after).not.toBe(before);
  });

  test("reduced motion shows a poster and an explicit Play control", async ({ browser }) => {
    const context = await browser.newContext({
      reducedMotion: "reduce",
      extraHTTPHeaders: { Cookie: await sessionCookie() },
    });
    const page = await context.newPage();
    await dismissCurtain(page, videoGallery());
    await page.waitForTimeout(700);
    const video = page.locator("video.frame-video").first();
    if (await video.count()) await expect(video).toHaveJSProperty("paused", true);
    // The Play control is temporary — it surfaces with the chrome reveal.
    await showChrome(page);
    await expect(page.getByRole("button", { name: /play video/i }).first()).toBeVisible();
    await context.close();
  });

  test("the duration chip is present and announced only visually", async ({ page }) => {
    await dismissCurtain(page, videoGallery());
    const chip = page.locator(".video-chip").first();
    await expect(chip).toBeVisible();
    await expect(chip).toHaveAttribute("aria-hidden", "true");
    await expect(chip).toContainText("VIDEO");
  });
});

test.describe("per-gallery social cards", () => {
  test("the gallery page advertises its own OG image", async ({ page }) => {
    await page.goto(GALLERY, { waitUntil: "domcontentloaded" });
    const ogImage = await page.locator('meta[property="og:image"]').getAttribute("content");
    expect(ogImage).toContain(`/api/og/${OWNER}/${SLUG}`);
    expect(await page.locator('meta[property="og:image:type"]').getAttribute("content")).toBe("image/jpeg");
  });

  test("the OG endpoint returns an image, never an error page", async ({ request }) => {
    const response = await request.get(`${BASE}/api/og/${OWNER}/${SLUG}`);
    expect([200, 302]).toContain(response.status());
    if (response.status() === 200) {
      expect(response.headers()["content-type"]).toContain("image/");
      expect(response.headers()["cache-control"]).toContain("max-age=86400");
    }
  });

  test("an unknown gallery still yields the fallback card", async ({ request }) => {
    const response = await request.get(`${BASE}/api/og/${OWNER}/definitely-not-a-gallery`, { maxRedirects: 0 });
    expect([302, 200]).toContain(response.status());
  });
});

// ---------------------------------------------------------------------------
// Account gallery limits + density-aware staging.
//
// These specs run against the second seeded owner (`dbid:AAATESTretention`,
// slug `retention-qa`, free tier, zero galleries after every reset) so their
// gallery counts never depend on which MANORAMA_DEV_SOURCE_* vars are set.
// Galleries are created through the `/.dev-seed/spawn` seam, which goes
// through the same insertGallery policy as the real API. Tier
// changes use the real reconciliation seam; galleries never expire.
// ---------------------------------------------------------------------------

const RETENTION_ACCOUNT = "dbid:AAATESTretention";
const RETENTION_OWNER = "retention-qa";
const DAY_MS = 24 * 60 * 60 * 1000;

// Minimal hand-rolled PNG: solid-colour 8-bit RGBA at exact dimensions, so
// staged-sizing specs decode real pixels with a known natural size — no
// provider fetch, no shared fixture file.
const pngCrcTable = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

const pngCrc32 = (buffer: Buffer) => {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = pngCrcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
};

const pngChunk = (type: string, data: Buffer) => {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typed = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(pngCrc32(typed));
  return Buffer.concat([length, typed, crc]);
};

const testPng = (width: number, height: number) => {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const stride = 1 + width * 4;
  const raw = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y += 1) {
    const row = y * stride;
    for (let x = 0; x < width; x += 1) {
      const px = row + 1 + x * 4;
      raw[px] = 88;
      raw[px + 1] = 64;
      raw[px + 2] = 128;
      raw[px + 3] = 255;
    }
  }
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${png.toString("base64")}`;
};

const fixtureImage = (id: string, width: number, height: number) => ({
  id,
  filename: `${id}.png`,
  src: testPng(width, height),
  width,
  height,
  alt: `${id} test image`,
  c2pa: false,
  placeholder: testPng(8, Math.max(1, Math.round((8 * height) / width))),
});

const retentionApi = async (playwright: PlaywrightApi): Promise<APIRequestContext> =>
  playwright.request.newContext({
    extraHTTPHeaders: { Cookie: await sessionCookie(RETENTION_ACCOUNT) },
  });

type Spawned = { ok: boolean; slug?: string; readOnly?: boolean; reason?: string };

const spawnGalleries = async (
  request: APIRequestContext,
  galleries: { slug: string; createdAt?: string; images?: unknown[] }[],
): Promise<Spawned[]> => {
  const response = await request.post(`${BASE}/.dev-seed/spawn`, {
    data: { accountId: RETENTION_ACCOUNT, galleries },
  });
  expect(response.status(), "dev-seed spawn").toBe(200);
  return ((await response.json()) as { results: Spawned[] }).results;
};

const setRetentionTier = async (request: APIRequestContext, tier: "free" | "pro") => {
  const response = await request.post(`${BASE}/.dev-seed/tier`, {
    data: { accountId: RETENTION_ACCOUNT, tier },
  });
  expect(response.status()).toBe(200);
};

const slugs = (...names: string[]) => names.map((slug) => ({ slug }));

test.describe("Unlimited gallery policy", () => {
  const downgraded = async (request: APIRequestContext, prefix: string) => {
    await setRetentionTier(request, "pro");
    await spawnGalleries(request, Array.from({ length: 10 }, (_, i) => ({
      slug: `${prefix}-${i}`,
      createdAt: new Date(Date.now() - (10 - i) * DAY_MS).toISOString(),
      images: [fixtureImage(`${prefix}-photo`, 160, 120)],
    })));
    await setRetentionTier(request, "free");
    return `${prefix}-9`;
  };

  test("Free accepts a tenth gallery", async ({ playwright }) => {
    const request = await retentionApi(playwright);
    const results = await spawnGalleries(request, slugs(...Array.from({ length: 9 }, (_, i) => `free-${i}`)));
    expect(results.every((r) => r.ok)).toBe(true);
    const over = await spawnGalleries(request, slugs("free-9"));
    expect(over[0]).toMatchObject({ ok: true, readOnly: false });
    const listed = (await (await request.get(`${BASE}/api/galleries`)).json()).galleries;
    expect(listed).toHaveLength(10);
    expect(listed.every((g: { readOnly?: boolean }) => !g.readOnly)).toBe(true);
    await request.dispose();
  });

  test("downgrade preserves public viewing, pinning, editing and deletion", async ({ playwright }) => {
    const request = await retentionApi(playwright);
    const slug = await downgraded(request, "locked");
    const patch = await request.patch(`${BASE}/api/galleries/${slug}`, { data: { title: "renamed" } });
    expect(patch.status()).toBe(200);
    expect((await request.patch(`${BASE}/api/galleries/${slug}/hide`, { data: { hidden: true } })).status()).toBe(200);
    expect((await request.patch(`${BASE}/api/galleries/${slug}/pin`, { data: { pinned: true } })).status()).toBe(200);
    expect((await request.get(`${BASE}/${RETENTION_OWNER}/${slug}`)).status()).toBe(200);
    expect((await request.delete(`${BASE}/api/galleries/${slug}`)).status()).toBe(200);
    await request.dispose();
  });

  test("upgrade restores control of every gallery, safely on retries", async ({ playwright }) => {
    const request = await retentionApi(playwright);
    const slug = await downgraded(request, "revive");
    await setRetentionTier(request, "pro");
    const listed = (await (await request.get(`${BASE}/api/galleries`)).json()).galleries;
    expect(listed).toHaveLength(10);
    expect(listed.every((g: { readOnly?: boolean }) => !g.readOnly)).toBe(true);
    expect((await request.patch(`${BASE}/api/galleries/${slug}`, { data: { title: "unlocked" } })).status()).toBe(200);
    await setRetentionTier(request, "pro");
    expect((await request.patch(`${BASE}/api/galleries/${slug}`, { data: { caption: "still editable" } })).status()).toBe(200);
    await request.dispose();
  });

  test("old galleries never expire and downgrade preserves their public URLs", async ({ playwright }) => {
    const request = await retentionApi(playwright);
    await spawnGalleries(request, [{ slug: "year-old", createdAt: new Date(Date.now() - 366 * DAY_MS).toISOString() }]);
    await setRetentionTier(request, "pro");
    await setRetentionTier(request, "free");
    expect((await request.get(`${BASE}/${RETENTION_OWNER}/year-old`)).status()).toBe(200);
    const listed = (await (await request.get(`${BASE}/api/galleries`)).json()).galleries;
    expect(listed).toHaveLength(1);
    expect(listed[0].slug).toBe("year-old");
    expect(listed[0].readOnly).toBeFalsy();
    await request.dispose();
  });

  test("Visionary accepts a hundredth gallery", async ({ playwright }) => {
    const request = await retentionApi(playwright);
    await setRetentionTier(request, "pro");
    const batch = await spawnGalleries(request, slugs(...Array.from({ length: 99 }, (_, i) => `cap-${i}`)));
    expect(batch.every((r) => r.ok)).toBe(true);
    const over = await spawnGalleries(request, slugs("cap-99"));
    expect(over[0]).toMatchObject({ ok: true, readOnly: false });
    await request.dispose();
  });

  test("downgrade keeps photographs in full colour and editing owner-only", async ({ playwright, browser }) => {
    const request = await retentionApi(playwright);
    const slug = await downgraded(request, "view");
    await request.dispose();
    for (const isOwner of [false, true]) {
      const context = await browser.newContext(isOwner ? { extraHTTPHeaders: { Cookie: await sessionCookie(RETENTION_ACCOUNT) } } : {});
      const page = await context.newPage();
      await dismissCurtain(page, `${BASE}/${RETENTION_OWNER}/${slug}`);
      await expect(page.locator('.viewer-edit-cell')).toHaveCount(0);
      const image = page.locator('[data-stage] img').first();
      await expect(image).toBeVisible();
      await expect(image).toHaveCSS('filter', 'none');
      await showChrome(page);
      await page.locator('[data-chrome-position]').click();
      await expect(page.locator('.viewer-filmstrip')).toBeVisible();
      await expect(page.getByRole('button', { name: 'Switch to Reorder Photos' })).toHaveCount(isOwner ? 1 : 0);
      await expect(page.locator('.viewer-picker-lock')).toHaveCount(0);
      await context.close();
    }
  });

  test("downgraded dashboard keeps older and newer gallery actions enabled", async ({ playwright, browser }) => {
    const request = await retentionApi(playwright);
    await downgraded(request, "ui");
    await request.dispose();
    const context = await browser.newContext({
      extraHTTPHeaders: { Cookie: await sessionCookie(RETENTION_ACCOUNT) },
    });
    const page = await context.newPage();
    await page.goto(`${BASE}/${RETENTION_OWNER}`, { waitUntil: "domcontentloaded" });
    await expect(page.locator('.admin-library-sub')).toContainText('hosting 10 galleries');
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await expect(page.locator(".web-settings").getByText(/Unlimited Cloud and Local galleries/)).toBeVisible();
    await page.locator(".web-settings").getByRole("button", { name: "Back to the library", exact: true }).click();
    const card = page.locator('[data-gallery-card="ui-9"]');
    await expect(card.locator(".lib-card-sub")).not.toContainText("Read-only");
    await card.locator(".lib-card-menu").click();
    await page.getByRole("button", { name: "Gallery Settings", exact: true }).click();
    const lockedDetails = page.locator(".m-sheet").last();
    await expect(lockedDetails.locator(".m-actionrow").filter({ hasText: /^Reorder photographs/ })).toBeEnabled();
    // Reorder is a quick action; removal lives behind More Settings.
    await lockedDetails.getByRole("button", { name: "More Settings", exact: true }).click();
    await expect(lockedDetails.locator(".m-actionrow").filter({ hasText: /^Remove from Library/ })).toBeEnabled();
    await expect(lockedDetails.getByRole("link", { name: "Upgrade", exact: true })).toHaveCount(0);
    await lockedDetails.getByRole("button", { name: "Close", exact: true }).click();
    // From the drilled layer, one dismissal only steps back — Escape again
    // leaves the sheet entirely before the next card's menu can be hit.
    await page.keyboard.press("Escape");
    await expect(page.locator('.m-scrim--open')).toHaveCount(0);
    const freeCard = page.locator('[data-gallery-card="ui-0"]');
    await freeCard.locator(".lib-card-menu").click();
    await page.getByRole("button", { name: "Gallery Settings", exact: true }).click();
    const freeDetails = page.locator(".m-sheet").last();
    await expect(freeDetails.locator(".m-actionrow").filter({ hasText: /^Reorder photographs/ })).toBeEnabled();
    await page.keyboard.press("Escape");
    await context.close();
  });
});

test.describe("density-aware staging", () => {
  const densityGallery = async (
    playwright: PlaywrightApi,
    slug: string,
    images: { id: string; w: number; h: number }[],
  ) => {
    const request = await retentionApi(playwright);
    await spawnGalleries(request, [
      { slug, images: images.map(({ id, w, h }) => fixtureImage(id, w, h)) },
    ]);
    await request.dispose();
    return `${BASE}/${RETENTION_OWNER}/${slug}`;
  };

  test("strip fits height-first but never invents pixels — low-res floats shorter", async ({ playwright, browser }) => {
    const url = await densityGallery(playwright, "d-strip", [
      { id: "wide", w: 2400, h: 1600 },
      { id: "tall", w: 1600, h: 2400 },
      { id: "sq", w: 1600, h: 1600 },
    ]);
    // The photostrip fills height-first only while the source has the
    // pixels for it at this density: 2400×1600 can feed the full stage
    // height at DPR 1 but not DPR 2 (needs ~1700 natural px), so it lands
    // at 800 — every displayed pixel is real. DPR 3 caps to 2, so it
    // matches. Expectations derive from the measured stage: with arrows
    // on, the stage is the viewport minus the reserved 64px bar.
    const cases = [{ dpr: 1 }, { dpr: 2 }, { dpr: 3 }];
    for (const expected of cases) {
      const context = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        deviceScaleFactor: expected.dpr,
      });
      const page = await context.newPage();
      await dismissCurtain(page, url);
      const stageHeight = await page
        .locator("[data-stage]")
        .evaluate((el) => el.getBoundingClientRect().height);
      /* effectiveImageDpr caps the density ask at 2 — anything past
         retina stages exactly like DPR 2. Under a visible canvas every
         strip frame carries 10px bands top and bottom, so "fills the
         stage height" means the stage minus those gutters — measured,
         never assumed. */
      const gutterY = await page
        .locator("[aria-current='true']")
        .evaluate((el) => {
          const cs = getComputedStyle(el);
          return parseFloat(cs.marginTop) + parseFloat(cs.marginBottom);
        });
      const wantH = Math.min(
        stageHeight - gutterY,
        1600 / Math.min(expected.dpr, 2),
      );
      const wantW = wantH * 1.5;
      const img = page.locator("[aria-current='true'] .frame-img");
      await expect(img).toBeVisible();
      const box = await img.boundingBox();
      expect(Math.abs(box!.width - wantW)).toBeLessThan(2);
      expect(Math.abs(box!.height - wantH)).toBeLessThan(2);
      // A source with enough pixels still fills the stage between the
      // gutters — mixed-res folders blend: 1600×2400 has 2400 px for
      // the ~1700 DPR-2 asks.
      if (expected.dpr === 2) {
        const tall = page.locator("[data-image-id='tall'] .frame-img");
        await expect(tall).toBeVisible();
        const tallBox = await tall.boundingBox();
        expect(Math.abs(tallBox!.height - (stageHeight - gutterY))).toBeLessThan(2);
      }
      await context.close();
    }
  });

  test("vertical fits width-first and portraits fit the stage height", async ({ playwright, browser }) => {
    const url = await densityGallery(playwright, "d-vert", [
      { id: "tall", w: 1600, h: 2400 },
      { id: "wide", w: 2400, h: 1600 },
    ]);
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    await page.addInitScript((slug) => {
      window.localStorage.setItem(`manorama:view:${slug}`, JSON.stringify({ mode: "vertical" }));
    }, "d-vert");
    await dismissCurtain(page, url);
    const img = page.locator("[aria-current='true'] .frame-img");
    await expect(img).toBeVisible();
    const box = await img.boundingBox();
    // Portrait contains both axes: 900/2400 binds before the 2x pixel
    // budget, so the frame is one viewport tall and centred, not 2160px.
    expect(Math.abs(box!.width - 600)).toBeLessThan(2);
    expect(Math.abs(box!.height - 900)).toBeLessThan(2);
    await context.close();
  });

  test("small images stay small, centred, and sit a canvas gutter from their neighbours", async ({ playwright, browser }) => {
    const url = await densityGallery(playwright, "d-tiny", [
      { id: "tiny", w: 120, h: 80 },
      { id: "tiny2", w: 160, h: 100 },
    ]);
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();
    await dismissCurtain(page, url);
    await expect(page.locator('[data-chrome-position]')).toHaveAttribute('aria-label', 'Photograph 1 of 2 — open d-tiny');
    await expect(page.locator('[data-image-id="tiny"]')).toHaveAttribute('aria-current', 'true');
    const frame = page.locator("[aria-current='true']");
    const img = frame.locator(".frame-img");
    await expect(img).toBeVisible();
    const box = await img.boundingBox();
    const frameBox = await frame.boundingBox();
    expect(Math.abs(box!.width - 120)).toBeLessThan(2);
    expect(Math.abs(box!.height - 80)).toBeLessThan(2);
    // Plate-on-mount (ec00cfd): an undersized source keeps honest pixels
    // centred inside a frame marked with the mount class. With the
    // Blank canvas retired, the default Dark pairing puts its 10px
    // optical margin on every strip frame: the frame box is the stage
    // minus two bands, hugs the image in WIDTH only, and neighbours
    // keep a gutter between them — the artwork shows through it.
    expect(Math.abs(frameBox!.width - box!.width)).toBeLessThan(2);
    const stageHeight = (await page
      .locator("[data-stage]")
      .boundingBox())!.height;
    expect(Math.abs(frameBox!.height - (stageHeight - 20))).toBeLessThan(2);
    await expect(frame).toHaveClass(/viewer-frame--short/);
    const stageBox = await page.locator("[data-stage]").boundingBox();
    expect(Math.abs(box!.x + box!.width / 2 - (frameBox!.x + frameBox!.width / 2))).toBeLessThan(2);
    expect(Math.abs(box!.y + box!.height / 2 - (stageBox!.y + stageBox!.height / 2))).toBeLessThan(2);
    // The next frame starts where this one ends plus the canvas gutter
    // — a little space, not a one-image-per-page gap.
    const next = page.locator("[data-image-id='tiny2']");
    const nextBox = await next.boundingBox();
    expect(Math.abs(nextBox!.x - (frameBox!.x + frameBox!.width + 10))).toBeLessThan(2);
    const canvas = await page.locator("[data-stage]").evaluate((el) => getComputedStyle(el).backgroundColor);
    /* The Dark canvas ground (#101010), not the pre-artwork bare black. */
    expect(canvas).toBe("rgb(16, 16, 16)");
    await context.close();
  });

  test("matching manifest dimensions produce no layout shift", async ({ playwright, browser }) => {
    const url = await densityGallery(playwright, "d-cls", [
      { id: "a", w: 2000, h: 1333 },
      { id: "b", w: 1800, h: 1200 },
    ]);
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await dismissCurtain(page, url);
    const cls = await page.evaluate(
      () =>
        new Promise<number>((resolve) => {
          let cls = 0;
          new PerformanceObserver((list) => {
            for (const entry of list.getEntries()) {
              const shift = entry as PerformanceEntry & { hadRecentInput?: boolean; value?: number };
              if (!shift.hadRecentInput) cls += shift.value ?? 0;
            }
          }).observe({ type: "layout-shift", buffered: true });
          setTimeout(() => resolve(cls), 2000);
        }),
    );
    expect(cls).toBeLessThan(0.02);
    await context.close();
  });

  test("only the active window plus its retention tail mounts full-size media", async ({ playwright, browser }) => {
    const url = await densityGallery(
      playwright,
      "d-window",
      Array.from({ length: 12 }, (_, i) => ({ id: `w${i}`, w: 1600, h: 1200 })),
    );
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await dismissCurtain(page, url);
    await expect(page.locator(".frame-ph")).toHaveCount(12);
    // The strip window is forward-biased (STRIP_BACK 2, STRIP_AHEAD 4):
    // at the first photograph the clamped window mounts 0–4.
    await expect(page.locator(".frame-img")).toHaveCount(5);
    // Index 4: the window is 2–8 (7 frames) and the MRU tail holds 0–1.
    for (let i = 0; i < 4; i += 1) await advanceToNextImage(page);
    await waitForTrackSettled(page);
    await expect(page.locator(".frame-img")).toHaveCount(9);
    // The tail is bounded: however far the strip advances, the window
    // plus retention never exceeds STRIP_BACK + STRIP_AHEAD + 1 + STRIP_RETAIN.
    for (let i = 0; i < 6; i += 1) await advanceToNextImage(page);
    await waitForTrackSettled(page);
    const mounted = await page.locator(".frame-img").count();
    expect(mounted).toBeLessThanOrEqual(13);
    await context.close();
  });
});

test.describe("PR #48 review fixes — touch counter", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  async function currentTrackX(page: import("@playwright/test").Page): Promise<number> {
    return page.evaluate(() => {
      const track = document.querySelector("[data-track]") as HTMLElement;
      const m = /translate3d\((-?[\d.]+)px/.exec(track.style.transform || "");
      return m ? parseFloat(m[1]) : NaN;
    });
  }

  test("tapping the position count opens the selector", async ({ page }) => {
    await dismissCurtain(page);
    await showChrome(page);
    await page.locator("[data-chrome-position]").click();
    await expect(page.locator(".viewer-filmstrip")).toBeVisible();
  });
});
