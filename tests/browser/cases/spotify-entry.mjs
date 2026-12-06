// Every entry point opens the right Spotify page. The child webview never
// renders; the IPC calls are what is checked.
export default async function ({ page, assert, calls, clearCalls, snapshot, shot }) {
  const panel = page.locator(".spotify-panel");
  const shownPages = async () => (await calls("show_spotify_view")).map((c) => c.args.page);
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
    async () => {
      await page.locator(".np-line:not(.np-line--artist)").focus();
      await page.keyboard.press("Enter");
    },
    { kind: "album", id: "AuditAlbum" },
    "album line, Enter",
  );
  assert.equal((await calls("resume")).length, 0, "Enter on a line reached the play shortcut");
  await closePanel();

  const track = await page.evaluate(() => window.audit.tracks[0]);
  await snapshot({
    item: {
      ...track,
      id: "EntryArtists",
      uri: "spotify:track:EntryArtists",
      artists: [{ id: "ArtistFirst", name: "First Artist" }, { id: null, name: "Idless Artist" }, { id: "ArtistSecond", name: "Second Artist" }],
    },
  });
  const artists = page.locator(".np-line--artist", { hasText: "Idless Artist" });
  await artists.waitFor();
  assert.equal(await artists.locator("button").count(), 2, "only artists with an id are controls");
  await opens(
    () => artists.getByRole("button", { name: "Second Artist" }).click(),
    { kind: "artist", id: "ArtistSecond" },
    "artist",
  );
  await named("Second Artist");
  await closePanel();
  await opens(
    async () => {
      await artists.getByRole("button", { name: "First Artist" }).focus();
      await page.keyboard.press("Tab");
      await page.keyboard.press("Enter");
    },
    { kind: "artist", id: "ArtistSecond" },
    "artist, Tab then Enter",
  );
  await closePanel();

  await page.evaluate(() => window.audit.ui.getState().setSearchQuery("stale"));
  await opens(() => page.getByRole("button", { name: "Search", exact: true }).click(), { kind: "search", query: "" }, "search button");
  await named("Search");
  await clearCalls();
  await page.keyboard.press("Control+k");
  await panel.waitFor({ state: "detached" });
  await page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "hide_spotify_view"));
  await opens(() => page.keyboard.press("Control+k"), { kind: "search", query: "" }, "Ctrl+K");
  await closePanel();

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
