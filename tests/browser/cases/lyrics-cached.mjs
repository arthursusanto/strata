// Cached (session-retired) canvas. B28: the frozen lyric clock applies the
// calibrated offset. B29: clicking a line revives playback at that time
// instead of seeking a nonexistent session.
export default async function ({ page, assert, calls, clearCalls, wait, shot }) {
  // Retire the session: the canvas holds the last-played track at 0:30.
  await page.evaluate(() => window.audit.player.getState().applySnapshot({ state: null, authorized: true, session: "ok" }));
  await page.locator(".lyric-line--active").waitFor();
  assert.equal(await page.locator(".scrub__time").first().textContent(), "0:30");
  const active = () => page.locator(".lyric-line--active").textContent();
  // 30s + the 120ms auto calibration → line 3 (30s).
  assert.equal(await active(), "Synthetic lyric line 3");
  await shot("cached");

  // B28: ctrl+wheel up twice = −200ms per-track offset → 29.92s → line 2.
  const scroller = page.locator(".lyrics-scroll");
  await scroller.hover();
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, -100);
  await wait(150); // two distinct notches (Playwright coalesces back-to-back wheels)
  await page.mouse.wheel(0, -100);
  await page.keyboard.up("Control");
  await page.locator(".lyrics-sync-flash", { hasText: "−0.2s" }).waitFor();
  // The active line follows one effect after the flash's render.
  await page.locator(".lyric-line--active", { hasText: "Synthetic lyric line 2" }).waitFor();
  assert.equal(await active(), "Synthetic lyric line 2", "frozen clock follows the calibration");
  assert.equal(await page.locator(".scrub__time").first().textContent(), "0:30", "stored position untouched");

  // B29: clicking line 5 revives at 50s − offset (120 − 200 = −80 → 50.08s).
  await clearCalls();
  await page.locator(".lyric-line", { hasText: "Synthetic lyric line 5" }).click();
  await wait(300);
  let seq = await page.evaluate(() => window.audit.sent());
  let seeks = await calls("seek");
  // Spotify still holds a session with the track loaded: a confirmed resume.
  assert.deepEqual(seq.slice(0, 2), ["get_playback", "resume_confirmed"], `revive resumes a loaded session (${seq.join(",")})`);
  assert.equal(seeks.length, 1);
  assert.equal(seeks[0].args.positionMs, 50080);
  assert.ok(seq.indexOf("seek") > seq.indexOf("resume_confirmed"), "no bare seek before the session exists");

  // With no session to resume, the long revive path still lands on the line:
  // the woken device resumes nothing (transfer(play: true), the account's
  // last session), so after its wait, with no context to return to, the
  // track starts in its own album, at the line (the start carries the
  // position: no blip of the track's opening).
  await page.evaluate(() => window.audit.set({ playback: null }));
  await clearCalls();
  await page.locator(".lyric-line", { hasText: "Synthetic lyric line 5" }).click();
  await page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "play_track"), null, { timeout: 8000 });
  await wait(200);
  seq = await page.evaluate(() => window.audit.sent());
  assert.equal(seq[0], "get_playback");
  assert.ok(!seq.includes("resume_confirmed") && !seq.includes("resume"), seq.join(","));
  assert.deepEqual((await calls("transfer_playback")).map((t) => t.args.play), [true], "wake the device, resuming its session");
  assert.deepEqual(
    (await calls("play_track"))[0].args,
    { uri: "spotify:track:AuditTrack0", deviceId: "device1", positionMs: 50080 },
    "on the device itself, at the line",
  );
  assert.ok(!seq.includes("seek"), `no second seek (${seq.join(",")})`);
}
