/**
 * The reading guides behind each card's "i" toggletip, in one file so the
 * wording can be tuned without touching the panels. Written for the owner,
 * not an analyst: plain language, no jargon, and detail over brevity —
 * each note says what the card answers, how to read it, what good and bad
 * look like, and what to do about it. Keep them honest: where a number is
 * too small to mean anything yet, say so rather than selling false signal.
 */

export const NorthStarInfo = () => (
  <>
    <p>This is the health summary — if you only read one card, read this one. Each tile answers a different question:</p>
    <ul>
      <li><strong>Weekly active owners</strong> — how many people actually used manorama in the last seven days. Not signed up: used. The sparkline shows twelve weeks of that number, and the percentage beside it is its average weekly growth over the last month. Somewhere between 3% and 10% a week is the healthy band.</li>
      <li><strong>Activation</strong> — of the people who signed up at least a week ago, how many made their first gallery within seven days. This is the most important early signal in the whole product: someone who does not make a gallery quickly almost never comes back. The healthy band is 40–60%.</li>
      <li><strong>Week-4 retention</strong> — of the people who joined at least a month ago, how many were still active in their fourth week. Below 20% means manorama is not a habit yet; above 35% is genuinely good for a product like this.</li>
      <li><strong>Paid owners</strong> — how many people pay for Visionary, with the sparkline showing new payers per week.</li>
    </ul>
    <p>The pulse row underneath adds two ratios. <strong>Stickiness</strong>: of the owners active in a month, what fraction of days a typical one shows up — 10–20% is healthy for a tool people use to publish, not a social feed. <strong>Paid share</strong>: what portion of active owners pay — 2–5% is the target band.</p>
    <p>Until at least thirty owners stand behind a number, the tiles show plain counts and say "too few to judge" — with a handful of users, one person's holiday swings a percentage wildly, so the console refuses to pretend the number means something. Treat the bands as orientation rather than grades. And the most useful trick on this card: each of the four big tiles is a button — clicking one scrolls you to the account list, filtered to exactly the people behind that number.</p>
  </>
)

export const QueuesInfo = () => (
  <>
    <p>The most practical card on the page — a daily to-do list of real people in situations where a short personal note from you can change the outcome. Each tab is one situation:</p>
    <ul>
      <li><strong>Stalled after signup</strong> — they signed up more than two days ago and still have not made a gallery. The window in which a nudge works is short.</li>
      <li><strong>Created, never shared</strong> — they did the work of making a gallery but never sent the link to anyone. Often that means confusion at the last step, or they never understood that sharing is the point.</li>
      <li><strong>Near or at cap</strong> — free owners approaching the 9-gallery limit. Your warmest upgrade prospects: they are clearly getting value and are about to hit a wall.</li>
      <li><strong>Lapsing</strong> — people who were active and then went quiet for a fortnight. One "anything I can help with?" now is worth ten apologies later.</li>
      <li><strong>Source trouble</strong> — their cloud folder is failing to scan. Usually fixable in a minute, but only if someone tells them.</li>
      <li><strong>New paid</strong> — people who started paying in the last week. A thank-you costs nothing and is remembered.</li>
    </ul>
    <p>Nothing here sends itself. <strong>Copy draft</strong> puts a pre-written personal note on your clipboard; <strong>Open in mail</strong> starts an email with the same words filled in; <strong>Done</strong> only hides the row until you reload. The Comp button on the near-cap tab gifts Visionary free of charge.</p>
    <p>The deeper learning is in which tabs fill up. Stalled growing means the first-run experience confuses people. Never-shared growing means the product does not explain its own purpose. Source trouble growing means a provider has probably changed or broken something. Lapsing growing means people are not finding a reason to come back.</p>
  </>
)

export const FunnelInfo = () => (
  <>
    <p>This card answers the question its heading asks: of the people who join, where exactly do they fall out? Each column is one week of new signups. The five bars in a column count how many of those people reached each milestone — made a first gallery within seven days, shared a link within seven days, came back in their second week, and eventually landed on the native app. The percentages along the bottom combine all eight weeks, and the pink "biggest drop" mark names the step where the most people fall out.</p>
    <p>That mark is the leak in the bucket, and it tells you where effort pays off:</p>
    <ul>
      <li><strong>Drop at the first gallery</strong> — signing up is easier than starting. The first-run experience is the problem.</li>
      <li><strong>Drop at sharing</strong> — people make galleries but never send them. Either sharing is hard to find, or they never understood that sharing is the point of the product.</li>
      <li><strong>Drop at returning</strong> — people try it once and feel no pull to come back. The product is not yet a habit.</li>
      <li><strong>Drop at the app</strong> — the native story is not landing; people do not know it exists or do not see why they would want it.</li>
    </ul>
    <p>The buttons at the top split the same columns by how people signed in or how they found you — useful for judging whether a channel brings owners who actually use the product, or just curious clicks. One honest caveat: recent weeks always look worse, because their members have not yet had the time to finish the later steps. Compare columns at the same age, not just side by side.</p>
  </>
)

