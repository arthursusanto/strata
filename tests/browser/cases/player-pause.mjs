// Pause and the optimistic state behind it. A pause holds the position the
// user saw and stays a pause while Spotify still reports the old state.
export default async function ({ page, assert, snapshot, fixture, wait }) {
  const shownMs = () => page.evaluate(() => Number(document.querySelector('[aria-label="Playback position"]').getAttribute("aria-valuenow")));
  const lyricsMs = () => page.evaluate(() => window.audit.lyricsNow());
  const pause = page.getByRole("button", { name: "Pause" });
  const play = page.getByRole("button", { name: "Play" });
  const sent = (cmd) => page.waitForFunction((cmd) => window.audit.calls.some((c) => c.cmd === cmd), cmd);

  await snapshot({ progress_ms: 30000, is_playing: true });
  await page.waitForFunction(() => Number(document.querySelector('[aria-label="Playback position"]').getAttribute("aria-valuenow")) >= 30800);
  await pause.click();
  await play.waitFor();
  const paused = await shownMs();
  assert.ok(paused >= 30800, `the pause snapped back to ${paused}`);

  // Past the optimistic state's usual 2.5 s, with Spotify still reporting
  // the old state (and saying so again on its heartbeat).
  await wait(2600);
  await snapshot({ progress_ms: 33000, is_playing: true });
  await wait(200);
  assert.equal(await play.count(), 1, "the pause was dropped before Spotify reported it");
  assert.equal(await shownMs(), paused, "the position holds");
  const lyrics = await lyricsMs();
  assert.ok(Math.abs(lyrics - paused) < 500, `the lyrics ran on: ${Math.round(lyrics - paused)} ms past the paused position`);

  const resumed = await page.evaluate(async () => {
    const shown = () => Number(document.querySelector('[aria-label="Playback position"]').getAttribute("aria-valuenow"));
    const before = shown();
    document.querySelector(".transport__play").click();
    const at = performance.now();
    const read = () => ({ moved: shown() - before, elapsed: performance.now() - at });
    const right = (r) => r.moved > 0 && Math.abs(r.moved - r.elapsed) < 400;
    while (!right(read()) && performance.now() - at < 2000) await new Promise((r) => setTimeout(r, 50));
    return { ...read(), right: right(read()) };
  });
  assert.ok(resumed.right, `resume moved ${resumed.moved} ms in ${Math.round(resumed.elapsed)} ms`);

  // A rejected command rolls back well inside the optimistic state's 2.5 s.
  const shuffle = page.getByRole("button", { name: "Shuffle" });
  const pressed = (value) => page.waitForFunction((v) => document.querySelector('[aria-label="Shuffle"]').getAttribute("aria-pressed") === v, value, { timeout: 1000 });
  await snapshot({ progress_ms: 30000, is_playing: true });
  await page.evaluate(() => window.audit.player.setState({ overrides: null }));
  await pause.waitFor();
  await fixture({ fail: { set_shuffle: true, pause: true } });
  await shuffle.click();
  await sent("set_shuffle");
  await pressed("false");
  await pause.click();
  await sent("pause");
  await pause.waitFor({ timeout: 1000 });

  await fixture({ fail: { set_shuffle: false, pause: false } });
  await shuffle.click();
  await pressed("true");
  await page.waitForFunction(() => document.querySelector('[aria-label="Shuffle"]').getAttribute("aria-pressed") === "false", null, { timeout: 4000 });

  await pause.click();
  await play.waitFor();
  await pause.waitFor({ timeout: 12000 });
}
