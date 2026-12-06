// Settings › Playback › Spotify app: Strata's own hidden client can be shown
// (its settings live there) and tucked away again; a Spotify the user
// started is only brought to the front; none running offers to start it.
// When the shown Spotify is closed and its device disappears, the canvas
// pill and the toggle both say so. The connection page's "hasn't come
// online" problem offers to bring the user's Spotify forward.
import { cardSettled, reboot, watchBoots } from "../connect.mjs";

export default async function ({ page, assert, calls, clearCalls, open, close, shot }) {
  const row = page.locator(".set-row", { hasText: "Spotify desktop app" });
  const waitForCall = (cmd) => page.waitForFunction((cmd) => window.audit.calls.some((c) => c.cmd === cmd), cmd);

  await open({ kind: "settings", section: "playback" });
  await row.getByRole("button", { name: "Show" }).waitFor();
  assert.match(await row.textContent(), /Running hidden behind Strata/);
  await page.locator(".set-hint", { hasText: "Audio quality, volume normalization" }).waitFor();

  // Show: the window comes up, the toggle turns to Hide with where Settings is.
  await clearCalls();
  await row.getByRole("button", { name: "Show" }).click();
  await row.getByRole("button", { name: "Hide" }).waitFor();
  assert.equal((await calls("show_spotify_window")).length, 1);
  assert.match(await row.textContent(), /Ctrl and comma/);
  assert.match(await row.textContent(), /closing its window quits Spotify/);
  await shot("shown");

  // Hide: tucked away again.
  await row.getByRole("button", { name: "Hide" }).click();
  await row.getByRole("button", { name: "Show" }).waitFor();
  assert.equal((await calls("hide_spotify_window")).length, 1);

  // The toggle keeps up with Spotify's own side (the poll): the user's own
  // Spotify can only be brought forward, never hidden.
  await page.evaluate(() => window.audit.set({ spotifyWindow: { running: true, managed: false, shown: false } }));
  await row.getByRole("button", { name: "Bring to front" }).waitFor({ timeout: 4000 });
  assert.equal(await row.getByRole("button", { name: "Hide" }).count(), 0);
  assert.match(await row.textContent(), /opened this Spotify yourself/);
  await clearCalls();
  await row.getByRole("button", { name: "Bring to front" }).click();
  await waitForCall("show_spotify_window");
  await shot("user-running");

  // Shown, then the user closes Spotify's window: Spotify quits, its device
  // goes. The toggle offers to start it; the canvas pill says it's gone.
  await page.evaluate(() => window.audit.set({ spotifyWindow: { running: true, managed: true, shown: true } }));
  await row.getByRole("button", { name: "Hide" }).waitFor({ timeout: 4000 });
  await page.evaluate(() => {
    window.audit.set({ spotifyWindow: { running: false, managed: false, shown: false }, devices: [] });
    window.audit.player.getState().applySnapshot({ state: null, authorized: true, session: "ok" });
  });
  await row.getByRole("button", { name: "Start Spotify" }).waitFor({ timeout: 4000 });
  assert.match(await row.textContent(), /Not running/);
  await shot("not-running");
  await close();
  const pill = page.locator(".pill");
  await pill.getByRole("button", { name: "Start Spotify" }).waitFor();
  assert.equal(await pill.locator(".pill__main").textContent(), "Spotify isn't connected");

  // The connection page: the user's own Spotify never came online — Show
  // Spotify brings its window forward so they can see why.
  await watchBoots(page);
  await reboot(page, {
    playback: null,
    devices: [],
    delays: { ensure_spotify_ready: 1500 },
    spotifyWindow: { running: true, managed: false, shown: false },
    spotifyReady: { ready: false, launched: false, device_name: null, device_id: null, needs_login: false, premium_required: false, message: "Spotify is open but didn't connect in time. Make sure it's signed in." },
  });
  await page.locator(".cx-card").waitFor();
  await page.evaluate(() => window.audit.emit("spotify://connect", { stage: "launching", launch: "user_running", this_computer: "AUDIT" }));
  await page.locator(".cx-title", { hasText: "Spotify hasn't come online" }).waitFor();
  await cardSettled(page);
  await clearCalls();
  await page.locator(".cx-link", { hasText: "Show Spotify" }).click();
  await waitForCall("show_spotify_window");
  assert.equal((await calls("show_spotify_for_login")).length, 0, "the user's Spotify isn't a login handoff");
}
