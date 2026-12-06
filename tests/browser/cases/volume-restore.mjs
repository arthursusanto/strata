// Strata remembers the volume Spotify reports for each device and puts it
// back on the desktop client it launched itself (that client's own saved
// volume is stale: Strata hard-kills it). Only that client is touched — the
// device carrying this machine's name, as the launch event reports it —
// never a Spotify the user started, never another computer, never over a
// volume the user set meanwhile, and not long after the launch. The cached
// canvas shows the remembered volume, not 0.
import { progress, reboot, watchBoots } from "../connect.mjs";

const THIS_COMPUTER = "Audit Computer";
const LAUNCHED = { ready: true, launched: true, device_name: THIS_COMPUTER, device_id: "device1", message: "Spotify started", needs_login: false };
const READY = { ...LAUNCHED, launched: false, message: "ok" };
const TIMED_OUT = { ready: false, launched: true, device_name: null, device_id: null, message: "Spotify was launched but didn't connect in time.", needs_login: true };

const remember = (page, map) =>
  page.evaluate((map) => {
    const at = Date.now();
    localStorage.setItem("strata.deviceVolumes", JSON.stringify(Object.fromEntries(Object.entries(map).map(([id, v]) => [id, { v, at }]))));
  }, map);
const remembered = (page, id = "device1") =>
  page.evaluate((id) => JSON.parse(localStorage.getItem("strata.deviceVolumes") ?? "{}")[id]?.v ?? null, id);
const volumeSets = (page) =>
  page.evaluate(() => window.audit.calls.filter((c) => c.cmd === "set_volume").map((c) => c.args.percent));
/** Strata started its client: the backend's "launching: spawned" event,
 *  emitted (as the backend does) during the ensure_spotify_ready call. */
const spawned = async (page) => {
  await page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "ensure_spotify_ready"));
  await progress(page, { stage: "launching", launch: "spawned", this_computer: THIS_COMPUTER });
};
/** A device on the fixture's computer (or `patch`ed into another one). */
const device = (page, patch) => page.evaluate((p) => ({ ...window.audit.defaults.devices[0], ...p }), patch);
/** Spotify now reports `d` as the active device: the server copy, then a snapshot. */
const playingOn = (page, d) =>
  page.evaluate((d) => {
    const state = { ...window.audit.defaults.playback, device: d, is_playing: true };
    window.audit.set({ playback: state });
    window.audit.player.getState().applySnapshot({ state, authorized: true });
  }, d);
const waitForSets = (page, n) =>
  page.waitForFunction((n) => window.audit.calls.filter((c) => c.cmd === "set_volume").length >= n, n, { timeout: 5000 });

