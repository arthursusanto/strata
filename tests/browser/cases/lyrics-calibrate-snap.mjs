// The lyric clock follows the user at once: Ctrl+click "the line you're
// hearing" lights that line, and a short seek moves the clock straight away.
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

export default async function ({ page, assert, snapshot, calls, clearCalls }) {
  const load = async (lyrics, id, progress_ms) => {
    await page.evaluate((ly) => window.audit.set({ lyrics: ly }), lyrics);
    const item = await page.evaluate((id) => ({ ...window.audit.playback.item, id, uri: `spotify:track:${id}` }), id);
    await snapshot({ item, is_playing: true, progress_ms });
  };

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
  await page.locator(".lyric-line--active", { hasText: "Close line 2" }).waitFor({ timeout: 1000 });

  await load(wordSynced, "WordLines", 31000);
  const sung = page.locator(".lyric-line--wordfill");
  await sung.waitFor();
  // A seek shorter than the jump the clock snaps at anyway.
  for (const delta of [-1200, 900]) {
    await page.waitForFunction(() => {
      const shown = Number(document.querySelector('[aria-label="Playback position"]').getAttribute("aria-valuenow"));
      return Math.abs(window.audit.lyricsNow() - shown) < 400;
    });
    const off = await page.evaluate(async (delta) => {
      const a = window.audit;
      const to = a.lyricsNow() + delta;
      a.player.getState().seek(to);
      const at = performance.now();
      const off = () => a.lyricsNow() - (to + (performance.now() - at));
      while (Math.abs(off()) >= 300 && performance.now() - at < 800) await new Promise((res) => setTimeout(res, 20));
      return off();
    }, delta);
    assert.ok(Math.abs(off) < 300, `seek ${delta} ms: the clock is ${Math.round(off)} ms off`);
  }

  await sung.waitFor();
  await page.mouse.move(0, 0);
  await clearCalls();
  await sung.click();
  await page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "seek"));
  await sung.click({ modifiers: ["Control"] });
  await page.locator(".lyrics-sync-flash").waitFor();
}
