// A failed activation is not the end while a usable device is listed: a
// just-registered client can refuse its first transfer. The connection
// retries by itself — after 10 s, then 30 s, then every 60 s — never every
// few seconds, and the moment the transfer takes, Strata carries on.
import { reboot, watchBoots } from "../connect.mjs";

const FAILED = {
  ready: false,
  launched: false,
  device_name: null,
  device_id: null,
  message: "Spotify on Audit Computer didn't become the active device. Pick it from the device menu.",
  needs_login: false,
};
const READY = { ready: true, launched: false, device_name: "Audit Computer", device_id: "device1", message: "ok", needs_login: false };

export default async function ({ page, assert, wait, calls }) {
  const attempts = async () => (await calls("ensure_spotify_ready")).length;
  const settled = () => page.waitForFunction(() => !window.audit.connect.getState().attempting);
  const skew = (ms) => page.evaluate((ms) => window.audit.skewClock(ms), ms);

  // Both devices listed, neither active; the activation failed.
  await watchBoots(page);
  const idle = await page.evaluate(() => window.audit.defaults.devices.map((d) => ({ ...d, is_active: false })));
  await reboot(page, { playback: null, devices: idle, spotifyReady: FAILED });
  await page.locator(".cx-title", { hasText: "No device to play on" }).waitFor();
  assert.equal(await attempts(), 1);

  // Not within seconds: the watch looks (every 3 s) but waits out 10 s.
  await wait(4000);
  assert.equal(await attempts(), 1, "a failed activation was retried within seconds");
  await skew(10_000);
  await page.waitForFunction(() => window.audit.calls.filter((c) => c.cmd === "ensure_spotify_ready").length === 2);
  await settled();

  // It failed again: the next wait is 30 s.
  await skew(10_000);
  await wait(4000);
  assert.equal(await attempts(), 2, "the second retry came after 10 s, not 30 s");

  // The transfer takes this time: on to the canvas, no pill.
  await page.evaluate((ready) => window.audit.set({ spotifyReady: ready }), READY);
  await skew(20_000);
  await page.waitForFunction(() => window.audit.calls.filter((c) => c.cmd === "ensure_spotify_ready").length === 3);
  await page.locator(".cx-card").waitFor({ state: "detached" });
  await page.locator(".canvas, .idle").first().waitFor();
  await wait(300);
  assert.equal(await page.locator(".pill").count(), 0, "a pill outlived the retry that fixed it");

  // With nothing transferable listed there is nothing to retry, however long.
  await reboot(page, { playback: null, devices: [], spotifyReady: FAILED });
  await page.locator(".cx-title", { hasText: "No device to play on" }).waitFor();
  await skew(120_000);
  await wait(4000);
  assert.equal(await attempts(), 1, "retried with no device listed");
}
