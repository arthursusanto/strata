// Every entry point opens the right Spotify page: the now-playing title and
// album line (album), each artist name (artist), the top bar's search button
// and Ctrl+K (search, Ctrl+K toggling it), the library's Liked Songs /
// playlist / saved-album tiles (mouse back returning to the grid), and the
// peek drawer's "Go to album". The panel has no header — the page names
// itself — so the panel's accessible name is what's read here. The child
// webview never renders; the stage is a dark slot and the IPC calls are what
// is checked.
export default async function ({ page, assert, calls, clearCalls, shot }) {
  const panel = page.locator(".spotify-panel");
  const shownPages = async () => (await calls("show_spotify_view")).map((c) => c.args.page);
  /** Run `act`, then expect exactly one show of `expected`. */
  const opens = async (act, expected, label) => {
    await clearCalls();
    await act();
    await panel.waitFor();
    await page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "show_spotify_view"));
    assert.deepEqual(await shownPages(), [expected], label);
  };
  const named = async (name) => assert.equal(await panel.getAttribute("aria-label"), name);
  /** The page's ✕ (in-page) arrives as `spotify-view://close`. */
  const closePanel = async () => {
    await clearCalls();
    await page.evaluate(() => window.audit.emit("spotify-view://close"));
    await panel.waitFor({ state: "detached" });
    await page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "hide_spotify_view"));
  };

  // Now playing: title and album line → the album; artist names → each artist.
  await opens(() => page.locator(".art-col__title").click(), { kind: "album", id: "AuditAlbum" }, "title");
  await named("Synthetic Album");
  await shot("album");
  await closePanel();
  await opens(
    () => page.locator(".np-line:not(.np-line--artist)").click(),
    { kind: "album", id: "AuditAlbum" },
    "album line",
  );
  await closePanel();
  await opens(
    () => page.locator(".np-line--artist").getByRole("button", { name: "Second Artist" }).click(),
    { kind: "artist", id: "ArtistSecond" },
    "artist",
  );
  await named("Second Artist");
  await closePanel();

  // Search: the top bar button opens it blank (a stale query is dropped);
  // Ctrl+K toggles it.
  await page.evaluate(() => window.audit.ui.getState().setSearchQuery("stale"));
  await opens(() => page.getByRole("button", { name: "Search", exact: true }).click(), { kind: "search", query: "" }, "search button");
  await named("Search");
  await clearCalls();
  await page.keyboard.press("Control+k");
  await panel.waitFor({ state: "detached" });
  await page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "hide_spotify_view"));
  await opens(() => page.keyboard.press("Control+k"), { kind: "search", query: "" }, "Ctrl+K");
  await closePanel();

  // Library tiles open their pages, and mouse back returns to the grid.
  await page.evaluate(() => {
    const a = window.audit;
    a.albums.push({ id: "SavedAlbum1", uri: "spotify:album:SavedAlbum1", name: "Saved Synthetic Album", images: a.playlists[0].images, artists: [{ id: "ArtistFirst", name: "First Artist" }] });
  });
  const library = page.locator('.lib-panel[aria-label="Library"]');
  const fromLibrary = async (tile, expected, heading) => {
    await page.evaluate(() => window.audit.ui.getState().openOverlay({ kind: "library" }));
    await tile.waitFor();
    await opens(() => tile.click(), expected, heading);
    await named(heading);
    await clearCalls();
    await page.evaluate(() => window.dispatchEvent(new PointerEvent("pointerup", { button: 3 })));
    await library.waitFor();
    await panel.waitFor({ state: "detached" });
    await page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "hide_spotify_view"));
    await page.evaluate(() => window.audit.ui.getState().closeOverlay());
    await library.waitFor({ state: "detached" });
  };
  await fromLibrary(page.locator(".lib-liked"), { kind: "liked" }, "Liked Songs");
  await fromLibrary(
    page.locator(".lib-tile", { hasText: "Synthetic Private Playlist" }),
    { kind: "playlist", id: "AuditPlaylist" },
    "Synthetic Private Playlist",
  );
  await fromLibrary(
    page.locator(".lib-tile", { hasText: "Saved Synthetic Album" }),
    { kind: "album", id: "SavedAlbum1" },
    "Saved Synthetic Album",
  );

  // The peek drawer's row menu: "Go to album".
  await page.evaluate(() => window.audit.ui.getState().setPeekOpen(true));
  await page.locator(".peek__row-title").first().waitFor();
  await page.locator(".peek").evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
  await page.locator(".peek__row").nth(1).click({ button: "right" });
  await opens(
    () => page.getByRole("menuitem", { name: "Go to album" }).click(),
    { kind: "album", id: "AuditAlbum" },
    "peek Go to album",
  );
  await named("Synthetic Album");
  await closePanel();
}
