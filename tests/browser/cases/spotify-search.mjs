// The search page's search box is the page's own (injected by
// spotify_view.js). Strata's side: the box reports each search
// (`spotify-view://query`) and Strata only remembers it.
export default async function ({ page, assert, calls, clearCalls }) {
  const panel = page.locator(".spotify-panel");
  const shown = async () => (await calls("show_spotify_view")).map((c) => c.args.page);
  const query = (q) => page.evaluate((q) => window.audit.emit("spotify-view://query", q), q);
  const waitShow = () => page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "show_spotify_view"));
  const mouseBack = () => page.evaluate(() => window.dispatchEvent(new PointerEvent("pointerup", { button: 3 })));

  await page.keyboard.press("Control+k");
  await page.locator('.spotify-panel[aria-label="Search"]').waitFor();
  await waitShow();
  assert.deepEqual(await shown(), [{ kind: "search", query: "" }]);

  await clearCalls();
  await query("daft punk");
  await page.waitForFunction(() => window.audit.ui.getState().searchQuery === "daft punk");
  await query("daft punk live");
  await page.waitForFunction(() => window.audit.ui.getState().searchQuery === "daft punk live");
  const sent = await page.evaluate(() =>
    window.audit.calls.map((c) => c.cmd).filter((c) => c === "show_spotify_view" || c === "navigate_spotify_view"));
  assert.deepEqual(sent, [], "the page's own searches never round-trip through Strata");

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

  await query("");
  await page.waitForFunction(() => window.audit.ui.getState().searchQuery === "");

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
