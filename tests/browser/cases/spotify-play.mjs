// Play controls inside the page arrive as `spotify-view://play` and are
// played by Strata: a context row → play_context_track, a shuffle → shuffle
// on + play_context, a context → play_context, a lone track → play_track,
// Liked Songs → the collection context at that track (the first loaded one
// for the action bar's Play, a random one shuffled), pause/resume → toggle
// unless blocked.
// Starting playback closes the panel; pause/resume does not. (The panel has
// no Play/Shuffle of its own: the page's own controls are the way to play.)
// A play of what is already loaded and paused
// (a signed-in page shows it as "Play") resumes instead of restarting, and a
// Liked Songs start still waiting for its list never lands over a newer one.
const uri = (i) => `spotify:track:AuditTrack${i}`;
const COLLECTION = "spotify:user:audit:collection";

export default async function ({ page, assert, open, calls, clearCalls, snapshot, wait, fixture }) {
  const panel = page.locator(".spotify-panel");
  const overlay = () => page.evaluate(() => window.audit.ui.getState().overlay?.kind ?? null);
  const openPage = async (ref) => {
    await open({ kind: "spotify", page: ref });
    await panel.waitFor();
    await page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "show_spotify_view"));
    await clearCalls();
  };
  const emitPlay = (payload) => page.evaluate((p) => window.audit.emit("spotify-view://play", p), payload);
  const waitFor = (cmd) => page.waitForFunction((cmd) => window.audit.calls.some((c) => c.cmd === cmd), cmd);
  const closed = async (label) => {
    await panel.waitFor({ state: "detached" });
    assert.equal(await overlay(), null, `${label}: back on the canvas`);
  };
  // The liked list the session plays is the peek drawer's (loaded at boot).
  await page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "get_saved_tracks"));
  const album = { kind: "album", id: "AuditAlbum", name: "Synthetic Album" };

  // A row of an album/playlist: that track, in its context.
  await openPage(album);
  await emitPlay({ action: "context", context: "spotify:album:AuditAlbum", track: uri(3), shuffle: false });
  await waitFor("play_context_track");
  assert.deepEqual((await calls("play_context_track"))[0].args, { contextUri: "spotify:album:AuditAlbum", trackUri: uri(3) });
  await closed("context track");

  // The page's shuffle button: shuffle on, then the context.
  await openPage(album);
  await emitPlay({ action: "context", context: "spotify:playlist:AuditPlaylist", track: null, shuffle: true });
  await waitFor("play_context");
  assert.equal((await calls("play_context"))[0].args.contextUri, "spotify:playlist:AuditPlaylist");
  assert.deepEqual((await calls("set_shuffle")).map((c) => c.args.enabled), [true]);
  await closed("shuffled context");

  // A plain context (an artist's play button), over a paused album session
  // (an artist's own paused session resumes, see below).
  await snapshot({ context: { uri: "spotify:album:AuditAlbum", type: "album" } });
  await openPage({ kind: "artist", id: "ArtistFirst", name: "First Artist" });
  await emitPlay({ action: "context", context: "spotify:artist:ArtistFirst", track: null, shuffle: false });
  await waitFor("play_context");
  const ctx = (await calls("play_context"))[0].args;
  assert.equal(ctx.contextUri, "spotify:artist:ArtistFirst");
  assert.equal(ctx.offsetPosition, undefined);
  assert.equal((await calls("set_shuffle")).length, 0);
  await closed("context");

  // A lone track (a search result, a Popular row) or episode.
  await openPage({ kind: "search" });
  await emitPlay({ action: "track", track: uri(7) });
  await waitFor("play_track");
  assert.deepEqual((await calls("play_track")).map((c) => c.args), [{ uri: uri(7) }]);
  await closed("track");
  await openPage({ kind: "search" });
  await emitPlay({ action: "track", track: "spotify:episode:AuditEpisode" });
  await waitFor("play_track");
  assert.deepEqual((await calls("play_track"))[0].args, { uri: "spotify:episode:AuditEpisode" });
  await closed("episode");

  // Liked Songs at a loaded track: the collection from there, then
  // Spotify's shuffle off.
  const likedStart = async () => (await calls("play_context_track"))[0].args;
  await openPage({ kind: "liked" });
  await emitPlay({ action: "liked", track: uri(5), shuffle: false });
  await waitFor("set_shuffle");
  assert.deepEqual(await likedStart(), { contextUri: COLLECTION, trackUri: uri(5) });
  assert.deepEqual((await calls("set_shuffle")).map((c) => c.args.enabled), [false]);
  await closed("liked track");
  // ...from the top (the first loaded track).
  await openPage({ kind: "liked" });
  await emitPlay({ action: "liked", track: null, shuffle: false });
  await waitFor("play_context_track");
  assert.deepEqual(await likedStart(), { contextUri: COLLECTION, trackUri: uri(0) });
  await closed("liked top");
  // ...a track outside the loaded list: the collection holds it too.
  await openPage({ kind: "liked" });
  await emitPlay({ action: "liked", track: "spotify:track:BeyondDepth", shuffle: false });
  await waitFor("play_context_track");
  assert.deepEqual(await likedStart(), { contextUri: COLLECTION, trackUri: "spotify:track:BeyondDepth" });
  await closed("liked outside");

  // Pause/resume: toggles what's playing and leaves the page open.
  await openPage(album);
  await emitPlay({ action: "toggle" });
  await waitFor("resume");
  await snapshot({ is_playing: true });
  await page.evaluate(() => window.audit.player.setState({ overrides: null }));
  await emitPlay({ action: "toggle" });
  await waitFor("pause");
  assert.equal(await overlay(), "spotify", "toggle keeps the page open");
  // ...unless Spotify disallows it.
  await page.evaluate(() => window.audit.player.setState({ overrides: null }));
  await snapshot({ is_playing: true, disallows: { pausing: true } });
  await clearCalls();
  await emitPlay({ action: "toggle" });
  await wait(200);
  assert.equal((await calls("pause")).length + (await calls("resume")).length, 0, "blocked toggle does nothing");
  await snapshot({ is_playing: false, disallows: null });
  await page.evaluate(() => window.audit.ui.getState().closeOverlay());
  await panel.waitFor({ state: "detached" });

  // The page's shuffle on Liked Songs: the collection from a loaded track,
  // with a freshly dealt Spotify shuffle (liked-shuffle covers the draw).
  await openPage({ kind: "liked" });
  await emitPlay({ action: "liked", track: null, shuffle: true });
  await page.waitForFunction(() => window.audit.calls.filter((c) => c.cmd === "set_shuffle").length === 2);
  assert.equal((await likedStart()).contextUri, COLLECTION);
  assert.deepEqual((await calls("set_shuffle")).map((c) => c.args.enabled), [false, true]);
  await closed("liked shuffle");

  // Liked Songs with nothing loaded yet: the start waits for the list...
  await fixture({ delays: { get_saved_tracks: 700 } });
  await page.evaluate(() => window.audit.ui.getState().setLikedDepth(2000));
  await openPage({ kind: "liked" });
  await emitPlay({ action: "liked", track: null, shuffle: false });
  await closed("cold liked");
  await waitFor("play_context_track");
  assert.deepEqual(await likedStart(), { contextUri: COLLECTION, trackUri: uri(0) }, "a cold liked start lands");
  // ...and anything started while it waits wins: the late list is dropped.
  await page.evaluate(() => window.audit.ui.getState().setLikedDepth(1000));
  await openPage({ kind: "liked" });
  await emitPlay({ action: "liked", track: null, shuffle: false });
  await closed("cold liked, superseded");
  await openPage(album);
  await emitPlay({ action: "context", context: "spotify:album:AuditAlbum", track: uri(2), shuffle: false });
  await waitFor("play_context_track");
  await wait(1100);
  const starts = (await calls("play_context_track")).map((c) => c.args.contextUri);
  assert.deepEqual(starts, ["spotify:album:AuditAlbum"], "the superseded liked start never landed");
  await closed("newer start");
  await fixture({ delays: { get_saved_tracks: 0 } });

  // Paused on track 3 of the album. The page shows its controls as "Play":
  // the action-bar Play (no track) and the current row both mean resume,
  // and the page stays open.
  const pausedOn = (i, contextUri, extra = {}) =>
    page.evaluate(({ i, contextUri, extra }) => {
      const a = window.audit;
      a.player.setState({ overrides: null });
      a.snapshot({ is_playing: false, item: a.tracks[i], context: contextUri && { uri: contextUri, context_type: null }, ...extra });
    }, { i, contextUri, extra });
  const resumes = async (play, label) => {
    await clearCalls();
    await emitPlay(play);
    await waitFor("resume");
    for (const cmd of ["play_context", "play_context_track", "play_track"]) {
      assert.equal((await calls(cmd)).length, 0, `${label}: no fresh start (${cmd})`);
    }
    assert.equal(await overlay(), "spotify", `${label}: the page stays open`);
  };
  await openPage(album);
  await pausedOn(3, "spotify:album:AuditAlbum");
  await resumes({ action: "context", context: "spotify:album:AuditAlbum", track: null, shuffle: false }, "action-bar play");
  await pausedOn(3, "spotify:album:AuditAlbum");
  await resumes({ action: "context", context: "spotify:album:AuditAlbum", track: uri(3), shuffle: false }, "current row");
  // Liked Songs reported as the user's collection.
  await pausedOn(3, "spotify:user:audit:collection");
  await resumes({ action: "liked", track: uri(3), shuffle: false }, "liked current row");
  await pausedOn(3, "spotify:user:audit:collection");
  await resumes({ action: "liked", track: null, shuffle: false }, "liked action-bar play");
  // A paused artist context comes back as none: the paused track being that
  // artist's is the sign. And the paused track's own lone-track row.
  await pausedOn(3, null);
  await resumes({ action: "context", context: "spotify:artist:ArtistFirst", track: null, shuffle: false }, "artist action-bar play");
  await pausedOn(3, "spotify:album:AuditAlbum");
  await resumes({ action: "track", track: uri(3) }, "the paused track's row");
  // ...but a featured artist's page starts that artist (the paused track,
  // with no context, could be a lone one).
  await pausedOn(3, null);
  await clearCalls();
  await emitPlay({ action: "context", context: "spotify:artist:ArtistSecond", track: null, shuffle: false });
  await waitFor("play_context");
  assert.equal((await calls("resume")).length, 0, "a featured artist's Play is a fresh start");
  await closed("featured artist");
  await openPage(album);
  // ...but its shuffle is a fresh start.
  await pausedOn(3, "spotify:user:audit:collection");
  await clearCalls();
  await emitPlay({ action: "liked", track: null, shuffle: true });
  await waitFor("play_context_track");
  assert.equal((await calls("resume")).length, 0, "a liked shuffle never resumes");
  await closed("liked shuffle while paused");
  await openPage(album);
  // Resuming is refused: nothing happens, rather than a restart.
  await pausedOn(3, "spotify:album:AuditAlbum", { disallows: { resuming: true } });
  await clearCalls();
  await emitPlay({ action: "context", context: "spotify:album:AuditAlbum", track: null, shuffle: false });
  await wait(200);
  for (const cmd of ["resume", "play_context", "play_context_track"]) {
    assert.equal((await calls(cmd)).length, 0, `refused resume: no ${cmd}`);
  }
  // Anything else is a fresh start: another row of the paused album...
  await pausedOn(3, "spotify:album:AuditAlbum");
  await clearCalls();
  await emitPlay({ action: "context", context: "spotify:album:AuditAlbum", track: uri(4), shuffle: false });
  await waitFor("play_context_track");
  assert.equal((await calls("resume")).length, 0);
  await closed("another row");
  // ...another context...
  await openPage(album);
  await pausedOn(3, "spotify:album:AuditAlbum");
  await emitPlay({ action: "context", context: "spotify:playlist:AuditPlaylist", track: null, shuffle: false });
  await waitFor("play_context");
  assert.equal((await calls("resume")).length, 0);
  await closed("another context");
  // ...a shuffle of the paused context...
  await openPage(album);
  await pausedOn(3, "spotify:album:AuditAlbum");
  await emitPlay({ action: "context", context: "spotify:album:AuditAlbum", track: null, shuffle: true });
  await waitFor("play_context");
  assert.deepEqual((await calls("set_shuffle")).map((c) => c.args.enabled), [true]);
  await closed("shuffle");
  // ...and the same context while it is playing.
  await openPage(album);
  await pausedOn(3, "spotify:album:AuditAlbum", { is_playing: true });
  await emitPlay({ action: "context", context: "spotify:album:AuditAlbum", track: null, shuffle: false });
  await waitFor("play_context");
  assert.equal((await calls("resume")).length, 0);
  await closed("playing context");

  // No live session (Spotify retired it): a start names a device — without
  // one the desktop client answers 404 NO_ACTIVE_DEVICE.
  await openPage(album);
  await page.evaluate(() => window.audit.player.getState().applySnapshot({ state: null, authorized: true }));
  await clearCalls();
  await emitPlay({ action: "context", context: "spotify:album:AuditAlbum", track: uri(5), shuffle: false });
  await waitFor("play_context_track");
  assert.equal((await calls("play_context_track"))[0].args.deviceId, "device1", "a start with no live session names the device");
  await closed("no live device");
}
