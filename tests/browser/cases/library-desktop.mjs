// The Library button opens Spotify's own library from Strata's desktop client
// (desktop_view.js), and Strata's own library when that client isn't there
// (the backend refuses the library page). Resting on the Library button
// warms it; a play started from the library returns to the
// canvas.
export default async function ({ page, assert, calls, clearCalls }) {
  const library = page.getByRole("button", { name: "Library" });
  const spotifyPanel = page.locator(".spotify-panel");
  const strataLibrary = page.locator('.lib-panel[aria-label="Library"]');

  // No desktop client: Strata's own library takes the panel's place.
  await clearCalls();
  await library.click();
  await strataLibrary.waitFor();
  assert.deepEqual((await calls("show_spotify_view")).map((c) => c.args.page), [{ kind: "library" }], "asked for Spotify's library first");
  assert.equal(await spotifyPanel.count(), 0, "no empty Spotify panel left behind");
  await page.keyboard.press("Escape");
  await strataLibrary.waitFor({ state: "detached" });

  // With it: Spotify's library, in the page panel.
  await page.mouse.move(0, 0);
  await page.evaluate(() => window.audit.set({ desktopLibrary: true }));
  await clearCalls();
  await library.hover();
  await page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "warm_spotify_view"));
  assert.deepEqual((await calls("warm_spotify_view")).map((c) => c.args.page), [{ kind: "library" }], "hover warms the library");
  await library.click();
  await spotifyPanel.waitFor();
  assert.equal(await spotifyPanel.getAttribute("aria-label"), "Your Library");
  assert.equal(await strataLibrary.count(), 0);

  // A play from the library (its own play buttons) returns to the canvas.
  await clearCalls();
  await page.evaluate(() => window.audit.emit("spotify-view://played", { path: "", row: false, uri: null, library: true }));
  await spotifyPanel.waitFor({ state: "detached" });
  await page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "hide_spotify_view"));

  // The Search button warms on the press, not on a hover: a hover would
  // route the hidden client off the playing track's preloaded artist page.
  await page.mouse.move(0, 0);
  await clearCalls();
  await page.getByRole("button", { name: "Search" }).hover();
  await page.waitForTimeout(300);
  assert.ok(!(await calls("warm_spotify_view")).some((c) => c.args.page.kind === "search"), "no search warm on hover");
  // ...only when pressed.
  await page.mouse.down();
  await page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "warm_spotify_view" && c.args.page.kind === "search"));
  await page.mouse.up();
  await page.locator(".spotify-panel").waitFor();
  await page.keyboard.press("Escape");
  await page.locator(".spotify-panel").waitFor({ state: "detached" });
  await page.evaluate(() => window.audit.set({ desktopLibrary: false }));
}
