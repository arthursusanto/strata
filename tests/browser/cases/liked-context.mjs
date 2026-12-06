// Liked Songs plays as Spotify's own collection context: a row of the Liked
// Songs page (reported as `spotify-view://play`) starts
// `spotify:user:<id>:collection` at that track, loaded or not, then turns
// Spotify's shuffle off; nothing is ever queued behind it (the collection
// plays on by itself). The context Spotify reports back (a playlist) counts
// as Liked Songs afterwards, and the peek drawer's liked rows take the same
// path.
const uri = (i) => `spotify:track:AuditTrack${i}`;
const COLLECTION = "spotify:user:audit:collection";
const REPORTED = "spotify:playlist:AuditLiked";

export default async function ({ page, assert, open, close, calls, clearCalls, snapshot, wait, boot }) {
  const panel = page.locator(".spotify-panel");
  const waitFor = (cmd) => page.waitForFunction((cmd) => window.audit.calls.some((c) => c.cmd === cmd), cmd);
  const openLiked = async () => {
    await open({ kind: "spotify", page: { kind: "liked" } });
    await panel.waitFor();
    await page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "show_spotify_view"));
    await clearCalls();
  };
  const emitLiked = (track) =>
    page.evaluate((track) => window.audit.emit("spotify-view://play", { action: "liked", track, shuffle: false }), track);

  await page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "get_saved_tracks"));
  await page.evaluate((reported) => window.audit.set({ reportedContext: reported }), REPORTED);

  // A loaded row: the collection at that track, then shuffle off (Spotify
  // keeps a shuffle state per context, so it is set after the start).
  await openLiked();
  await emitLiked(uri(10));
  await waitFor("set_shuffle");
  assert.deepEqual((await calls("play_context_track")).map((c) => c.args), [{ contextUri: COLLECTION, trackUri: uri(10) }]);
  assert.deepEqual((await calls("set_shuffle")).map((c) => c.args.enabled), [false]);
  const seq = await page.evaluate(() => window.audit.calls.map((c) => c.cmd));
  assert.ok(seq.indexOf("play_context_track") < seq.indexOf("set_shuffle"), seq.join(","));
  await panel.waitFor({ state: "detached" });

  // Playing on through the library queues nothing.
  await clearCalls();
  for (const i of [11, 49, 50, 74]) {
    await page.evaluate(({ i, reported }) => {
      const a = window.audit;
      a.snapshot({ item: a.tracks[i], context: { uri: reported, context_type: "playlist" } });
    }, { i, reported: REPORTED });
  }
  await snapshot({ item: { id: "Autoplay1", uri: "spotify:track:Autoplay1", name: "Autoplay", artists: [], album: null, duration_ms: 1, explicit: false } });
  await wait(150);
  assert.equal((await calls("add_to_queue")).length, 0, "nothing queued behind the collection");

  // A row past the loaded list (the depth setting) starts the same way, with
  // no list needed.
  await openLiked();
  await emitLiked("spotify:track:BeyondDepth");
  await waitFor("play_context_track");
  assert.deepEqual((await calls("play_context_track"))[0].args, { contextUri: COLLECTION, trackUri: "spotify:track:BeyondDepth" });
  assert.equal((await calls("get_saved_tracks")).length, 0, "a row needs no list");
  await panel.waitFor({ state: "detached" });

  // Paused in what Spotify reported for Liked Songs: the page's Play resumes.
  await page.evaluate((reported) => {
    const a = window.audit;
    a.player.setState({ overrides: null });
    a.snapshot({ is_playing: false, item: a.tracks[3], context: { uri: reported, context_type: "playlist" } });
  }, REPORTED);
  await openLiked();
  await emitLiked(null);
  await waitFor("resume");
  assert.equal((await calls("play_context_track")).length, 0, "resumed, not restarted");
  await close();
  await panel.waitFor({ state: "detached" });

  // The peek drawer's liked mode goes through the same path.
  await page.evaluate(() => window.audit.ui.getState().setPeekOpen(true));
  const row = page.locator(".peek__row").nth(3);
  await row.waitFor();
  await clearCalls();
  await row.dblclick();
  await waitFor("play_context_track");
  assert.deepEqual((await calls("play_context_track"))[0].args, { contextUri: COLLECTION, trackUri: uri(3) });

  // After a restart, a Liked Songs session the client restored still reads
  // as Liked Songs: the page's Play resumes it instead of starting over.
  await boot();
  const pausedInLiked = () =>
    page.evaluate((reported) => {
      const a = window.audit;
      a.player.setState({ overrides: null });
      a.snapshot({ is_playing: false, progress_ms: 133000, item: a.tracks[37], context: { uri: reported, context_type: "playlist" } });
    }, REPORTED);
  await pausedInLiked();
  await openLiked();
  await emitLiked(null);
  await waitFor("resume");
  await pausedInLiked();
  await emitLiked(uri(37));
  await wait(300);
  assert.equal((await calls("resume")).length, 2, "the action bar's Play and the current row both resume");
  assert.equal((await calls("play_context_track")).length, 0, "not restarted after a restart");
}
