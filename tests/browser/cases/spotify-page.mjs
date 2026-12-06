// The panel around an embedded page: no header — the page names itself and
// carries its own close button and back — so what the panel owns is the
// page's lifecycle. The page's ✕ and ESC (both `spotify-view://close`) hide
// the view; history-back from a page returns to the library intact, forward
// returns to the page; a page that fails to open says so with a Retry.
export default async function ({ page, assert, open, calls, clearCalls, fixture, shot }) {
  const panel = page.locator(".spotify-panel");
  const waitFor = (cmd) => page.waitForFunction((cmd) => window.audit.calls.some((c) => c.cmd === cmd), cmd);

  // From the library grid to a playlist page.
  await open("library");
  await page.locator(".lib-tile", { hasText: "Synthetic Private Playlist" }).click();
  await panel.waitFor();
  await waitFor("show_spotify_view");
  assert.equal(await panel.getAttribute("aria-label"), "Synthetic Private Playlist");
  assert.deepEqual((await calls("show_spotify_view"))[0].args.page, { kind: "playlist", id: "AuditPlaylist" });

  // The page's close (✕ or ESC inside it) hides the view.
  await clearCalls();
  await page.evaluate(() => window.audit.emit("spotify-view://close"));
  await panel.waitFor({ state: "detached" });
  await waitFor("hide_spotify_view");
  assert.equal(await page.evaluate(() => window.audit.ui.getState().overlay), null);

  // History: library → playlist page → mouse back = the library, intact.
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
  // ...and mouse forward returns to the page.
  await clearCalls();
  await page.evaluate(() => window.dispatchEvent(new PointerEvent("pointerup", { button: 4 })));
  await panel.waitFor();
  await waitFor("show_spotify_view");
  assert.deepEqual((await calls("show_spotify_view"))[0].args.page, { kind: "playlist", id: "AuditPlaylist" });
  await page.evaluate(() => window.audit.ui.getState().closeOverlay());
  await panel.waitFor({ state: "detached" });

  // A view that can't open says so, and Retry asks again.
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
  assert.deepEqual((await calls("show_spotify_view"))[0].args.page, { kind: "album", id: "AuditAlbum" });
}
