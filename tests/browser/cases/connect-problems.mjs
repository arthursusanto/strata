// Problems on the connection screen: each offers the action that helps, the
// screen keeps watching, and it moves on by itself when Spotify turns up —
// with no stale pill left behind. "Continue to Strata" hands the state to
// an accurate pill.
import { cardSettled, liveSnapshot, progress, reboot, watchBoots } from "../connect.mjs";

const failed = (patch) => ({ ready: false, launched: false, device_name: null, device_id: null, needs_login: false, ...patch });
const READY = { ready: true, launched: false, device_name: "Audit Computer", device_id: "device1", message: "ok", needs_login: false };

export default async function ({ page, geometry, assert, snapshot, calls, clearCalls, shot }) {
  await snapshot({});
  await watchBoots(page);
  const title = page.locator(".cx-title");
  const waitForCall = (cmd) => page.waitForFunction((cmd) => window.audit.calls.some((c) => c.cmd === cmd), cmd);

  // Strata's own client never registered (signed out).
  await reboot(page, {
    playback: null,
    devices: [],
    spotifyReady: failed({ launched: true, needs_login: true, message: "Spotify was launched but didn't connect in time. Make sure you're logged into the Spotify desktop app." }),
  });
  await title.filter({ hasText: "Sign in to Spotify" }).waitFor();
  assert.match(await page.locator(".cx-step--problem").textContent(), /not signed in/);
  await cardSettled(page);
  await shot("signed-out");
  await clearCalls();
  await page.getByRole("button", { name: "Show Spotify" }).click();
  await page.locator(".cx-step__detail", { hasText: "Waiting for you to sign in" }).waitFor();
  assert.equal((await calls("show_spotify_for_login")).length, 1);
  await page.locator(".cx-primary", { hasText: "Retry" }).waitFor();

  // It registers late (signed in now): the watch finds it, retries once by
  // itself, and the canvas takes over with no pill.
  await clearCalls();
  await page.evaluate((ready) => window.audit.set({ devices: window.audit.defaults.devices, spotifyReady: ready }), READY);
  await page.locator(".np-line--artist").waitFor({ timeout: 8000 });
  assert.equal(await page.locator(".cx-card").count(), 0);
  assert.equal((await calls("ensure_spotify_ready")).length, 1, "one automatic retry");
  await page.waitForTimeout(300);
  assert.equal(await page.locator(".pill").count(), 0, "no stale pill");

  // The user's own Spotify is open but never came online; then it starts
  // playing — one snapshot is enough to move on.
  await reboot(page, {
    playback: null,
    devices: [],
    delays: { ensure_spotify_ready: 2500 },
    spotifyReady: failed({ message: "Spotify is open but didn't connect in time. Make sure it's signed in." }),
  });
  await page.locator(".cx-card").waitFor();
  await progress(page, { stage: "launching", launch: "user_running" });
  await page.locator(".cx-step__detail", { hasText: "Waiting for your Spotify to come online" }).waitFor();
  await title.filter({ hasText: "Spotify hasn't come online" }).waitFor();
  await page.locator(".cx-primary", { hasText: "Retry" }).waitFor();
  await liveSnapshot(page);
  await page.locator(".np-line--artist").waitFor();
  assert.equal(await page.locator(".cx-card").count(), 0);
  assert.equal(await page.locator(".pill").count(), 0);

  // Not installed: the help says so while it waits, Get Spotify opens the
  // download page, and Continue to Strata leaves an accurate pill.
  await reboot(page, {
    playback: null,
    devices: [],
    delays: { ensure_spotify_ready: 2500 },
    spotifyReady: failed({ message: "Couldn't find the Spotify desktop app. Install it from spotify.com, then retry." }),
  });
  await page.locator(".cx-card").waitFor();
  await progress(page, { stage: "launching", launch: "protocol" });
  await page.locator(".cx-help", { hasText: "isn't installed where it usually lives" }).waitFor();
  await page.locator(".cx-link", { hasText: "Get Spotify" }).waitFor();
  await title.filter({ hasText: "Spotify isn't installed" }).waitFor();
  await cardSettled(page);
  await shot("not-installed");
  // The tallest card fits the smallest and the largest window, clear of the
  // window controls.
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
  const pill = page.locator(".pill");
  await pill.waitFor();
  assert.equal(await page.locator(".cx-card").count(), 0);
  assert.equal(await pill.locator(".pill__main").textContent(), "Spotify isn't installed");
  await pill.getByRole("button", { name: "Get Spotify" }).waitFor();
  await shot("continued");
  // Installed and started by hand: the first live snapshot clears the pill.
  await liveSnapshot(page);
  await pill.waitFor({ state: "detached" });
}
