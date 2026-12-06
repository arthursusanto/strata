// The search page's search box is the page's own (injected by
// spotify_view.js, which searches in place — scripts/probe-spotify-view.mjs
// covers typing). Strata's side: Ctrl+K and the top bar open the search page
// blank, the box reports each search (`spotify-view://query`) and Strata only
// remembers it — it never navigates the page itself — and mouse-back to the
// search page reopens it on that search. A fresh open starts blank again.
export default async function ({ page, assert, calls, clearCalls, wait }) {
  const panel = page.locator(".spotify-panel");
  const shown = async () => (await calls("show_spotify_view")).map((c) => c.args.page);
  const query = (q) => page.evaluate((q) => window.audit.emit("spotify-view://query", q), q);
  const searchQuery = () => page.evaluate(() => window.audit.ui.getState().searchQuery);
  const waitShow = () => page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "show_spotify_view"));
  const mouseBack = () => page.evaluate(() => window.dispatchEvent(new PointerEvent("pointerup", { button: 3 })));

  await page.keyboard.press("Control+k");
  await page.locator('.spotify-panel[aria-label="Search"]').waitFor();
  await waitShow();
  assert.deepEqual(await shown(), [{ kind: "search", query: "" }]);

  // The page searched: remembered, and nothing sent back to the page.
  await clearCalls();
  await query("daft punk");
  await page.waitForFunction(() => window.audit.ui.getState().searchQuery === "daft punk");
  await query("daft punk live");
  await wait(400);
  assert.equal(await searchQuery(), "daft punk live");
  const sent = await page.evaluate(() =>
    window.audit.calls.map((c) => c.cmd).filter((c) => c === "show_spotify_view" || c === "navigate_spotify_view"));
  assert.deepEqual(sent, [], "the page's own searches never round-trip through Strata");

  // Away and back with the mouse: close, open an artist from the canvas, then
  // back twice — the search page returns on its last search.
  await page.evaluate(() => window.audit.ui.getState().closeOverlay());
  await panel.waitFor({ state: "detached" });
  await page.locator(".np-line--artist").getByRole("button", { name: "First Artist" }).click();
  await page.locator('.spotify-panel[aria-label="First Artist"]').waitFor();
  await mouseBack();
  await panel.waitFor({ state: "detached" });
  await clearCalls();
  await mouseBack();
  await page.locator('.spotify-panel[aria-label="Search"]').waitFor();
  await waitShow();
  assert.deepEqual(await shown(), [{ kind: "search", query: "daft punk live" }], "history reopens the last search");

  // A cleared box is the browse page, and is remembered as such.
  await query("");
  await page.waitForFunction(() => window.audit.ui.getState().searchQuery === "");

  // A fresh open (Ctrl+K from the canvas) starts blank whatever was searched.
  await query("stale");
  await page.waitForFunction(() => window.audit.ui.getState().searchQuery === "stale");
  await page.keyboard.press("Control+k"); // the search page is open: Ctrl+K closes it
  await panel.waitFor({ state: "detached" });
  await clearCalls();
  await page.keyboard.press("Control+k");
  await page.locator('.spotify-panel[aria-label="Search"]').waitFor();
  await waitShow();
  assert.deepEqual(await shown(), [{ kind: "search", query: "" }], "a fresh open is blank");
}
