// Space on a focused button activates the button, never the global
// play/pause. ESC dismisses the topmost overlay.
export default async function ({ page, assert, snapshot, calls, clearCalls, wait }) {
  const overlay = () => page.evaluate(() => window.audit.ui.getState().overlay?.kind ?? null);
  const sent = (cmd) => page.waitForFunction((cmd) => window.audit.calls.some((c) => c.cmd === cmd), cmd);

  await page.getByRole("button", { name: "Library" }).focus();
  await clearCalls();
  await page.keyboard.press("Space");
  await page.locator(".lib-panel").waitFor();
  assert.equal(await overlay(), "library");
  assert.equal((await calls("resume")).length, 0, "Space did not reach play/pause");
  await page.keyboard.press("Escape");
  await page.locator(".lib-panel").waitFor({ state: "detached" });
  assert.equal(await overlay(), null, "ESC dismissed the overlay");

  await page.evaluate(() => document.activeElement?.blur());
  await clearCalls();
  await page.keyboard.press("Space");
  await sent("resume");
  assert.equal((await calls("resume")).length, 1);

  await clearCalls();
  await page.evaluate(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", repeat: true, bubbles: true, cancelable: true }));
    const handled = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });
    handled.preventDefault();
    window.dispatchEvent(handled);
  });
  await wait(50);
  assert.equal((await calls("resume")).length + (await calls("pause")).length, 0);

  await page.getByRole("button", { name: "Shuffle" }).focus();
  await clearCalls();
  await page.keyboard.press("Space");
  await sent("set_shuffle");
  assert.equal((await calls("set_shuffle")).length, 1);
  assert.equal((await calls("resume")).length + (await calls("pause")).length, 0);

  await page.evaluate(() => window.audit.player.setState({ overrides: null }));
  await page.getByRole("button", { name: "Shuffle" }).click();
  await clearCalls();
  await page.keyboard.press("Space");
  await page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "resume" || c.cmd === "pause"));
  assert.equal((await calls("resume")).length + (await calls("pause")).length, 1, "Space after a click");
  assert.equal((await calls("set_shuffle")).length, 0, "Space did not repeat the click");

  await clearCalls();
  await page.keyboard.press("ArrowRight");
  await sent("seek");

  await page.evaluate(() => window.audit.player.setState({ overrides: null })); // drop the optimistic resume
  await snapshot({ progress_ms: 40000, is_playing: false });
  await page.getByRole("slider", { name: "Playback position" }).focus();
  await clearCalls();
  await page.keyboard.press("ArrowRight");
  await sent("seek");
  const seeks = await calls("seek");
  assert.equal(seeks.length, 1);
  assert.equal(seeks[0].args.positionMs, 45000, "5s slider step from 40s, not the 10s shortcut");

  await page.keyboard.press("Control+k");
  await page.locator('.spotify-panel[aria-label="Search"]').waitFor();
  await page.keyboard.press("Escape");
  await page.locator(".spotify-panel").waitFor({ state: "detached" });
  assert.equal(await overlay(), null);
}