export const CohortsInfo = () => (
  <>
    <p>The most honest retention picture on the page — no averages to hide behind. Each row is one week of signups; each column is a week of their life with manorama; each number is the percentage of that group still active in that week. Pinker means more of the group is still around.</p>
    <p>Two ways to read it. Across a row, left to right, you watch one group fade or hold: nearly every product loses people in the first weeks — what matters is whether the line flattens into a floor or keeps sliding towards zero. A floor means a core of owners for whom manorama has become a habit, and the height of that floor is the truest measure of product value on this page. Down a column, comparing rows at the same week of life, you see whether newer groups are holding better than older ones — that is how you tell whether the changes you ship are actually working, weeks before the big numbers move.</p>
    <p>Hatched cells are cohorts smaller than ten owners — with groups that small, one person visiting family swings the percentage wildly, so the console prints a dot instead of pretending precision. Dashes are weeks that have not finished yet. While the product is young and every cohort is small, read the shape of this grid rather than the percentages: you are looking for the first rows that visibly hold a floor.</p>
  </>
)

export const PlansInfo = () => (
  <>
    <p>Three small panels about money and its pressure points. <strong>Tier split</strong> is the simple census — how many owners are free and how many pay for Visionary. <strong>Conversions</strong> counts upgrades and downgrades in the selected period; the percentage is upgrades as a share of the free owners who were around when the period began. The downgrade breakdown matters more than the total: webhook downgrades come straight from the app store — a cancellation, an expiry, a failed payment — while admin downgrades mean a human did it deliberately. Different problems entirely.</p>
    <p><strong>Gallery pressure</strong> is the one to build intuition for. The histogram shows how many free owners sit at each gallery count — the bars at 7, 8 and 9 are people approaching or at the free cap. They are simultaneously your best upgrade prospects and a quiet warning: if owners pile up at the cap and stall rather than upgrade, the limit is costing you customers instead of converting them. Read-only galleries belong to owners who dropped back to free with more galleries than the cap allows — nothing is deleted, but those galleries freeze until the owner upgrades again, so the count measures how much pain the cap is causing right now. Camera-roll revocations count owners who withdrew the app's photo-library permission in the period — a privacy-trust signal that should stay near zero.</p>
  </>
)

export const SourceHealthInfo = () => (
  <>
    <p>A smoke detector for the cloud providers manorama reads from — one row per provider. The two failure columns count how many folder scans failed in the last day and the last week; top error names the most common reason; owners hit tells you how many people those failures touch.</p>
    <p>Most errors are user-fixable, and the names mean what they say: wrong link kind means someone pasted a link to a file or a shared web page rather than a folder; password protected, expired, empty and videos only describe the folder itself; rate limited means the provider is throttling scans, usually temporary — MEGA does this routinely and it never counts as an incident. The <strong>degraded</strong> label is the one that matters: it appears when a provider is failing above its own recent baseline, meaning the problem is probably in manorama's integration or at the provider itself, not one user's mistake. When a provider goes degraded, check it before answering any support mail — you will already know the cause.</p>
    <p>The quiet learning is the difference between spread and concentration. Failures spread across many owners mean something systemic — act fast. Failures concentrated on one owner mean one person needs help — find them in the Source trouble queue and write.</p>
  </>
)

export const AcquisitionInfo = () => (
  <>
    <p>Is the loop turning? <strong>Signups by source</strong> shows which door people arrive through. Gallery end-card is the important one: it means someone looked at a gallery, reached the end, clicked "Make your own" and finished signing up — the product's growth engine working as designed. The landing page is your own outreach; campaign links are tracked promotions. The activated column matters more than the signup count: a source that delivers many signups but few activated owners brings spectators, not photographers.</p>
    <p><strong>The loop</strong> panel zooms in on that engine. Viewer-referred signups count the people who arrived through someone's gallery; the list names which owners sent them — the people whose photographs are good enough to sell the product on their own. The number <strong>k</strong> is the viral coefficient: on average, how many new owners each actively sharing owner produces in the period. Below 1 the loop does not sustain itself — but everything above zero is growth you did not pay for, and watching whether k rises as you improve the product is more useful than watching whether it crosses one.</p>
    <p><strong>Platform mix</strong>, finally, shows how many owners use the native apps rather than only the web — a measure of whether the app story is landing at all.</p>
  </>
)

export const DirectoryInfo = () => (
  <>
    <p>The full roster — every person who has ever signed up, fifty rows at a time. This is where the rest of the page becomes people: the tiles on the first card are buttons, and clicking one brings you here filtered to exactly the owners behind that number.</p>
    <p>Read a row as a short biography: their plan, how many galleries they have made against their cap, which cloud providers they pull from, whether they use the native apps or only the web, when they were last active and in which country, when they joined, and how they found you. Click anywhere on a row for the full dossier — activity history, galleries, devices — plus the few account actions that exist, such as disabling sign-in or upgrading someone to Visionary.</p>
    <p>Two habits worth forming. First: when a number elsewhere surprises you, do not theorise — drill in and look at the actual rows. Ten real accounts teach more than an hour of staring at percentages. Second: keep an eye on the count beside Filters. A searched or filtered list can look emptier than reality, and the number in brackets on that button is the only reminder that you are looking at a slice rather than the whole roster.</p>
  </>
)

export const ControlsInfo = () => (
  <>
    <p>Not a metric card — the small print that can change what every other card means. Two kinds of master switch live here.</p>
    <p><strong>Ad suppression</strong> turns off the house ad plates either for one calendar day, worldwide, or for one country — the tools for launches, sensitive occasions, or regions where advertising does not make sense. Suppressions are meant to be deliberate and temporary: restore one when its reason has passed, because a forgotten suppression quietly suppresses revenue too.</p>
    <p><strong>Master access</strong> lists the people who can open this console at all, and grants or revokes that power. Because these are rare but consequential actions, each one asks for confirmation first. If you never need this panel, that is a good sign — but when you do need it, you need it immediately, which is why it stays collapsed rather than hidden.</p>
  </>
)
