// A Free account: Spotify refuses the transfer with PREMIUM_REQUIRED. The
// connection page says Premium is needed and links to it, never retries by
// itself (no device changes that), and Continue leaves an accurate pill.
import { cardSettled, reboot, watchBoots } from "../connect.mjs";

export default async function ({ page, assert, calls, clearCalls, wait, shot }) {
  await watchBoots(page);
  const idle = await page.evaluate(() => window.audit.defaults.devices.map((d) => ({ ...d, is_active: false })));
  await reboot(page, {
    playback: null,
    devices: idle,
    spotifyReady: { ready: false, launched: false, device_name: null, device_id: null, needs_login: false, premium_required: true, message: "Spotify only lets apps control playback on Premium accounts." },
  });
  await page.locator(".cx-title", { hasText: "Spotify Premium needed" }).waitFor();
  assert.match(await page.locator(".cx-step--problem").textContent(), /Needs Spotify Premium/);
  assert.match(await page.locator(".cx-help").textContent(), /only on Premium accounts/);
  await cardSettled(page);
  await shot("premium");

  await clearCalls();
  await page.locator(".cx-primary", { hasText: "Get Premium" }).click();
  await page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "open_link"));
  assert.deepEqual((await calls("open_link")).map((c) => c.args), [{ link: "premium" }]);

  // A usable device stays listed: still no automatic retry.
  await page.evaluate(() => window.audit.skewClock(120_000));
  await wait(3500);
  assert.equal((await calls("ensure_spotify_ready")).length, 0, "retried a Premium refusal by itself");

  await page.getByRole("button", { name: "Continue to Strata" }).click();
  const pill = page.locator(".pill");
  await pill.waitFor();
  assert.equal(await pill.locator(".pill__main").textContent(), "Playback control needs Spotify Premium");
  await pill.getByRole("button", { name: "Get Premium" }).waitFor();
  await shot("continued");
}