export default async function ({ page, assert, wait, shot }) {
  const slider = page.locator('[role="slider"][aria-label="Volume"]');

  // Spotify reports 37 on the computer; the session then retires. The cached
  // canvas shows 37 (disabled: there is no device to change it on).
  await page.evaluate(() => window.audit.snapshot({ device: { ...window.audit.defaults.devices[0], volume_percent: 37 } }));
  assert.equal(await remembered(page), 37);
  await page.evaluate(() => window.audit.player.getState().applySnapshot({ state: null, authorized: true, session: "ok" }));
  await page.waitForFunction(() => document.querySelector('[role="slider"][aria-label="Volume"]')?.getAttribute("aria-valuenow") === "37");
  assert.equal(await slider.getAttribute("aria-disabled"), "true");
  await shot("cached");

  await watchBoots(page);

  // Strata launched the client: it registers reporting a stale 50 (its first
  // snapshot lands after the launch was announced); the remembered 62 goes
  // back on, is re-checked, and re-applied once because the client fell back
  // to its stale 50.
  await remember(page, { device1: 62 });
  await reboot(page, { spotifyReady: LAUNCHED, delays: { ensure_spotify_ready: 400, get_playback: 1000 } });
  await spawned(page);
  await waitForSets(page, 1);
  assert.deepEqual(await volumeSets(page), [62]);
  await waitForSets(page, 2);
  await wait(2700); // past the optimistic override's expiry too
  assert.deepEqual(await volumeSets(page), [62, 62], "re-applied exactly once");
  assert.equal(await remembered(page), 62, "the stale report was never remembered");

  // The user turns it down with Strata's slider while the re-check is
  // pending: their 30 stands.
  await remember(page, { device1: 62 });
  await reboot(page, { spotifyReady: LAUNCHED, delays: { ensure_spotify_ready: 400, get_playback: 1000 } });
  await spawned(page);
  await waitForSets(page, 1);
  await page.evaluate(() => {
    const d = { ...window.audit.defaults.devices[0], volume_percent: 30 };
    window.audit.set({ playback: { ...window.audit.defaults.playback, device: d } });
    return window.audit.player.getState().setVolume(30);
  });
  await wait(3500);
  assert.deepEqual(await volumeSets(page), [62, 30], "the re-check overrode the user's volume");
  await playingOn(page, await device(page, { volume_percent: 30 }));
  assert.equal(await remembered(page), 30);

  // …even when they pick exactly the client's stale level.
  await remember(page, { device1: 62 });
  await reboot(page, { spotifyReady: LAUNCHED, delays: { ensure_spotify_ready: 400, get_playback: 1000 } });
  await spawned(page);
  await waitForSets(page, 1);
  await page.evaluate(() => window.audit.player.getState().setVolume(50));
  await wait(3500);
  assert.deepEqual(await volumeSets(page), [62, 50], "the re-check overrode the user's volume");

  // Someone else sets a volume meanwhile (Spotify's own controls, another
  // device): only a fall back to the stale level is put right.
  await remember(page, { device1: 62 });
  await reboot(page, { spotifyReady: LAUNCHED, delays: { ensure_spotify_ready: 400, get_playback: 1000 } });
  await spawned(page);
  await waitForSets(page, 1);
  await page.evaluate(() => window.audit.set({ playback: { ...window.audit.defaults.playback, device: { ...window.audit.defaults.devices[0], volume_percent: 45 } } }));
  await wait(3500);
  assert.deepEqual(await volumeSets(page), [62], "the re-check overrode a volume set in Spotify");

  // The client activates by itself, so the restore runs before
  // ensure_spotify_ready answers; its `launched: true` answer must not arm a
  // second restore over the 30 the user chose in between.
  await remember(page, { device1: 62 });
  await reboot(page, { playback: null, spotifyReady: LAUNCHED, delays: { ensure_spotify_ready: 4500 } });
  await spawned(page);
  const at62 = await device(page, { volume_percent: 62 });
  await page.evaluate((d) => window.audit.set({ playback: { ...window.audit.defaults.playback, device: d } }), at62);
  await page.evaluate((d) => window.audit.snapshot({ device: d }), await device(page, { volume_percent: 50 }));
  await waitForSets(page, 1);
  await wait(1900); // the re-check saw 62: nothing to re-apply
  const at30 = await device(page, { volume_percent: 30 });
  await page.evaluate((d) => {
    window.audit.set({ playback: { ...window.audit.defaults.playback, device: d } });
    return window.audit.player.getState().setVolume(30);
  }, at30);
  await page.waitForFunction(() => !window.audit.connect.getState().attempting, null, { timeout: 8000 });
  await page.evaluate((d) => window.audit.snapshot({ device: d }), at30);
  await wait(2500);
  assert.deepEqual(await volumeSets(page), [62, 30], "the launched answer re-armed the restore");

  // Strata's client never came online (signed out). The user then plays on
  // another computer of theirs: untouched, whatever Strata remembers for it.
  await remember(page, { laptop: 40 });
  await reboot(page, { playback: null, devices: [], spotifyReady: TIMED_OUT, delays: { ensure_spotify_ready: 800 } });
  await spawned(page);
  await page.locator(".cx-title", { hasText: "Sign in to Spotify" }).waitFor();
  const laptop = await device(page, { id: "laptop", name: "Laptop", volume_percent: 80 });
  await page.evaluate((d) => window.audit.set({ devices: [d] }), laptop);
  await playingOn(page, laptop);
  await wait(2500);
  assert.deepEqual(await volumeSets(page), [], "another computer was 'restored'");
  assert.equal(await remembered(page, "laptop"), 80);

  // The same client signs in late: it registers, the watch's automatic
  // retry activates it, and it still gets its restore.
  await remember(page, { device1: 62 });
  await reboot(page, { playback: null, devices: [], spotifyReady: TIMED_OUT, delays: { ensure_spotify_ready: 800 } });
  await spawned(page);
  await page.locator(".cx-title", { hasText: "Sign in to Spotify" }).waitFor();
  const idle = await device(page, { is_active: false });
  await page.evaluate(({ d, ready }) => window.audit.set({ devices: [d], spotifyReady: ready }), { d: idle, ready: READY });
  await page.waitForFunction(() => window.audit.calls.filter((c) => c.cmd === "ensure_spotify_ready").length === 2, null, { timeout: 8000 });
  await playingOn(page, await device(page, { volume_percent: 50 }));
  await waitForSets(page, 1);
  assert.deepEqual(await volumeSets(page), [62], "the late client was not restored");

  // …but not once the arm has lapsed (minutes after the launch).
  await remember(page, { device1: 62 });
  await reboot(page, { playback: null, devices: [], spotifyReady: TIMED_OUT, delays: { ensure_spotify_ready: 800 } });
  await spawned(page);
  await page.locator(".cx-title", { hasText: "Sign in to Spotify" }).waitFor();
  await page.evaluate(() => window.audit.skewClock(5 * 60_000));
  await playingOn(page, await device(page, { volume_percent: 50 }));
  await wait(2000);
  assert.deepEqual(await volumeSets(page), [], "restored long after the launch");
  assert.equal(await remembered(page), 50);

  // An attempt that settled on another device withdraws the restore: Strata's
  // client, activated later, is left as it is.
  await remember(page, { device1: 62 });
  await reboot(page, {
    playback: null,
    spotifyReady: { ...LAUNCHED, device_name: "Audit Speaker", device_id: "device2" },
    delays: { ensure_spotify_ready: 800 },
  });
  await spawned(page);
  await page.locator(".np-line--artist").waitFor();
  await playingOn(page, await device(page, { volume_percent: 50 }));
  await wait(2000);
  assert.deepEqual(await volumeSets(page), [], "restored after Spotify settled elsewhere");

  // A Spotify the user started (launched: false, no launch event): never
  // touched; what it reports becomes the remembered volume.
  await remember(page, { device1: 62 });
  await reboot(page, { delays: { get_playback: 600 } });
  await page.locator(".np-line--artist").waitFor();
  await wait(2200);
  assert.deepEqual(await volumeSets(page), []);
  assert.equal(await remembered(page), 50);
}
