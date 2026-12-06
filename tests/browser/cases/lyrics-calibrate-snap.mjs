// Ctrl+click "the line you're hearing" lights that line at once, even when it
// is just before the one lit (the lyric clock glided back at 0.55x and never
// reached it); and the line being sung takes clicks in word mode too, where
// it renders apart from the others (bug squash 2026-10-29).
const times = [2000, 5000, 8600, 9500, 10600, 11500, 12700, 14000, 16000, 18000, 20000, 22000];
const lineSynced = {
  synced: true,
  word_synced: false,
  source: "lrclib",
  version: { provider: "lrclib", id: "5005", fingerprint: "c3c3c3c3c3c3c3c3" },
  lines: times.map((t, i) => ({ time_ms: t, text: `Close line ${i}`, words: null })),
};
const wordSynced = {
  synced: true,
  word_synced: true,
  source: "musixmatch",
  version: { provider: "musixmatch", id: "7:77", fingerprint: "d4d4d4d4d4d4d4d4" },
  lines: Array.from({ length: 12 }, (_, i) => ({
    time_ms: i * 10000,
    end_ms: i * 10000 + 3000,
    text: `Sung line ${i}`,
    words: ["Sung ", "line ", `${i}`].map((text, k) => ({ time_ms: i * 10000 + k * 300, text })),
  })),
};

export default async function ({ page, assert, snapshot, calls, clearCalls, wait }) {
  const load = async (lyrics, id, progress_ms) => {
    await page.evaluate((ly) => window.audit.set({ lyrics: ly }), lyrics);
    const item = await page.evaluate((id) => ({ ...window.audit.playback.item, id, uri: `spotify:track:${id}` }), id);
    await snapshot({ item, is_playing: true, progress_ms });
  };
  const active = () => page.locator(".lyric-line--active").textContent();

  // Lines about a second apart, the clock on line 3: "I'm hearing line 2."
  await load(lineSynced, "CloseLines", 9000);
  await page.locator(".lyric-line--active", { hasText: "Close line 3" }).waitFor();
  // Clicked in the page's own turn: Playwright's click waits for the
  // scrolling line to settle, by which time the gap is past the 1.5 s the
  // clock snaps at anyway.
  await page.evaluate(() =>
    [...document.querySelectorAll(".lyric-line")]
      .find((el) => el.textContent === "Close line 2")
      .dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true })),
  );
  await wait(250);
  assert.equal(await active(), "Close line 2", "the calibrated line lights at once");

  // Word mode: the line being sung seeks on a click, and calibrates on a
  // Ctrl+click.
  await load(wordSynced, "WordLines", 31000);
  const sung = page.locator(".lyric-line--wordfill");
  await sung.waitFor();
  await page.mouse.move(0, 0);
  await clearCalls();
  await sung.click();
  await wait(100);
  assert.equal((await calls("seek")).length, 1, "a click on the line being sung seeks to it");
  await sung.click({ modifiers: ["Control"] });
  await page.locator(".lyrics-sync-flash").waitFor();
}
