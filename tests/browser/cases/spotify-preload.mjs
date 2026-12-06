// Preloading the Spotify page view: once the playing track's lyrics are in
// and it has stayed a moment, the hidden view is asked for the track's
// album, then its first artist.

const DELAY = 2500; // how long a track stays before it is preloaded

export default async function ({ page, assert, wait, calls, clearCalls, open, close }) {
  const preloads = () => calls("preload_spotify_view");
  const pagesOf = (call) => call.args.pages.map((p) => `${p.kind}:${p.id}`).join(" ");
  const nextPreload = async () => {
    await page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "preload_spotify_view"), null, { timeout: DELAY + 3000 });
    return (await preloads())[0];
  };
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

  await page.locator(".lyric-line").first().waitFor();
  const first = await nextPreload();
  assert.equal(pagesOf(first), "album:AuditAlbum artist:ArtistFirst", "the album, then the first artist");

  await open({ kind: "spotify", page: { kind: "album", id: "AuditAlbum", name: "Synthetic Album" } });
  await page.locator(".spotify-panel").waitFor();
  await page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "show_spotify_view"));
  const shown = (await calls("show_spotify_view")).at(-1).args.rect;
  assert.deepEqual(first.args.rect, shown, "preloaded at the shown rect");

  await clearCalls();
  await play("Open1");
  await wait(DELAY + 300);
  assert.equal((await preloads()).length, 0, "a preload while a page is open");
  await close();
  await page.locator(".spotify-panel").waitFor({ state: "detached" });
  assert.equal(pagesOf(await nextPreload()), "album:AlbumOpen1 artist:ArtistOpen1", "asked again on closing");

  const setHidden = (on) =>
    page.evaluate((on) => {
      Object.defineProperty(document, "hidden", { configurable: true, get: () => on });
      document.dispatchEvent(new Event("visibilitychange"));
    }, on);
  await setHidden(true);
  await page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "release_spotify_view"));
  await clearCalls();
  await play("WhileHidden");
  await wait(DELAY + 300);
  assert.equal((await preloads()).length, 0, "a preload while the window is hidden");
  await setHidden(false);
  assert.equal(pagesOf(await nextPreload()), "album:AlbumWhileHidden artist:ArtistWhileHidden", "asked once shown again");
}
