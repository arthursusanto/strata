// Liked Songs plays as Spotify's own collection context
// (`spotify:user:<id>:collection`): the page's rows, its Play and its shuffle.
const uri = (i) => `spotify:track:AuditTrack${i}`;
const COLLECTION = "spotify:user:audit:collection";
const REPORTED = "spotify:playlist:AuditLiked";

export default async function ({ page, assert, open, close, calls, clearCalls, boot }) {
  const panel = page.locator(".spotify-panel");
  const sent = (cmd, n = 1) => page.waitForFunction(({ cmd, n }) => window.audit.calls.filter((c) => c.cmd === cmd).length >= n, { cmd, n });
  const openLiked = async () => {
    await open({ kind: "spotify", page: { kind: "liked" } });
    await panel.waitFor();
    await sent("show_spotify_view");
    await clearCalls();
  };
  const emitLiked = (track, shuffle = false) =>
    page.evaluate((p) => window.audit.emit("spotify-view://play", { action: "liked", ...p }), { track, shuffle });
  const starts = async () => (await calls("play_context_track")).map((c) => c.args);
  const shuffles = async () => (await calls("set_shuffle")).map((c) => c.args.enabled);

  // The list the page's Play and shuffle draw from is the peek drawer's.
  await sent("get_saved_tracks");
  await page.evaluate((reported) => window.audit.set({ reportedContext: reported }), REPORTED);

  // Spotify keeps a shuffle state per context, so it is set after the start.
  await openLiked();
  await emitLiked(uri(10));
  await sent("set_shuffle");
  assert.deepEqual(await starts(), [{ contextUri: COLLECTION, trackUri: uri(10) }]);
  assert.deepEqual(await shuffles(), [false]);
  const order = await page.evaluate(() => window.audit.calls.map((c) => c.cmd));
  assert.ok(order.indexOf("play_context_track") < order.indexOf("set_shuffle"), order.join(","));
  await panel.waitFor({ state: "detached" });

  await openLiked();
  await emitLiked("spotify:track:BeyondDepth");
  await sent("play_context_track");
  assert.deepEqual(await starts(), [{ contextUri: COLLECTION, trackUri: "spotify:track:BeyondDepth" }]);
  await panel.waitFor({ state: "detached" });

  await openLiked();
  await emitLiked(null);
  await sent("play_context_track");
  assert.deepEqual(await starts(), [{ contextUri: COLLECTION, trackUri: uri(0) }]);
  await panel.waitFor({ state: "detached" });

  // Shuffle goes off and on again so Spotify deals a fresh order (switching
  // on a shuffle that is already on keeps its old one).
  for (const [random, first] of [[0, uri(0)], [0xffffffff, uri(74)]]) {
    await openLiked();
    // Pinned only around the draw: the event mock takes its listener ids
    // from the same function, and pinned ones collide.
    await page.evaluate((random) => {
      window.realRandomValues ??= crypto.getRandomValues.bind(crypto);
      crypto.getRandomValues = (a) => { a[0] = random; return a; };
    }, random);
    await emitLiked(null, true);
    await sent("set_shuffle", 2);
    await page.evaluate(() => { crypto.getRandomValues = window.realRandomValues; });
    assert.deepEqual(await starts(), [{ contextUri: COLLECTION, trackUri: first }]);
    assert.deepEqual(await shuffles(), [false, true], "a fresh Spotify shuffle");
    await panel.waitFor({ state: "detached" });
  }

  const pausedInLiked = (i) =>
    page.evaluate(({ i, reported }) => {
      const a = window.audit;
      a.player.setState({ overrides: null });
      a.snapshot({ is_playing: false, progress_ms: 133000, item: a.tracks[i], context: { uri: reported, context_type: "playlist" } });
    }, { i, reported: REPORTED });
  await pausedInLiked(3);
  await openLiked();
  await emitLiked(null);
  await sent("resume");
  assert.deepEqual(await starts(), [], "resumed, not restarted");
  await close();
  await panel.waitFor({ state: "detached" });

  await page.evaluate(() => window.audit.ui.getState().setPeekOpen(true));
  const row = page.locator(".peek__row").nth(5);
  await row.waitFor();
  await clearCalls();
  await row.dblclick();
  await sent("play_context_track");
  assert.deepEqual(await starts(), [{ contextUri: COLLECTION, trackUri: uri(5) }]);

  await boot();
  await pausedInLiked(37);
  await openLiked();
  await emitLiked(null);
  await sent("resume");
  await pausedInLiked(37);
  await emitLiked(uri(37));
  await sent("resume", 2);
  assert.deepEqual(await starts(), [], "not restarted after a restart");
}
