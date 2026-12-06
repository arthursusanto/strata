// "Reset timing adjustments" forgets the version an offset held, and the next
// showing of that track asks the ranking afresh: the lyrics cache, which
// still held that version, would otherwise show it again and remember it
// anew (bug squash 2026-10-29).
export default async function ({ page, assert, snapshot, calls, wait, open }) {
  const entry = () =>
    page.evaluate(() => JSON.parse(localStorage.getItem("strata.lyricChoice") ?? "{}").AuditTrack0 ?? null);
  await snapshot({ is_playing: true });
  await page.locator(".lyric-line--active").waitFor();

  // Calibrate track 0: Ctrl+wheel, two notches.
  await page.locator(".lyrics-scroll").hover();
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, -100);
  await wait(150);
  await page.mouse.wheel(0, -100);
  await page.keyboard.up("Control");
  await page.locator(".lyrics-sync-flash").waitFor();
  assert.ok((await entry())?.o, "calibrated");

  await open({ kind: "settings", section: "lyrics" });
  await page.getByRole("button", { name: "Reset timing adjustments" }).click();
  assert.equal(await entry(), null, "the version the offset held is forgotten");
  await page.evaluate(() => window.audit.ui.getState().closeOverlay());

  // Another track, then back: track 0's lyrics are looked up again, with no
  // memory sent.
  const lookups = async () =>
    (await calls("get_lyrics")).filter((c) => c.args.trackName === "Synthetic Song 0");
  const before = (await lookups()).length;
  await page.evaluate(() => window.audit.snapshot({ item: window.audit.tracks[1], is_playing: true }));
  await page.locator(".lyric-line--active").waitFor();
  await page.evaluate(() => window.audit.snapshot({ item: window.audit.tracks[0], is_playing: true }));
  await page.waitForFunction(
    (n) => window.audit.calls.filter((c) => c.cmd === "get_lyrics" && c.args.trackName === "Synthetic Song 0").length > n,
    before,
  );
  const again = (await lookups()).at(-1);
  assert.equal(again.args.remembered, undefined, "asked afresh, not for the forgotten version");
}
