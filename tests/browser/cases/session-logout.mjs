// Private state is account-scoped and cleared on logout / account change,
// including a fetch still in flight when the account changes.
export default async function ({ page, assert, open, close, fixture, snapshot, calls, clearCalls }) {
  const privateKeys = () => page.evaluate(() => ({
    cache: Object.keys(localStorage).filter((k) => k.startsWith("strata.cache.")),
    lastPlayed: localStorage.getItem("strata.lastPlayed"),
    peek: localStorage.getItem("strata.peekPlaylist"),
    offsets: localStorage.getItem("strata.lyricOffsets"),
    choices: localStorage.getItem("strata.lyricChoice"),
    account: localStorage.getItem("strata.cacheAccount"),
    hadSession: localStorage.getItem("strata.hadSession"),
  }));

  // The boot snapshot can land before the session check; a later one is what
  // gets remembered.
  assert.equal(await page.evaluate(() => localStorage.getItem("strata.lastPlayed")), null, "nothing stored before the account is known");
  await snapshot({ progress_ms: 31000 });
  await open("library");
  await page.locator(".lib-tile__name", { hasText: "Synthetic Private Playlist" }).waitFor();
  await close();
  await page.evaluate(() => {
    window.audit.ui.getState().setPeekPlaylist({ id: "AuditPlaylist", name: "Synthetic Private Playlist" });
    localStorage.setItem("strata.lyricOffsets", JSON.stringify({ AuditTrack0: 300 }));
    localStorage.setItem("strata.lyricChoice", JSON.stringify({ AuditTrack0: { v: { provider: "lrclib", id: "1001", fingerprint: "a1a1a1a1a1a1a1a1" }, o: 300 } }));
  });
  let keys = await privateKeys();
  assert.ok(keys.cache.length >= 1 && keys.lastPlayed && keys.peek && keys.account === "audit" && keys.hadSession === "1", JSON.stringify(keys));
  assert.ok(JSON.parse(keys.lastPlayed).account === "audit", "last-played carries its account");

  await page.evaluate(() => {
    window.audit.ui.getState().setBackdropMode("ink");
    window.audit.ui.getState().setLikedDepth(1000);
  });
  await open("settings");
  await page.getByRole("tab", { name: "Account" }).click();
  await page.getByRole("button", { name: "Log out" }).click();
  await page.getByRole("button", { name: "Connect Spotify" }).waitFor();
  keys = await privateKeys();
  assert.deepEqual(keys, { cache: [], lastPlayed: null, peek: null, offsets: null, choices: null, account: null, hadSession: null });
  assert.deepEqual(
    await page.evaluate(() => [localStorage.getItem("strata.backdrop"), localStorage.getItem("strata.likedDepth")]),
    ["ink", "1000"],
    "machine preferences survive logout",
  );

  await clearCalls();
  await page.getByRole("button", { name: "Connect Spotify" }).click();
  await page.locator(".np-line--artist").waitFor();
  await open("library");
  await page.locator(".lib-empty", { hasText: "No playlists yet" }).waitFor();
  assert.equal(await page.locator(".lib-tile__name", { hasText: "Synthetic Private Playlist" }).count(), 0);
  assert.equal((await calls("get_my_playlists")).length, 1, "fresh fetch for the new account");
  await close();
  assert.equal((await privateKeys()).account, "audit-next");

  // B's own fresh cache from above would rightly be served — a revoke
  // empties it first, so the next open really fetches.
  const revoke = async () => {
    await page.evaluate(() => window.audit.player.getState().applySnapshot({ state: null, authorized: false, session: "revoked" }));
    await page.getByRole("button", { name: "Connect Spotify" }).waitFor();
    await page.getByRole("button", { name: "Connect Spotify" }).click();
    await page.locator(".np-line--artist").waitFor();
  };
  await revoke();
  await page.evaluate(() => sessionStorage.setItem("audit.account", "audit")); // the fixture serves A's data
  await fixture({ delays: { get_my_playlists: 1500 } });
  await clearCalls();
  await open("library");
  await page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "get_my_playlists"));
  await close();
  await revoke(); // signs back in as audit-next while A's response is still pending
  await open("library");
  // B's answer shows: A's, asked for earlier, has landed by then too.
  await page.locator(".lib-empty", { hasText: "No playlists yet" }).waitFor();
  assert.equal(await page.locator(".lib-tile__name", { hasText: "Synthetic Private Playlist" }).count(), 0, "A's late response discarded");
  assert.equal((await calls("get_my_playlists")).length, 2);
  assert.deepEqual((await privateKeys()).cache.filter((k) => k.includes(".audit.")), [], "nothing persisted under A");
}
