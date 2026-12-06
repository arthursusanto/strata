// B06: transferring playback keeps the play/pause intention. B07: restricted
// devices are not offered as targets.
export default async function ({ page, assert, snapshot, open, close, calls, clearCalls, wait }) {
  await open("settings");
  const row = page.getByRole("button", { name: "Transfer playback to Audit Speaker" });
  await row.waitFor();

  // Paused (fixture default) → play: false.
  await clearCalls();
  await row.click();
  await wait(100);
  let t = await calls("transfer_playback");
  assert.equal(t.length, 1);
  assert.deepEqual({ deviceId: t[0].args.deviceId, play: t[0].args.play }, { deviceId: "device2", play: false });

  // Playing → play: true.
  await snapshot({ is_playing: true });
  await clearCalls();
  await row.click();
  await wait(100);
  t = await calls("transfer_playback");
  assert.equal(t.length, 1);
  assert.equal(t[0].args.play, true);
  await close();

  // A restricted device: no Transfer, says why.
  await page.evaluate(() => window.audit.set({ devices: [
    ...window.audit.devices,
    { id: "device3", name: "Audit TV", device_type: "TV", is_active: false, volume_percent: 30, is_restricted: true, supports_volume: false },
  ] }));
  await open("settings");
  const tv = page.locator(".dev-row", { hasText: "Audit TV" });
  await tv.waitFor();
  assert.equal(await tv.evaluate((el) => el.tagName), "DIV");
  assert.match(await tv.textContent(), /Not controllable/);
  assert.match(await tv.getAttribute("title"), /control this device/);
  assert.equal(await page.getByRole("button", { name: "Transfer playback to Audit TV" }).count(), 0);
  await close();
}
