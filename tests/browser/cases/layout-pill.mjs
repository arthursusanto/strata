// The status pill is part of the canvas: an overlay's dim layer and panel
// (or a popover's catch layer) cover it like everything else behind them,
// at every window size, and it can't be clicked through them. "Choose one"
// / "Choose a device" (no usable device) open Settings on the device list,
// wherever Settings was last left — from the canvas and from the boot page.
import { cardSettled, reboot, watchBoots } from "../connect.mjs";
import { resize, settle } from "../layout.mjs";

const NO_DEVICE = { ready: false, launched: false, device_name: null, device_id: null, message: "Couldn't activate Spotify on Audit Speaker.", needs_login: false };

/** What is on top at a grid of points across the pill. */
const pillCovered = (page) =>
  page.evaluate(() => {
    const pill = document.querySelector(".pill");
    const b = pill.getBoundingClientRect();
    const hits = [];
    for (const fx of [0.1, 0.5, 0.9]) {
      for (const fy of [0.25, 0.5, 0.75]) {
        const top = document.elementFromPoint(b.left + fx * b.width, b.top + fy * b.height);
        hits.push(!!top && pill.contains(top));
      }
    }
    return { pill: [b.left, b.top, b.right, b.bottom].map(Math.round), reachable: hits.filter(Boolean).length };
  });

export default async function ({ page, geometry, assert, open, close, shot }) {
  const heading = page.locator(".set-panel__heading");
  const pill = page.locator(".pill");

  // Settings was left on Lyrics; a standing no-device problem, with nothing
  // listed that it could retry on by itself.
  await open("settings");
  await page.getByRole("tab", { name: "Lyrics" }).click();
  await close();
  await page.evaluate(() => {
    window.audit.set({ playback: null, devices: [{ ...window.audit.defaults.devices[1], is_restricted: true }] });
    window.audit.player.getState().applySnapshot({ state: null, authorized: true, session: "ok" });
  });
  await page.evaluate((message) => window.audit.connect.setState({ failure: { problem: "no-usable-device", message }, attempting: false }), NO_DEVICE.message);
  await pill.getByRole("button", { name: "Choose one" }).click();
  await page.locator(".set-panel").waitFor();
  assert.equal(await heading.textContent(), "Playback", "Choose one opened Settings away from the device list");
  await page.locator(".dev-row", { hasText: "Audit Speaker" }).waitFor();

  for (const [W, H] of [[720, 520], [1000, 720], [geometry.width, geometry.height]]) {
    await resize(page, W, H);
    await settle(page, ".set-panel");
    const r = await pillCovered(page);
    assert.equal(r.reachable, 0, `the pill shows through Settings at ${W}x${H}: ${JSON.stringify(r)}`);
    await shot(`settings-${W}x${H}`);
  }
  await close();
  await page.locator(".set-panel").waitFor({ state: "detached" });
  assert.equal((await pillCovered(page)).reachable, 9, "the pill is clickable with nothing open");

  // A click where the pill's button is, with an overlay or a popover up,
  // only dismisses that (or lands on its panel): the pill never acts.
  for (const kind of ["library", "queue"]) {
    await open(kind);
    await page.waitForTimeout(200);
    assert.equal((await pillCovered(page)).reachable, 0, `the pill shows through the ${kind}`);
    const b = await pill.getByRole("button", { name: "Choose one" }).boundingBox();
    await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
    await page.waitForTimeout(200);
    assert.notEqual(await page.evaluate(() => window.audit.ui.getState().overlay?.kind), "settings", `the pill acted through the ${kind}`);
    await close();
  }

  // The boot page: no usable device. "Choose a device" goes on to the
  // canvas with Settings open on the device list, over the pill.
  await watchBoots(page);
  await reboot(page, { playback: null, devices: [], spotifyReady: NO_DEVICE });
  await page.locator(".cx-title", { hasText: "No device to play on" }).waitFor();
  await cardSettled(page);
  await page.getByRole("button", { name: "Choose a device" }).click();
  await page.locator(".set-panel").waitFor();
  assert.equal(await heading.textContent(), "Playback");
  await settle(page, ".set-panel");
  assert.equal((await pillCovered(page)).reachable, 0, "the pill shows through Settings after Choose a device");
  await shot("boot-choose-device");

  // "Continue to Strata": the pill carries the problem, and Settings opened
  // from the gear covers it too.
  await reboot(page, { playback: null, devices: [], spotifyReady: NO_DEVICE });
  await page.getByRole("button", { name: "Continue to Strata" }).click();
  await pill.filter({ hasText: "No device to play on" }).waitFor();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.locator(".set-panel").waitFor();
  await settle(page, ".set-panel");
  assert.equal((await pillCovered(page)).reachable, 0, "the pill shows through Settings after Continue to Strata");
  await shot("boot-continued-settings");
}
