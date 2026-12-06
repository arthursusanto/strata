// Play controls inside the page arrive as `spotify-view://play` and are
// played by Strata. Starting playback closes the panel; pause/resume does not.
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

  await openPage(album);
  await emitPlay({ action: "context", context: "spotify:album:AuditAlbum", track: uri(3), shuffle: false });
  await waitFor("play_context_track");
  assert.deepEqual((await calls("play_context_track"))[0].args, { contextUri: "spotify:album:AuditAlbum", trackUri: uri(3) });
  await closed("context track");

  await openPage(album);
  await emitPlay({ action: "context", context: "spotify:playlist:AuditPlaylist", track: null, shuffle: true });
  await waitFor("play_context");
  assert.equal((await calls("play_context"))[0].args.contextUri, "spotify:playlist:AuditPlaylist");
  assert.deepEqual((await calls("set_shuffle")).map((c) => c.args.enabled), [true]);
  await closed("shuffled context");

  await snapshot({ context: { uri: "spotify:album:AuditAlbum", type: "album" } });
  await openPage({ kind: "artist", id: "ArtistFirst", name: "First Artist" });
  await emitPlay({ action: "context", context: "spotify:artist:ArtistFirst", track: null, shuffle: false });
  await waitFor("play_context");
  const ctx = (await calls("play_context"))[0].args;
  assert.equal(ctx.contextUri, "spotify:artist:ArtistFirst");
  assert.equal(ctx.offsetPosition, undefined);
  assert.equal((await calls("set_shuffle")).length, 0);
  await closed("context");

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

  const likedStart = async () => (await calls("play_context_track"))[0].args;

  await openPage(album);
  await emitPlay({ action: "toggle" });
  await waitFor("resume");
  await snapshot({ is_playing: true });
  await page.evaluate(() => window.audit.player.setState({ overrides: null }));
  await emitPlay({ action: "toggle" });
  await waitFor("pause");
  assert.equal(await overlay(), "spotify", "toggle keeps the page open");
  await page.evaluate(() => window.audit.player.setState({ overrides: null }));
  await snapshot({ is_playing: true, disallows: { pausing: true } });
  await clearCalls();
  await emitPlay({ action: "toggle" });
  await wait(200);
  assert.equal((await calls("pause")).length + (await calls("resume")).length, 0, "blocked toggle does nothing");
  await snapshot({ is_playing: false, disallows: null });
  await page.evaluate(() => window.audit.ui.getState().closeOverlay());
  await panel.waitFor({ state: "detached" });

  await fixture({ delays: { get_saved_tracks: 400 } });
  await page.evaluate(() => window.audit.ui.getState().setLikedDepth(2000));
  await openPage({ kind: "liked" });
  await emitPlay({ action: "liked", track: null, shuffle: false });
  await closed("cold liked");
  await waitFor("play_context_track");
  assert.deepEqual(await likedStart(), { contextUri: COLLECTION, trackUri: uri(0) }, "a cold liked start lands");
  await page.evaluate(() => window.audit.ui.getState().setLikedDepth(1000));
  await openPage({ kind: "liked" });
  await emitPlay({ action: "liked", track: null, shuffle: false });
  await closed("cold liked, superseded");
  await openPage(album);
  await emitPlay({ action: "context", context: "spotify:album:AuditAlbum", track: uri(2), shuffle: false });
  await waitFor("play_context_track");
  await wait(700); // the superseded start's list has arrived by now
  const starts = (await calls("play_context_track")).map((c) => c.args.contextUri);
  assert.deepEqual(starts, ["spotify:album:AuditAlbum"], "the superseded liked start never landed");
  await closed("newer start");
  await fixture({ delays: { get_saved_tracks: 0 } });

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
  await pausedOn(3, "spotify:user:audit:collection");
  await resumes({ action: "liked", track: uri(3), shuffle: false }, "liked current row");
  await pausedOn(3, "spotify:user:audit:collection");
  await resumes({ action: "liked", track: null, shuffle: false }, "liked action-bar play");
  // A paused artist context comes back as none: the paused track being that
  // artist's is the sign.
  await pausedOn(3, null);
  await resumes({ action: "context", context: "spotify:artist:ArtistFirst", track: null, shuffle: false }, "artist action-bar play");
  await pausedOn(3, "spotify:album:AuditAlbum");
  await resumes({ action: "track", track: uri(3) }, "the paused track's row");
  await pausedOn(3, null);
  await clearCalls();
  await emitPlay({ action: "context", context: "spotify:artist:ArtistSecond", track: null, shuffle: false });
  await waitFor("play_context");
  assert.equal((await calls("resume")).length, 0, "a featured artist's Play is a fresh start");
  await closed("featured artist");
  await openPage(album);
  await pausedOn(3, "spotify:user:audit:collection");
  await clearCalls();
  await emitPlay({ action: "liked", track: null, shuffle: true });
  await waitFor("play_context_track");
  assert.equal((await calls("resume")).length, 0, "a liked shuffle never resumes");
  await closed("liked shuffle while paused");
  await openPage(album);
  await pausedOn(3, "spotify:album:AuditAlbum", { disallows: { resuming: true } });
  await clearCalls();
  await emitPlay({ action: "context", context: "spotify:album:AuditAlbum", track: null, shuffle: false });
  await wait(200);
  for (const cmd of ["resume", "play_context", "play_context_track"]) {
    assert.equal((await calls(cmd)).length, 0, `refused resume: no ${cmd}`);
  }
  await pausedOn(3, "spotify:album:AuditAlbum");
  await clearCalls();
  await emitPlay({ action: "context", context: "spotify:album:AuditAlbum", track: uri(4), shuffle: false });
  await waitFor("play_context_track");
  assert.equal((await calls("resume")).length, 0);
  await closed("another row");
  await openPage(album);
  await pausedOn(3, "spotify:album:AuditAlbum");
  await emitPlay({ action: "context", context: "spotify:playlist:AuditPlaylist", track: null, shuffle: false });
  await waitFor("play_context");
  assert.equal((await calls("resume")).length, 0);
  await closed("another context");
  await openPage(album);
  await pausedOn(3, "spotify:album:AuditAlbum");
  await emitPlay({ action: "context", context: "spotify:album:AuditAlbum", track: null, shuffle: true });
  await waitFor("play_context");
  assert.deepEqual((await calls("set_shuffle")).map((c) => c.args.enabled), [true]);
  await closed("shuffle");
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
