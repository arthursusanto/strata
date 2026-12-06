// B20: keyboard-only walk — the library is a focused dialog whose tiles are
// buttons (Enter opens a tile's Spotify page, itself a focused dialog with no
// controls of its own: the page has them, and Tab never leaves it for the
// canvas behind), back returns to the library, and focus never leaves an
// open dialog for the canvas behind it.
export default async function ({ page, assert, open, close, calls, clearCalls, shot }) {
  await open("library");
  const panel = page.locator('.lib-panel[role="dialog"][aria-label="Library"]');
  await panel.waitFor();
  assert.equal(await panel.evaluate((el) => document.activeElement === el), true, "dialog took focus");

  // Tab from the dialog: close, DJ, Liked Songs.
  const liked = page.locator(".lib-liked");
  for (let i = 0; i < 3; i++) await page.keyboard.press("Tab");
  assert.equal(await liked.evaluate((el) => document.activeElement === el), true, "Liked Songs reached by Tab");
  assert.equal(await liked.evaluate((el) => el.matches(":focus-visible")), true, "focus ring shows");
  await shot("tile-focus");

  await clearCalls();
  await page.keyboard.press("Enter");
  const spotify = page.locator('.spotify-panel[role="dialog"][aria-label="Liked Songs"]');
  await spotify.waitFor();
  assert.equal(await spotify.evaluate((el) => document.activeElement === el), true, "page dialog took focus");
  await page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "show_spotify_view"));
  assert.deepEqual((await calls("show_spotify_view"))[0].args.page, { kind: "liked" });
  // No header: nothing of the panel's to Tab to, and Tab never escapes to
  // the canvas behind. Back (the page's own keys, or the mouse's back
  // button) returns to the library.
  await page.keyboard.press("Tab");
  assert.equal(await spotify.evaluate((el) => document.activeElement === el), true, "Tab stayed on the page dialog");
  await page.evaluate(() => window.audit.emit("spotify-view://back"));
  await panel.waitFor();
  await spotify.waitFor({ state: "detached" });

  // Focus never leaves an open dialog: Tab cycles inside the library panel,
  // so a background control (the transport's Shuffle) can't be reached.
  for (let i = 0; i < 40; i++) {
    await page.keyboard.press("Tab");
    const inside = await page.evaluate(() => !!document.activeElement?.closest(".lib-panel"));
    assert.equal(inside, true, `Tab stop ${i + 1} stayed inside the dialog`);
  }
  await clearCalls();
  await page.keyboard.press(" ");
  assert.equal((await calls("set_shuffle")).length, 0, "no background control acted");
  await close();
}
