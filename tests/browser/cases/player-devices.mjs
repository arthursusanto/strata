// What a device allows. Controls it doesn't support are disabled and say
// why, and the keyboard shortcuts respect the same gating.
export default async function ({ page, assert, snapshot, open, close, calls, clearCalls, wait, shot }) {
  const device = () => window.audit.devices[0];
  const btn = (name) => page.getByRole("button", { name });
  const sent = async (...cmds) => (await page.evaluate(() => window.audit.calls.map((c) => c.cmd))).filter((c) => cmds.includes(c));

  await snapshot({ device: { ...(await page.evaluate(device)), is_restricted: true } });
  for (const n of ["Shuffle", "Repeat: off", "Previous", "Play", "Next"]) {
    assert.equal(await btn(n).isDisabled(), true, `${n} disabled`);
    assert.ok(await btn(n).getAttribute("title"), `${n} says why`);
  }
  assert.equal(await page.getByRole("slider", { name: "Playback position" }).getAttribute("aria-disabled"), "true");
  assert.equal(await page.getByRole("slider", { name: "Volume" }).getAttribute("aria-disabled"), "true");
  await shot("restricted");
  await clearCalls();
  await page.keyboard.press("Space");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Control+ArrowRight");
  await wait(400); // past the keyboard seek's 300 ms accumulator
  assert.deepEqual(await sent("resume", "seek", "next_track"), [], "shortcuts gated");

  await snapshot({ device: { ...(await page.evaluate(device)), supports_volume: false, volume_percent: 50 } });
  const vol = page.getByRole("slider", { name: "Volume" });
  assert.equal(await vol.getAttribute("aria-disabled"), "true");
  assert.equal(await btn("Play").isDisabled(), false, "other controls unaffected");
  await clearCalls();
  await vol.click({ force: true }); // Playwright itself refuses aria-disabled targets
  await page.keyboard.press("Space");
  await page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "resume"));
  assert.equal((await calls("set_volume")).length, 0);
  await page.evaluate(() => window.audit.player.setState({ overrides: null }));

  await snapshot({ is_playing: true, disallows: { pausing: true, skipping_prev: true, toggling_shuffle: true, seeking: true } });
  assert.equal(await btn("Pause").isDisabled(), true);
  assert.equal(await btn("Previous").isDisabled(), true);
  assert.equal(await btn("Shuffle").isDisabled(), true);
  assert.equal(await btn("Next").isDisabled(), false);
  assert.equal(await btn("Repeat: off").isDisabled(), false);
  await clearCalls();
  await page.keyboard.press("Space");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Control+ArrowLeft");
  await page.keyboard.press("Control+ArrowRight");
  await wait(400);
  assert.deepEqual(await sent("pause", "seek", "previous_track", "next_track"), ["next_track"], "only the allowed shortcut acted");

  await page.evaluate(() => window.audit.player.setState({ overrides: null }));
  await snapshot({ is_playing: false, disallows: { pausing: true } });
  assert.equal(await btn("Play").isDisabled(), false);

  await snapshot({});
  await open("settings");
  const row = btn("Transfer playback to Audit Speaker");
  const transfers = async () => {
    await page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "transfer_playback"));
    return (await calls("transfer_playback")).map((c) => ({ deviceId: c.args.deviceId, play: c.args.play }));
  };
  await clearCalls();
  await row.click();
  assert.deepEqual(await transfers(), [{ deviceId: "device2", play: false }]);
  await snapshot({ is_playing: true });
  await clearCalls();
  await row.click();
  assert.deepEqual(await transfers(), [{ deviceId: "device2", play: true }]);
  await close();

  await page.evaluate(() => window.audit.set({ devices: [
    ...window.audit.devices,
    { id: "device3", name: "Audit TV", device_type: "TV", is_active: false, volume_percent: 30, is_restricted: true, supports_volume: false },
  ] }));
  await open("settings");
  await page.locator(".dev-row", { hasText: "Audit TV" }).waitFor();
  assert.equal(await btn("Transfer playback to Audit TV").count(), 0);
}
