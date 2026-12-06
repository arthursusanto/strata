// The panel around an embedded page owns the page's lifecycle: close, back
// and forward, Ctrl+K, and a page that fails to open.
export default async function ({ page, assert, open, calls, clearCalls, fixture, snapshot, shot }) {
  const panel = page.locator(".spotify-panel");
  const waitFor = (cmd) => page.waitForFunction((cmd) => window.audit.calls.some((c) => c.cmd === cmd), cmd);
  const titled = (name) => page.locator(`.spotify-panel[aria-label="${name}"]`).waitFor();
  const emit = (event) => page.evaluate((e) => window.audit.emit(e), event);
  const lastShown = async () => (await calls("show_spotify_view")).at(-1).args.page;

  await open("library");
  await page.locator(".lib-tile", { hasText: "Synthetic Private Playlist" }).click();
  await titled("Synthetic Private Playlist");
  await waitFor("show_spotify_view");
  assert.deepEqual(await lastShown(), { kind: "playlist", id: "AuditPlaylist" });

  await clearCalls();
  await emit("spotify-view://close");
  await panel.waitFor({ state: "detached" });
  await waitFor("hide_spotify_view");
  assert.equal(await page.evaluate(() => window.audit.ui.getState().overlay), null);

  await open("library");
  await page.locator(".lib-tile", { hasText: "Synthetic Private Playlist" }).click();
  await panel.waitFor();
  await clearCalls();
  await page.evaluate(() => window.dispatchEvent(new PointerEvent("pointerup", { button: 3 })));
  await page.locator('.lib-panel[aria-label="Library"]').waitFor();
  await panel.waitFor({ state: "detached" });
  await waitFor("hide_spotify_view");
  assert.equal(await page.locator(".lib-tile", { hasText: "Synthetic Private Playlist" }).count(), 1, "grid intact");
  assert.equal(await page.locator(".lib-liked").count(), 1);
  await clearCalls();
  await page.evaluate(() => window.dispatchEvent(new PointerEvent("pointerup", { button: 4 })));
  await panel.waitFor();
  await waitFor("show_spotify_view");
  assert.deepEqual(await lastShown(), { kind: "playlist", id: "AuditPlaylist" });
  await page.evaluate(() => window.audit.ui.getState().closeOverlay());
  await panel.waitFor({ state: "detached" });

  await open({ kind: "spotify", page: { kind: "artist", id: "ArtistFirst", name: "First Artist" } });
  await titled("First Artist");
  await open({ kind: "spotify", page: { kind: "album", id: "AuditAlbum", name: "Synthetic Album" } });
  await titled("Synthetic Album");
  await clearCalls();
  await emit("spotify-view://back");
  await titled("First Artist");
  await waitFor("show_spotify_view");
  assert.deepEqual(await lastShown(), { kind: "artist", id: "ArtistFirst" });
  await clearCalls();
  await emit("spotify-view://forward");
  await titled("Synthetic Album");
  await waitFor("show_spotify_view");
  assert.deepEqual(await lastShown(), { kind: "album", id: "AuditAlbum" });
  await page.evaluate(() => window.audit.ui.getState().setSearchQuery("stale"));
  await clearCalls();
  await emit("spotify-view://search");
  await titled("Search");
  await waitFor("show_spotify_view");
  assert.deepEqual(await lastShown(), { kind: "search", query: "" }, "a fresh search starts blank");
  await clearCalls();
  await emit("spotify-view://search");
  await panel.waitFor({ state: "detached" });
  await waitFor("hide_spotify_view");
  assert.equal(await page.evaluate(() => window.audit.ui.getState().overlay), null);

  await snapshot({ is_playing: true, progress_ms: 30000 });
  await open({ kind: "spotify", page: { kind: "album", id: "AuditAlbum", name: "Synthetic Album" } });
  await panel.waitFor();
  await snapshot({ is_playing: true, progress_ms: 90000 });
  await emit("spotify-view://close");
  await panel.waitFor({ state: "detached" });
  await page.waitForFunction(() => Number(document.querySelector('[aria-label="Playback position"]').getAttribute("aria-valuenow")) > 90000);
  await page.locator(".lyric-line--active", { hasText: "Synthetic lyric line 9" }).waitFor();
  await snapshot({ is_playing: false });

  await fixture({ fail: { show_spotify_view: true } });
  await open({ kind: "spotify", page: { kind: "album", id: "AuditAlbum", name: "Synthetic Album" } });
  const failed = panel.locator(".spotify-failed");
  await failed.waitFor();
  await shot("failed");
  await fixture({ fail: { show_spotify_view: false } });
  await clearCalls();
  await failed.getByRole("button", { name: "Retry" }).click();
  await failed.waitFor({ state: "detached" });
  await waitFor("show_spotify_view");
  assert.deepEqual(await lastShown(), { kind: "album", id: "AuditAlbum" });
}
