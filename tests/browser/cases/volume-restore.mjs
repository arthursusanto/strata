// Strata remembers the volume Spotify reports for each device and puts it
// back on the desktop client it launched itself (that client's own saved
// volume is stale: Strata hard-kills it). Only that client is touched.
import { progress, reboot, watchBoots } from "../connect.mjs";

const THIS_COMPUTER = "Audit Computer";
const LAUNCHED = { ready: true, launched: true, device_name: THIS_COMPUTER, device_id: "device1", message: "Spotify started", needs_login: false };

const remember = (page, map) =>
  page.evaluate((map) => {
    const at = Date.now();
    localStorage.setItem("strata.deviceVolumes", JSON.stringify(Object.fromEntries(Object.entries(map).map(([id, v]) => [id, { v, at }]))));
  }, map);
const remembered = (page, id = "device1") =>
  page.evaluate((id) => JSON.parse(localStorage.getItem("strata.deviceVolumes") ?? "{}")[id]?.v ?? null, id);
const volumeSets = (page) =>
  page.evaluate(() => window.audit.calls.filter((c) => c.cmd === "set_volume").map((c) => c.args.percent));
/** The backend emits "launching: spawned" during the ensure_spotify_ready
 *  call. */
const spawned = async (page) => {
  await page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "ensure_spotify_ready"));
  await progress(page, { stage: "launching", launch: "spawned", this_computer: THIS_COMPUTER });
};
const waitForSets = (page, n) =>
  page.waitForFunction((n) => window.audit.calls.filter((c) => c.cmd === "set_volume").length >= n, n, { timeout: 5000 });

export default async function ({ page, assert, wait, shot }) {
  const slider = page.locator('[role="slider"][aria-label="Volume"]');
  const shows = (percent) =>
    page.waitForFunction((p) => document.querySelector('[role="slider"][aria-label="Volume"]')?.getAttribute("aria-valuenow") === p, String(percent));
  const launch = async () => {
    await remember(page, { device1: 62 });
    await reboot(page, { spotifyReady: LAUNCHED, delays: { ensure_spotify_ready: 400, get_playback: 1000 } });
    await spawned(page);
    await waitForSets(page, 1);
  };

  await page.evaluate(() => window.audit.snapshot({ device: { ...window.audit.defaults.devices[0], volume_percent: 37 } }));
  await page.evaluate(() => window.audit.player.getState().applySnapshot({ state: null, authorized: true, session: "ok" }));
  await shows(37);
  assert.equal(await slider.getAttribute("aria-disabled"), "true");
  await shot("cached");

  await watchBoots(page);

  // The launched client registers reporting a stale 50 (its first snapshot
  // lands after the launch was announced), and falls back to it once more.
  await launch();
  assert.deepEqual(await volumeSets(page), [62]);
  await waitForSets(page, 2);
  assert.deepEqual(await volumeSets(page), [62, 62]);
  assert.equal(await remembered(page), 62, "the stale report was remembered");

  await launch();
  await page.evaluate(() => {
    const d = { ...window.audit.defaults.devices[0], volume_percent: 30 };
    window.audit.set({ playback: { ...window.audit.defaults.playback, device: d } });
    return window.audit.player.getState().setVolume(30);
  });
  await wait(2000); // past the second look, 1.5 s after the restore
  assert.deepEqual(await volumeSets(page), [62, 30], "the restore overrode the user's volume");

  await remember(page, { device1: 62 });
  await reboot(page, { delays: { get_playback: 600 } });
  await shows(50);
  await wait(300);
  assert.deepEqual(await volumeSets(page), []);
  assert.equal(await remembered(page), 50);
}
