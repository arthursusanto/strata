// B10: a revoked session returns to the login gate (with the expired
// message) and clears private state; an unreachable one only shows the
// reconnecting pill.
export default async function ({ page, assert, shot }) {
  const apply = (session) =>
    page.evaluate((session) => window.audit.player.getState().applySnapshot({ state: null, authorized: false, session }), session);

  await apply("unreachable");
  await page.locator(".pill", { hasText: "reconnecting" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Connect Spotify" }).count(), 0);

  // Something private is remembered before the revoke.
  assert.ok(await page.evaluate(() => localStorage.getItem("strata.lastPlayed")), "last-played written");
  assert.equal(await page.evaluate(() => localStorage.getItem("strata.hadSession")), "1");
  await page.evaluate(() => localStorage.setItem("strata.likedContext", JSON.stringify({ account: "audit", uri: "spotify:playlist:AuditLiked" })));

  await apply("revoked");
  await page.getByRole("button", { name: "Connect Spotify" }).waitFor();
  assert.equal(await page.locator(".pill").count(), 0, "no reconnecting pill");
  assert.match(await page.locator(".cx-title").textContent(), /Sign in again/);
  assert.match(await page.locator(".cx-lead").textContent(), /sign-in has expired/);
  assert.match(await page.locator(".cx-step--current").textContent(), /Sign-in expired/);
  assert.equal(await page.locator(".cx-step", { hasText: "developer app" }).count(), 0, "a returning user saw setup");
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
  // Nor do the old account's album colours tint the sign-in page.
  await page.waitForFunction(() => window.audit.palette.getState().coverUrl === null);

  // A further revoked event (the loop keeps reporting it) changes nothing;
  // reconnecting brings the canvas back with live state.
  await apply("revoked");
  await page.getByRole("button", { name: "Connect Spotify" }).click();
  await page.locator(".np-line--artist").waitFor();
  assert.equal(await page.locator(".pill").count(), 0);
  assert.equal(await page.evaluate(() => localStorage.getItem("strata.cacheAccount")), "audit-next");
}
