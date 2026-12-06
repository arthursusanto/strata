// Play is play/pause: it resumes whatever Spotify holds, a DJ session
// included, and never starts other content. Owner reports: 2026-10-26, Play
// acted like the DJ button (a revive restarted the DJ's playlist, a fresh DJ
// with new picks); 2026-10-29, after a pause Play played the track's album
// instead of resuming the DJ. Only the DJ button starts the DJ.
const DJ = "spotify:playlist:37i9dQZF1EYkqdzj48dyYq";
const DJ_CONTEXT = { uri: DJ, type: "playlist" };
const ALBUM = { uri: "spotify:album:AuditAlbum", type: "album" };
const PLAYLIST = { uri: "spotify:playlist:AuditPlaylist", type: "playlist" };

export default async function ({ page, assert, snapshot, calls, clearCalls, wait, open }) {
  const play = page.locator(".transport__play");
  const settle = () => page.evaluate(() => window.audit.player.setState({ overrides: null }));
  const press = async () => {
    await clearCalls();
    await play.click();
    await wait(300);
  };
  const starts = async () =>
    (await page.evaluate(() => window.audit.calls))
      .filter((c) => ["play_track", "play_context_track", "play_context", "play_dj"].includes(c.cmd))
      .map((c) => c.cmd);
  const set = (patch) => page.evaluate((p) => window.audit.set(p), patch);
  const defaults = await page.evaluate(() => window.audit.defaults.playback);

  // A live session, paused: a plain resume, the DJ (however it was started,
  // and while it talks with no track loaded) as much as an album.
  for (const paused of [
    { context: DJ_CONTEXT, is_playing: false, progress_ms: 42000 },
    { context: DJ_CONTEXT, is_playing: false, item: null },
    { context: ALBUM, is_playing: false },
  ]) {
    const label = `${paused.context.uri}${paused.item === null ? ", talking" : ""}`;
    await snapshot(paused);
    await settle();
    await press();
    assert.equal((await calls("resume")).length, 1, `a plain resume (${label})`);
    assert.deepEqual(await starts(), [], `nothing else starts (${label})`);
  }
  // And Pause is a pause.
  await snapshot({ context: DJ_CONTEXT, is_playing: true });
  await settle();
  await press();
  assert.equal((await calls("pause")).length, 1);

  // The cached canvas: Spotify retired the idle session, which Strata
  // remembers (`remembered`).
  const retire = async (remembered) => {
    await set({ playback: defaults, transferResumes: null });
    await snapshot(remembered);
    await settle();
    await page.evaluate(() => {
      window.audit.set({ playback: null });
      window.audit.player.getState().applySnapshot({ state: null, authorized: true, session: "ok" });
    });
    await page.locator(".transport__play").waitFor();
    assert.equal(
      await page.evaluate(() => JSON.parse(localStorage.getItem("strata.lastPlayed")).contextUri),
      remembered.context.uri,
    );
  };
  const revived = () =>
    page.waitForFunction(() => window.audit.calls.filter((c) => c.cmd === "get_playback").length >= 2);

  // The woken device resumes the DJ session, the DJ talking: done, nothing
  // restarts it (that was the fresh DJ), nor the album.
  await retire({ context: DJ_CONTEXT, is_playing: false, progress_ms: 2400 });
  await set({ transferResumes: { ...defaults, context: DJ_CONTEXT, is_playing: true, item: null } });
  await press();
  await revived();
  await wait(400);
  assert.deepEqual(
    (await calls("transfer_playback")).map((t) => t.args),
    [{ deviceId: "device1", play: true }],
    "wakes the device, resuming its session",
  );
  assert.deepEqual(await starts(), [], "the DJ session resumed as itself");

  // ...or it comes back paused: a resume finishes the job.
  await retire({ context: DJ_CONTEXT, is_playing: false, progress_ms: 42000 });
  await set({ transferResumes: { ...defaults, context: DJ_CONTEXT, is_playing: false } });
  await press();
  await page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "resume_confirmed"));
  await wait(200);
  assert.deepEqual(await starts(), [], "resumed, not restarted");

  // Spotify picks something else: the remembered track starts in its own
  // context, where it was.
  await retire({ context: PLAYLIST, is_playing: false, progress_ms: 42000 });
  await set({
    transferResumes: { ...defaults, context: { uri: "spotify:album:OtherAlbum", type: "album" }, item: null, is_playing: true },
  });
  await press();
  await page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "play_context_track"));
  assert.deepEqual((await calls("play_context_track")).map((c) => c.args), [
    { contextUri: PLAYLIST.uri, trackUri: "spotify:track:AuditTrack0", deviceId: "device1", positionMs: 42000 },
  ]);

  // The DJ session is gone for good: the last resort is the track in its
  // album (never a fresh DJ). A second press while the revive waits joins it.
  await retire({ context: DJ_CONTEXT, is_playing: false, progress_ms: 42000 });
  await press();
  await play.click();
  await page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "play_track"), null, { timeout: 8000 });
  await wait(300);
  assert.equal((await calls("transfer_playback")).length, 1, "one revive at a time");
  assert.deepEqual(await starts(), ["play_track"], "never the DJ's playlist");
  assert.deepEqual((await calls("play_track"))[0].args, {
    uri: "spotify:track:AuditTrack0",
    deviceId: "device1",
    positionMs: 42000,
  });

  // A start made while the revive waits takes over: the revive stands down
  // instead of replacing it with the remembered track.
  await retire({ context: ALBUM, is_playing: false, progress_ms: 42000 });
  await press();
  await wait(300);
  await open("library");
  await page.locator(".lib-dj").click();
  await set({ playback: { ...defaults, context: DJ_CONTEXT, item: null, is_playing: true } });
  await wait(4000);
  assert.deepEqual(await starts(), ["play_dj"], "the DJ the user just started stays");
  await page.evaluate(() => window.audit.ui.getState().closeOverlay());

  // A client Strata launched moments ago (the boot's connect) restores its
  // session 5–9 s after starting: the revive waits for that, not just 3 s.
  await retire({ context: DJ_CONTEXT, is_playing: false, progress_ms: 42000 });
  await page.evaluate(() =>
    window.audit.emit("spotify://connect", { stage: "launching", launch: "spawned", this_computer: "AUDIT" }),
  );
  await press();
  await wait(4500);
  await set({ playback: { ...defaults, context: DJ_CONTEXT, is_playing: false, progress_ms: 42000 } });
  await page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "resume_confirmed"), null, { timeout: 8000 });
  assert.deepEqual(await starts(), [], "the restored DJ session resumed, nothing started");

  // A lyric line clicked on the cached canvas seeks only into its own track:
  // never into the DJ talking.
  await retire({ context: DJ_CONTEXT, is_playing: false, progress_ms: 30000 });
  await set({ transferResumes: { ...defaults, context: DJ_CONTEXT, item: null, is_playing: true } });
  await clearCalls();
  await page.locator(".lyric-line", { hasText: "Synthetic lyric line 9" }).click();
  await page.waitForFunction(() => window.audit.calls.filter((c) => c.cmd === "get_playback").length >= 3);
  await wait(300);
  assert.equal((await calls("seek")).length, 0, "no seek into the DJ's narration");
  assert.deepEqual(await starts(), []);

  // The DJ button is what starts the DJ.
  await set({ playback: defaults });
  await snapshot({ context: ALBUM, is_playing: true });
  await open("library");
  await clearCalls();
  await page.locator(".lib-dj").click();
  await wait(200);
  assert.deepEqual(await starts(), ["play_dj"]);
}
