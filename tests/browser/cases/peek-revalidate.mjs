// B25: the mounted drawer follows the shared cache — a fresh fetch by the
// Liked Songs page refreshes its rows without a second request, and opening the
// drawer after the TTL expired refetches.
export default async function ({ page, assert, open, close, calls }) {
  await page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "get_saved_tracks"));
  assert.equal((await calls("get_saved_tracks")).length, 1, "boot fetch");

  // The "server" copy changes; the cached list is fresh, so nothing notices.
  await page.evaluate(() => {
    window.audit.tracks[0] = { ...window.audit.tracks[0], name: "Changed Song 0" };
  });
  await page.evaluate(() => window.audit.ui.getState().setPeekOpen(true));
  const first = page.locator(".peek__row-title").first();
  await first.waitFor();
  assert.equal(await first.innerText(), "Synthetic Song 0");
  assert.equal((await calls("get_saved_tracks")).length, 1, "fresh entry: no refetch on open");
  await page.evaluate(() => window.audit.ui.getState().setPeekOpen(false));

  // TTL expired; the Liked Songs page revalidates the list its Play uses,
  // and the (mounted, closed) drawer picks the new list up through the
  // shared cache.
  await page.evaluate(() => window.audit.skewClock(6 * 60_000));
  await open({ kind: "spotify", page: { kind: "liked" } });
  await page.waitForFunction(() => window.audit.calls.filter((c) => c.cmd === "get_saved_tracks").length === 2);
  await close();
  await page.evaluate(() => window.audit.ui.getState().setPeekOpen(true));
  await page.locator(".peek__row-title", { hasText: "Changed Song 0" }).waitFor();
  assert.equal((await calls("get_saved_tracks")).length, 2, "drawer refreshed without a second fetch");
  await page.evaluate(() => window.audit.ui.getState().setPeekOpen(false));

  // Opening after another expiry revalidates from the drawer itself.
  await page.evaluate(() => {
    window.audit.tracks[0] = { ...window.audit.tracks[0], name: "Changed Again 0" };
    window.audit.skewClock(6 * 60_000);
  });
  await page.evaluate(() => window.audit.ui.getState().setPeekOpen(true));
  await page.locator(".peek__row-title", { hasText: "Changed Again 0" }).waitFor();
  assert.equal((await calls("get_saved_tracks")).length, 3, "expired entry: opening refetched");
}
