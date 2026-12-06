// B09: when Strata's own desktop client launched but is signed out, the
// pill offers to show Spotify's window; the retry re-checks readiness, and
// the pill reflects the live device list after it (no stale message).
export default async function ({ page, assert, calls, clearCalls, shot }) {
  // No live device: the session retired and nothing is listed.
  await page.evaluate(() => {
    window.audit.set({
      devices: [],
      spotifyReady: { ready: false, launched: true, device_name: null, device_id: null, message: "Spotify was launched but didn't connect in time.", needs_login: true },
    });
    window.audit.player.getState().applySnapshot({ state: null, authorized: true, session: "ok" });
  });
  const pill = page.locator(".pill");
  await pill.getByRole("button", { name: "Start Spotify" }).waitFor();
  await clearCalls();
  await pill.getByRole("button", { name: "Start Spotify" }).click();
  await pill.getByRole("button", { name: "Show Spotify" }).waitFor();
  assert.match(await pill.locator(".pill__main").textContent(), /signed out/);
  assert.equal((await calls("ensure_spotify_ready")).length, 1);
  await shot("needs-login");

  await clearCalls();
  await pill.getByRole("button", { name: "Show Spotify" }).click();
  await pill.getByRole("button", { name: "Retry" }).waitFor();
  assert.equal((await calls("show_spotify_for_login")).length, 1);
  assert.match(await pill.locator(".pill__main").textContent(), /Sign in to Spotify/);

  // Signed in now: the retry succeeds. With still no device listed the pill
  // says exactly that — not the old sign-in message.
  await page.evaluate(() => window.audit.set({ spotifyReady: { ready: true, launched: false, device_name: "Audit Computer", device_id: "device1", message: "ok", needs_login: false } }));
  await clearCalls();
  await pill.getByRole("button", { name: "Retry" }).click();
  await pill.getByRole("button", { name: "Start Spotify" }).waitFor();
  assert.equal(await pill.locator(".pill__main").textContent(), "Spotify isn't connected");
  assert.equal((await calls("ensure_spotify_ready")).length, 1);

  // A device listed: the next attempt re-reads the list and the pill goes.
  await page.evaluate(() => window.audit.set({ devices: window.audit.defaults.devices }));
  await pill.getByRole("button", { name: "Start Spotify" }).click();
  await pill.waitFor({ state: "detached" });
}
