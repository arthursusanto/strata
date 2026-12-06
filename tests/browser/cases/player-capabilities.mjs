// B07: unsupported controls are disabled and explained — restricted device,
// volume without supports_volume, per-action disallows — and the keyboard
// shortcuts respect the same gating.
export default async function ({ page, assert, snapshot, calls, clearCalls, wait, shot }) {
  const device = () => window.audit.devices[0];
  const btn = (name) => page.getByRole("button", { name });
  const names = ["Shuffle", "Repeat: off", "Previous", "Play", "Next"];

  // Restricted device: every transport control off, with the reason.
  await snapshot({ device: { ...(await page.evaluate(device)), is_restricted: true } });
  for (const n of names) {
    assert.equal(await btn(n).isDisabled(), true, `${n} disabled`);
    assert.match(await btn(n).getAttribute("title"), /can't control this device/, `${n} title`);
  }
  assert.equal(await page.getByRole("slider", { name: "Playback position" }).getAttribute("aria-disabled"), "true");
  assert.equal(await page.getByRole("slider", { name: "Volume" }).getAttribute("aria-disabled"), "true");
  await shot("restricted");
  await clearCalls();
  await page.keyboard.press("Space");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Control+ArrowRight");
  await wait(400);
  assert.equal((await calls("resume")).length + (await calls("seek")).length + (await calls("next_track")).length, 0, "shortcuts gated");

  // Volume: a numeric level without supports_volume is still no control.
  await snapshot({ device: { ...(await page.evaluate(device)), supports_volume: false, volume_percent: 50 } });
  const vol = page.getByRole("slider", { name: "Volume" });
  assert.equal(await vol.getAttribute("aria-disabled"), "true");
  assert.equal(await page.locator(".transport__vol--off").count(), 1);
  assert.match(await page.locator(".transport__vol").getAttribute("title"), /volume/);
  assert.equal(await btn("Play").isDisabled(), false, "other controls unaffected");
  await clearCalls();
  await vol.click({ force: true }); // Playwright itself refuses aria-disabled targets
  await wait(100);
  assert.equal((await calls("set_volume")).length, 0);

  // Disallows: exactly the refused actions.
  await snapshot({ is_playing: true, disallows: { pausing: true, skipping_prev: true, toggling_shuffle: true, seeking: true } });
  assert.equal(await btn("Pause").isDisabled(), true);
  assert.equal(await btn("Previous").isDisabled(), true);
  assert.equal(await btn("Shuffle").isDisabled(), true);
  assert.equal(await btn("Next").isDisabled(), false);
  assert.equal(await btn("Repeat: off").isDisabled(), false);
  assert.match(await btn("Pause").getAttribute("title"), /Not available/);
  await clearCalls();
  await page.keyboard.press("Space");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Control+ArrowLeft");
  await page.keyboard.press("Control+ArrowRight");
  await wait(400);
  assert.equal((await calls("pause")).length, 0, "Space gated by pausing");
  assert.equal((await calls("seek")).length, 0, "seek gated");
  assert.equal((await calls("previous_track")).length, 0, "prev gated");
  assert.equal((await calls("next_track")).length, 1, "next still works");

  // Resuming allowed while pausing isn't: the play button follows the state.
  await snapshot({ is_playing: false, disallows: { pausing: true } });
  assert.equal(await btn("Play").isDisabled(), false);
}
