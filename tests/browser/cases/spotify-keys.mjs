// Keys and mouse buttons used inside the embedded page, which owns the input
// once clicked, so the app's own handlers never see them: the page hands
// them over as events. Back (the mouse's back button or Alt+← once the page
// has nothing of its own to go back to) and forward are Strata's overlay
// history; Ctrl+K toggles the search page exactly like the app's Ctrl+K.
export default async function ({ page, assert, open, calls, clearCalls, shot }) {
  const panel = page.locator(".spotify-panel");
  /** The panel for the page named `name` (its accessible name). */
  const titled = (name) => page.locator(`.spotify-panel[aria-label="${name}"]`).waitFor();
  const emit = (event) => page.evaluate((e) => window.audit.emit(e), event);
  const overlay = () => page.evaluate(() => window.audit.ui.getState().overlay);
  const waitFor = (cmd) => page.waitForFunction((cmd) => window.audit.calls.some((c) => c.cmd === cmd), cmd);

  // Library → playlist page; back from inside the page = the library, intact.
  await open("library");
  await page.locator(".lib-tile", { hasText: "Synthetic Private Playlist" }).click();
  await titled("Synthetic Private Playlist");
  await clearCalls();
  await emit("spotify-view://back");
  await page.locator('.lib-panel[aria-label="Library"]').waitFor();
  await panel.waitFor({ state: "detached" });
  await waitFor("hide_spotify_view");
  assert.equal(await page.locator(".lib-tile", { hasText: "Synthetic Private Playlist" }).count(), 1, "grid intact");
  await page.evaluate(() => window.audit.ui.getState().closeOverlay());

  // Artist page, then an album page: back from the album's page = the
  // artist's, and forward from there = the album's again.
  await open({ kind: "spotify", page: { kind: "artist", id: "ArtistFirst", name: "First Artist" } });
  await titled("First Artist");
  await open({ kind: "spotify", page: { kind: "album", id: "AuditAlbum", name: "Synthetic Album" } });
  await titled("Synthetic Album");
  await clearCalls();
  await emit("spotify-view://back");
  await titled("First Artist");
  await waitFor("show_spotify_view");
  assert.deepEqual((await calls("show_spotify_view")).at(-1).args.page, { kind: "artist", id: "ArtistFirst" });
  await clearCalls();
  await emit("spotify-view://forward");
  await titled("Synthetic Album");
  await waitFor("show_spotify_view");
  assert.deepEqual((await calls("show_spotify_view")).at(-1).args.page, { kind: "album", id: "AuditAlbum" });

  // Ctrl+K inside the album's page: the search page, opened blank...
  await page.evaluate(() => window.audit.ui.getState().setSearchQuery("stale"));
  await clearCalls();
  await emit("spotify-view://search");
  await titled("Search");
  await waitFor("show_spotify_view");
  assert.deepEqual((await calls("show_spotify_view")).at(-1).args.page, { kind: "search", query: "" }, "a fresh search starts blank");
  await shot("search");
  // ...and Ctrl+K inside the search page closes it.
  await clearCalls();
  await emit("spotify-view://search");
  await panel.waitFor({ state: "detached" });
  await waitFor("hide_spotify_view");
  assert.equal(await overlay(), null);
}
