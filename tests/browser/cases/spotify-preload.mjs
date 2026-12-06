// Preloading the Spotify page view (SpotifyView.tsx useSpotifyPreload): once
// the playing track's lyrics have settled and it has stayed a moment, the
// hidden view is asked for the track's album, then its first artist, at the
// exact rect the panel will show it at. Never while a page is open (closing
// one asks again), not for a track skipped within the delay, not before the
// lyrics are in, not for an episode; a minimized window lets the view go.
// The view itself (hidden, suspended) is native: spotify_view.rs and
// scripts/probe-spotify-view.mjs.

const DELAY = 2500; // PRELOAD_DELAY_MS

export default async function ({ page, assert, wait, calls, clearCalls, open, close }) {
  const preloads = () => calls("preload_spotify_view");
  const pagesOf = (call) => call.args.pages.map((p) => `${p.kind}:${p.id}`).join(" ");
  /** Wait for the n-th preload call (1-based), up to `ms`. */
  async function nthPreload(n, ms = DELAY + 3000) {
    await page.waitForFunction(
      (n) => window.audit.calls.filter((c) => c.cmd === "preload_spotify_view").length >= n,
      n,
      { timeout: ms },
    );
    return (await preloads())[n - 1];
  }
  /** A track on its own album and artist (the fixture's all share one). */
  const play = (id, extra = {}) =>
    page.evaluate(([id, extra]) => {
      const base = window.audit.tracks[1];
      window.audit.snapshot({
        is_playing: true,
        item: {
          ...base,
          id,
          uri: `spotify:track:${id}`,
          name: `Song ${id}`,
          album: { ...base.album, id: `Album${id}`, name: `Album ${id}` },
          artists: [{ id: `Artist${id}`, name: `Artist ${id}` }, { id: "Feature", name: "Feature" }],
          ...extra,
        },
      });
    }, [id, extra]);

  // Booted on the fixture's track: once its lyrics are in, after the delay.
  await page.locator(".lyric-line").first().waitFor();
  const first = await nthPreload(1);
  assert.equal(pagesOf(first), "album:AuditAlbum artist:ArtistFirst", "the album, then the first artist");
  await wait(DELAY + 500);
  assert.equal((await preloads()).length, 1, "asked once per track");

  // The preload rect is the rect the panel shows the page at.
  await open({ kind: "spotify", page: { kind: "album", id: "AuditAlbum", name: "Synthetic Album" } });
  await page.locator(".spotify-panel").waitFor();
  await page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "show_spotify_view"));
  const shown = (await calls("show_spotify_view")).at(-1).args.rect;
  assert.deepEqual(first.args.rect, shown, "preloaded at the shown rect");

  // While a page is open: nothing, however long.
  await clearCalls();
  await play("Open1");
  await wait(DELAY + 1500);
  assert.equal((await preloads()).length, 0, "no preload while a page is open");
  // Closed: asked again (the user may have browsed anywhere), for what plays now.
  await close();
  await page.locator(".spotify-panel").waitFor({ state: "detached" });
  assert.equal(pagesOf(await nthPreload(1)), "album:AlbumOpen1 artist:ArtistOpen1", "asked again on closing");

  // Skipped within the delay: only the track that stays is preloaded.
  await clearCalls();
  await play("Skip1");
  await wait(800);
  await play("Skip2");
  await wait(800);
  await play("Stay");
  const stayed = await nthPreload(1);
  assert.equal(pagesOf(stayed), "album:AlbumStay artist:ArtistStay", "only the track that stayed");
  await wait(DELAY);
  assert.equal((await preloads()).length, 1, "the skipped tracks were never asked for");

  // Lyrics still loading: nothing until they settle (then the delay).
  await clearCalls();
  await page.evaluate(() => window.audit.set({ delays: { get_lyrics: 4000 } }));
  await play("SlowLyrics");
  await wait(DELAY + 1000);
  assert.equal((await preloads()).length, 0, "not before the lyrics are in");
  assert.equal(pagesOf(await nthPreload(1, 4000 + DELAY + 3000)), "album:AlbumSlowLyrics artist:ArtistSlowLyrics");
  await page.evaluate(() => window.audit.set({ delays: {} }));

  // An episode: nothing.
  await clearCalls();
  await play("Episode", { uri: "spotify:episode:Episode" });
  await wait(DELAY + 1500);
  assert.equal((await preloads()).length, 0, "an episode is never preloaded");

  // Minimized (hidden): the view is let go; shown again, asked again.
  await clearCalls();
  await play("Hidden");
  await nthPreload(1);
  const setHidden = (on) =>
    page.evaluate((on) => {
      Object.defineProperty(document, "hidden", { configurable: true, get: () => on });
      document.dispatchEvent(new Event("visibilitychange"));
    }, on);
  await setHidden(true);
  await page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "release_spotify_view"));
  await clearCalls();
  await play("WhileHidden");
  await wait(DELAY + 1500);
  assert.equal((await preloads()).length, 0, "no preload while the window is hidden");
  await setHidden(false);
  assert.equal(pagesOf(await nthPreload(1)), "album:AlbumWhileHidden artist:ArtistWhileHidden", "asked once shown again");
}
