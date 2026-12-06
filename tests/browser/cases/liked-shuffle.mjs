// B04: Liked Songs shuffle (the page's own shuffle button) is Spotify's own
// shuffle over the whole collection, starting at a uniformly random loaded
// track: the collection context starts there, then shuffle goes off and on
// again so Spotify deals a fresh order (switching on a shuffle that is
// already on keeps its old order).
const COLLECTION = "spotify:user:audit:collection";

export default async function ({ page, assert, open, calls, clearCalls, shot }) {
  const loaded = new Set(Array.from({ length: 75 }, (_, i) => `spotify:track:AuditTrack${i}`));
  // The list the first track is drawn from is the peek drawer's (loaded at boot).
  await page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "get_saved_tracks"));

  /** One shuffle from the page; `random` pins the draw (a Uint32), or null. */
  async function shuffle(random, label) {
    // Unpinned while the panel mounts: the event mock draws its listener ids
    // from the same function, and pinned ones collide (every event then
    // reaches the last listener registered).
    await page.evaluate(() => window.realRandomValues && (crypto.getRandomValues = window.realRandomValues));
    await open({ kind: "spotify", page: { kind: "liked" } });
    await page.locator(".spotify-panel").waitFor();
    await page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "show_spotify_view"));
    if (label === "first") await shot("liked");
    await page.evaluate((random) => {
      window.realRandomValues ??= crypto.getRandomValues.bind(crypto);
      crypto.getRandomValues = random == null ? window.realRandomValues : (a) => { a[0] = random; return a; };
    }, random);
    await clearCalls();
    await page.evaluate(() => window.audit.emit("spotify-view://play", { action: "liked", track: null, shuffle: true }));
    await page.waitForFunction(() => window.audit.calls.filter((c) => c.cmd === "set_shuffle").length === 2);
    const plays = await calls("play_context_track");
    assert.equal(plays.length, 1, label);
    assert.equal(plays[0].args.contextUri, COLLECTION, label);
    assert.deepEqual((await calls("set_shuffle")).map((c) => c.args.enabled), [false, true], `${label}: a fresh Spotify shuffle`);
    assert.equal(await page.locator(".spotify-panel").count(), 0, `${label}: closed after shuffle`);
    return plays[0].args.trackUri;
  }

  // Every loaded track can come first, the head and the tail alike.
  assert.equal(await shuffle(0, "first"), "spotify:track:AuditTrack0");
  assert.equal(await shuffle(0xffffffff, "last"), "spotify:track:AuditTrack74");
  // Unpinned draws land in the loaded list, and vary.
  const picks = [];
  for (let run = 0; run < 5; run++) picks.push(await shuffle(null, `run ${run}`));
  for (const u of picks) assert.ok(loaded.has(u), `unknown uri ${u}`);
  assert.ok(new Set(picks).size > 1, `five draws, one track: ${picks}`);
}
