// An unreachable session only shows a pill; a revoked one returns to the
// sign-in step (not first-time setup) and clears the account's private
// state.
export default async function ({ page, assert, wait, fixture, shot }) {
  const apply = (session) =>
    page.evaluate((session) => window.audit.player.getState().applySnapshot({ state: null, authorized: false, session }), session);
  const connect = page.getByRole("button", { name: "Connect Spotify" });

  await apply("unreachable");
  await page.locator(".pill").waitFor();
  assert.equal(await connect.count(), 0, "an unreachable session was signed out");

  assert.ok(await page.evaluate(() => localStorage.getItem("strata.lastPlayed")), "last-played written");
  await page.evaluate(() => localStorage.setItem("strata.likedContext", JSON.stringify({ account: "audit", uri: "spotify:playlist:AuditLiked" })));

  await apply("revoked");
  await connect.waitFor();
  assert.equal(await page.locator(".pill").count(), 0, "a pill on the sign-in step");
  await page.locator(".cx-step--current").waitFor();
  assert.equal(await page.locator(".cx-input, .cx-howto").count(), 0, "a returning user saw setup");
  await shot("login-gate");
  const left = await page.evaluate(() => ({
    hadSession: localStorage.getItem("strata.hadSession"),
    lastPlayed: localStorage.getItem("strata.lastPlayed"),
    cacheAccount: localStorage.getItem("strata.cacheAccount"),
    peek: localStorage.getItem("strata.peekPlaylist"),
    offsets: localStorage.getItem("strata.lyricOffsets"),
    choices: localStorage.getItem("strata.lyricChoice"),
    likedContext: localStorage.getItem("strata.likedContext"),
    cacheKeys: Object.keys(localStorage).filter((k) => k.startsWith("strata.cache.")),
  }));
  assert.deepEqual(left, { hadSession: null, lastPlayed: null, cacheAccount: null, peek: null, offsets: null, choices: null, likedContext: null, cacheKeys: [] });
  await page.waitForFunction(() => window.audit.palette.getState().coverUrl === null);

  await apply("revoked");
  await connect.waitFor();

  await page.evaluate(() => window.audit.set({ playback: null }));
  await fixture({ delays: { ensure_spotify_ready: 1500 } });
  await connect.click();
  await page.locator(".cx-step--done").first().waitFor();
  assert.equal(await page.locator(".canvas, .idle").count(), 0, "the canvas showed before Spotify was ready");
  assert.equal(await page.locator(".pill").count(), 0, "a Connecting pill instead of the connection page");
  await shot("relogin-connecting");

  await page.locator(".cx-card").waitFor({ state: "detached", timeout: 8000 });
  await page.locator(".canvas, .idle").first().waitFor();
  await wait(300);
  assert.equal(await page.locator(".pill").count(), 0);
  assert.equal(await page.evaluate(() => localStorage.getItem("strata.cacheAccount")), "audit-next");
}
