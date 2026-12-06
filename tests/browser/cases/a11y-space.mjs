// B18: interactive elements own their activation keys — Space on a focused
// button activates the button, never the global play/pause; auto-repeat and
// already-handled events are ignored. B19: ESC goes through dismissTop.
export default async function ({ page, assert, snapshot, calls, clearCalls, wait }) {
  const overlay = () => page.evaluate(() => window.audit.ui.getState().overlay?.kind ?? null);

  await page.getByRole("button", { name: "Library" }).focus();
  await clearCalls();
  await page.keyboard.press("Space");
  await page.locator(".lib-panel").waitFor();
  assert.equal(await overlay(), "library");
  assert.equal((await calls("resume")).length, 0, "Space did not reach play/pause");
  await page.keyboard.press("Escape");
  await page.locator(".lib-panel").waitFor({ state: "detached" });
  assert.equal(await overlay(), null, "ESC dismissed the overlay");

  // Space on the canvas (nothing focused) still toggles play.
  await page.evaluate(() => document.activeElement?.blur());
  await clearCalls();
  await page.keyboard.press("Space");
  await wait(50);
  assert.equal((await calls("resume")).length, 1);

  // Auto-repeat is ignored; a handled event (defaultPrevented) is ignored.
  await clearCalls();
  await page.evaluate(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", repeat: true, bubbles: true, cancelable: true }));
    const handled = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });
    handled.preventDefault();
    window.dispatchEvent(handled);
  });
  await wait(50);
  assert.equal((await calls("resume")).length + (await calls("pause")).length, 0);

  // Space on a transport button toggles THAT button (shuffle), not play.
  await page.getByRole("button", { name: "Shuffle" }).focus();
  await clearCalls();
  await page.keyboard.press("Space");
  await wait(50);
  assert.equal((await calls("set_shuffle")).length, 1);
  assert.equal((await calls("resume")).length + (await calls("pause")).length, 0);

  // A button that was only clicked keeps focus, and Space is play/pause.
  await page.evaluate(() => window.audit.player.setState({ overrides: null }));
  await page.getByRole("button", { name: "Shuffle" }).click();
  await clearCalls();
  await page.keyboard.press("Space");
  await wait(50);
  assert.equal((await calls("resume")).length + (await calls("pause")).length, 1, "Space after a click");
  assert.equal((await calls("set_shuffle")).length, 0, "Space did not repeat the click");

  // Arrow keys with a button focused still seek (a button doesn't use them).
  await clearCalls();
  await page.keyboard.press("ArrowRight");
  await wait(400);
  assert.equal((await calls("seek")).length, 1, "arrows seek from a focused button");

  // ...but not with a slider focused: the slider owns them (±5s there).
  await page.evaluate(() => window.audit.player.setState({ overrides: null })); // drop the optimistic resume
  await snapshot({ progress_ms: 40000, is_playing: false });
  await page.getByRole("slider", { name: "Playback position" }).focus();
  await clearCalls();
  await page.keyboard.press("ArrowRight");
  await wait(400);
  const seeks = await calls("seek");
  assert.equal(seeks.length, 1);
  assert.equal(seeks[0].args.positionMs, 45000, "5s slider step from 40s, not the 10s shortcut");

  // The search page's box is the page's own (spotify_view.js; the live probe
  // checks that Space there is typing and ESC there closes). On Strata's
  // side: Ctrl+K opens the page, and ESC closes it through dismissTop.
  await page.keyboard.press("Control+k");
  await page.locator('.spotify-panel[aria-label="Search"]').waitFor();
  await page.keyboard.press("Escape");
  await page.locator(".spotify-panel").waitFor({ state: "detached" });
  assert.equal(await overlay(), null);
}
