// Problems on the connection screen: each offers the action that helps, and
// the screen moves on by itself when Spotify turns up.
import { cardSettled, liveSnapshot, progress, reboot, watchBoots } from "../connect.mjs";

const failed = (patch) => ({ ready: false, launched: false, device_name: null, device_id: null, needs_login: false, ...patch });
const READY = { ready: true, launched: false, device_name: "Audit Computer", device_id: "device1", message: "ok", needs_login: false };

export default async function ({ page, geometry, assert, snapshot, calls, clearCalls, wait, shot }) {
  await snapshot({});
  await watchBoots(page);
  const title = page.locator(".cx-title");
  const pill = page.locator(".pill");
  const waitForCall = (cmd) => page.waitForFunction((cmd) => window.audit.calls.some((c) => c.cmd === cmd), cmd);
  const stayedClear = async (what) => {
    await wait(300);
    assert.equal(await pill.count(), 0, what);
  };

  await reboot(page, {
    playback: null,
    devices: [],
    spotifyReady: failed({ launched: true, needs_login: true, message: "Spotify was launched but didn't connect in time. Make sure you're logged into the Spotify desktop app." }),
  });
  await title.filter({ hasText: "Sign in to Spotify" }).waitFor();
  await page.locator(".cx-step--problem").waitFor();
  await cardSettled(page);
  await shot("signed-out");
  await clearCalls();
  await page.getByRole("button", { name: "Show Spotify" }).click();
  await waitForCall("show_spotify_for_login");
  await page.locator(".cx-primary", { hasText: "Retry" }).waitFor();

  await page.evaluate((ready) => window.audit.set({ devices: window.audit.defaults.devices, spotifyReady: ready }), READY);
  await page.locator(".np-line--artist").waitFor({ timeout: 8000 });
  assert.equal(await page.locator(".cx-card").count(), 0);
  await stayedClear("a stale pill after the automatic retry");

  await reboot(page, {
    playback: null,
    devices: [],
    delays: { ensure_spotify_ready: 1500 },
    spotifyReady: failed({ message: "Spotify is open but didn't connect in time. Make sure it's signed in." }),
  });
  await page.locator(".cx-card").waitFor();
  await progress(page, { stage: "launching", launch: "user_running" });
  await title.filter({ hasText: "Spotify hasn't come online" }).waitFor();
  await page.locator(".cx-primary", { hasText: "Retry" }).waitFor();
  await liveSnapshot(page);
  await page.locator(".np-line--artist").waitFor();
  assert.equal(await page.locator(".cx-card").count(), 0);
  assert.equal(await pill.count(), 0);

  await reboot(page, {
    playback: null,
    devices: [],
    delays: { ensure_spotify_ready: 1500 },
    spotifyReady: failed({ message: "Couldn't find the Spotify desktop app. Install it from spotify.com, then retry." }),
  });
  await page.locator(".cx-card").waitFor();
  await progress(page, { stage: "launching", launch: "protocol" });
  await title.filter({ hasText: "Spotify isn't installed" }).waitFor();
  await cardSettled(page);
  await shot("not-installed");
  // The tallest card fits the smallest and the largest window.
  for (const [W, H] of [[720, 520], [2560, 1440]]) {
    await page.setViewportSize({ width: W, height: H });
    const r = await page.evaluate(() => {
      const box = (sel) => document.querySelector(sel).getBoundingClientRect();
      const card = box(".cx-card");
      const bar = box(".top-right-bar");
      return { top: card.top, bottom: card.bottom, left: card.left, right: card.right, barBottom: bar.bottom, barLeft: bar.left };
    });
    assert.ok(r.top >= 0 && r.bottom <= H && r.left >= 0 && r.right <= W, `card off-window at ${W}x${H}: ${JSON.stringify(r)}`);
    assert.ok(r.top >= r.barBottom || r.right <= r.barLeft, `card under the window controls at ${W}x${H}: ${JSON.stringify(r)}`);
    await shot(`not-installed-${W}x${H}`);
  }
  await page.setViewportSize({ width: geometry.width, height: geometry.height });
  await clearCalls();
  await page.locator(".cx-primary", { hasText: "Get Spotify" }).click();
  await waitForCall("open_link");
  assert.deepEqual((await calls("open_link")).map((c) => c.args), [{ link: "download" }]);

  await page.getByRole("button", { name: "Continue to Strata" }).click();
  await pill.getByRole("button", { name: "Get Spotify" }).waitFor();
  assert.equal(await page.locator(".cx-card").count(), 0);
  await shot("continued");
  await liveSnapshot(page);
  await pill.waitFor({ state: "detached" });

  // A Free account: Spotify refuses the transfer, and no device changes that.
  const idle = await page.evaluate(() => window.audit.defaults.devices.map((d) => ({ ...d, is_active: false })));
  await reboot(page, {
    playback: null,
    devices: idle,
    spotifyReady: failed({ premium_required: true, message: "Spotify only lets apps control playback on Premium accounts." }),
  });
  await page.locator(".cx-primary", { hasText: "Get Premium" }).waitFor();
  await page.locator(".cx-step--problem").waitFor();
  await cardSettled(page);
  await shot("premium");
  await clearCalls();
  await page.locator(".cx-primary", { hasText: "Get Premium" }).click();
  await waitForCall("open_link");
  assert.deepEqual((await calls("open_link")).map((c) => c.args), [{ link: "premium" }]);
  await page.evaluate(() => window.audit.skewClock(120_000));
  await wait(3500); // the watch looks every 3 s
  assert.equal((await calls("ensure_spotify_ready")).length, 0, "retried a Premium refusal by itself");
  await page.getByRole("button", { name: "Continue to Strata" }).click();
  await pill.getByRole("button", { name: "Get Premium" }).waitFor();
}
