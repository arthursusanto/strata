// The status pill on the canvas. It offers the action that helps and follows
// the live state after it; an overlay or a popover covers it.
import { cardSettled, reboot, watchBoots } from "../connect.mjs";
import { resize, settle } from "../layout.mjs";

export const everyGeometry = true;

const NO_DEVICE = { ready: false, launched: false, device_name: null, device_id: null, message: "Couldn't activate Spotify on Audit Speaker.", needs_login: false };
const NEEDS_LOGIN = { ready: false, launched: true, device_name: null, device_id: null, message: "Spotify was launched but didn't connect in time.", needs_login: true };
const READY = { ready: true, launched: false, device_name: "Audit Computer", device_id: "device1", message: "ok", needs_login: false };

const pillReachable = (page) =>
  page.evaluate(() => {
    const pill = document.querySelector(".pill");
    const b = pill.getBoundingClientRect();
    let hits = 0;
    for (const fx of [0.1, 0.5, 0.9]) {
      for (const fy of [0.25, 0.5, 0.75]) {
        const top = document.elementFromPoint(b.left + fx * b.width, b.top + fy * b.height);
        if (top && pill.contains(top)) hits++;
      }
    }
    return hits;
  });

export default async function ({ page, geometry, assert, open, close, clearCalls, shot }) {
  const heading = page.locator(".set-panel__heading");
  const pill = page.locator(".pill");
  const button = (name) => pill.getByRole("button", { name });
  const waitForCall = (cmd) => page.waitForFunction((cmd) => window.audit.calls.some((c) => c.cmd === cmd), cmd);

  await page.evaluate((ready) => {
    window.audit.set({ devices: [], spotifyReady: ready });
    window.audit.player.getState().applySnapshot({ state: null, authorized: true, session: "ok" });
  }, NEEDS_LOGIN);
  await button("Start Spotify").click();
  await button("Show Spotify").waitFor();
  await shot("needs-login");
  await clearCalls();
  await button("Show Spotify").click();
  await button("Retry").waitFor();
  await waitForCall("show_spotify_for_login");

  await page.evaluate((ready) => window.audit.set({ spotifyReady: ready }), READY);
  await button("Retry").click();
  await button("Start Spotify").waitFor();
  assert.equal(await button("Retry").count() + await button("Show Spotify").count(), 0, "the sign-in problem outlived the retry");
  await page.evaluate(() => window.audit.set({ devices: window.audit.defaults.devices }));
  await button("Start Spotify").click();
  await pill.waitFor({ state: "detached" });

  await watchBoots(page);
  await reboot(page, { playback: null, devices: [], spotifyReady: NO_DEVICE });
  await page.getByRole("button", { name: "Choose a device" }).waitFor();
  await cardSettled(page);
  await page.getByRole("button", { name: "Choose a device" }).click();
  await page.locator(".set-panel").waitFor();
  assert.equal(await heading.textContent(), "Playback");
  await settle(page, ".set-panel");
  assert.equal(await pillReachable(page), 0, "the pill shows through Settings after Choose a device");
  await shot("boot-choose-device");

  await reboot(page, { playback: null, devices: [], spotifyReady: NO_DEVICE });
  await page.getByRole("button", { name: "Continue to Strata" }).click();
  await button("Choose one").waitFor();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Lyrics" }).click();
  for (const [W, H] of [[720, 520], [1000, 720], [geometry.width, geometry.height]]) {
    await resize(page, W, H);
    await settle(page, ".set-panel");
    assert.equal(await pillReachable(page), 0, `the pill shows through Settings at ${W}x${H}`);
    await shot(`settings-${W}x${H}`);
  }
  await close();
  await page.locator(".set-panel").waitFor({ state: "detached" });
  assert.equal(await pillReachable(page), 9, "the pill is clickable with nothing open");

  for (const [kind, sel] of [["library", ".lib-panel"], ["queue", ".q-pop"]]) {
    await open(kind);
    await page.locator(sel).waitFor();
    await settle(page, sel);
    assert.equal(await pillReachable(page), 0, `the pill shows through the ${kind}`);
    const b = await button("Choose one").boundingBox();
    await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
    assert.notEqual(await page.evaluate(() => window.audit.ui.getState().overlay?.kind), "settings", `the pill acted through the ${kind}`);
    await close();
    await page.locator(sel).waitFor({ state: "detached" });
  }

  await button("Choose one").click();
  await page.locator(".set-panel").waitFor();
  assert.equal(await heading.textContent(), "Playback", "Choose one opened Settings away from the device list");
}
