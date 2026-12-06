// A session revoked mid-run starts the boot over. While the login gate
// shows, nothing polls for devices; the next sign-in goes through the
// connection page exactly as a fresh one does (logout → login), not straight
// onto a canvas with a "Connecting…" pill.
export default async function ({ page, assert, wait, calls, clearCalls, fixture, shot }) {
  const problem = () =>
    page.evaluate(() => window.audit.connect.setState({ failure: { problem: "timed-out", message: "Spotify hasn't come online" }, attempting: false }));

  // A standing problem polls for devices every few seconds (the control).
  await page.evaluate(() => window.audit.set({ devices: [] }));
  await problem();
  await clearCalls();
  await wait(3500);
  assert.ok((await calls("get_devices")).length >= 1, "the watch did not poll on the canvas");

  // Revoked: the login gate, and the polling stops — even for a problem an
  // attempt still in flight would record there.
  await page.evaluate(() => window.audit.player.getState().applySnapshot({ state: null, authorized: false, session: "revoked" }));
  await page.getByRole("button", { name: "Connect Spotify" }).waitFor();
  assert.equal(await page.evaluate(() => window.audit.connect.getState().bootDone), false, "the boot was not reset");
  await problem();
  await clearCalls();
  await wait(3500);
  assert.equal((await calls("get_devices")).length, 0, "polled for devices at the login gate");

  // Sign in again while Spotify is slow to get ready: the connection page.
  await page.evaluate(() => window.audit.set({ playback: null, devices: window.audit.defaults.devices }));
  await fixture({ delays: { ensure_spotify_ready: 3000 } });
  await page.getByRole("button", { name: "Connect Spotify" }).click();
  await page.locator(".cx-card").waitFor();
  assert.equal(await page.locator(".canvas, .idle").count(), 0, "the canvas showed before Spotify was ready");
  assert.equal(await page.locator(".pill").count(), 0, "a Connecting pill instead of the connection page");
  await page.locator(".cx-step--done", { hasText: "Signed in as Next Audit User" }).waitFor();
  await shot("relogin-connecting");

  // Ready: the canvas takes over, nothing left behind.
  await page.locator(".cx-card").waitFor({ state: "detached", timeout: 8000 });
  await page.locator(".canvas, .idle").first().waitFor();
  await wait(300);
  assert.equal(await page.locator(".pill").count(), 0);
}
