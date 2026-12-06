// B23 + B19: a failed playlist fetch in the switcher shows an error with
// Retry (the current collection stays), and ESC closes the switcher before
// the drawer.
export default async function ({ page, assert, fixture, shot }) {
  await page.evaluate(() => window.audit.ui.getState().setPeekOpen(true));
  await page.locator(".peek__row").first().waitFor();
  await fixture({ fail: { get_my_playlists: true } });

  const button = page.locator(".peek__switcher");
  await button.click();
  const switcher = page.locator(".peek__menu--switcher");
  await switcher.waitFor();
  const note = switcher.locator(".peek__menu-note");
  await page.waitForFunction(() => !document.querySelector(".peek__menu-note")?.textContent.includes("Loading"));
  assert.equal(await note.innerText(), "Couldn't load playlists — Retry");
  assert.equal(await switcher.getByRole("menuitem", { name: "Liked Songs" }).count(), 1);
  assert.ok((await page.locator(".peek__row").count()) > 0, "the current collection is still listed");
  await shot("failed");

  // Retry succeeds and lists the playlists.
  await fixture({ fail: { get_my_playlists: false } });
  await switcher.getByRole("button", { name: "Retry" }).click();
  await switcher.getByRole("menuitem", { name: "Synthetic Private Playlist" }).waitFor();
  assert.equal(await note.count(), 0);
  await shot("loaded");

  // ESC: switcher first (focus back on its button), then the drawer.
  await page.keyboard.press("Escape");
  assert.equal(await switcher.count(), 0, "ESC closed the switcher");
  assert.equal(await page.locator(".peek--open").count(), 1, "drawer still open");
  assert.equal(await button.evaluate((el) => document.activeElement === el), true, "focus back on the switcher button");
  await page.keyboard.press("Escape");
  assert.equal(await page.locator(".peek--open").count(), 0, "second ESC tucked the drawer");

  // Keyboard pick: open, ArrowDown to the playlist, Enter selects it.
  await page.evaluate(() => window.audit.ui.getState().setPeekOpen(true));
  await button.click();
  await switcher.waitFor();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  assert.equal(await switcher.count(), 0);
  assert.match(await button.innerText(), /^SYNTHETIC PRIVATE PLAYLIST/);
}
