// A render crash shows the recover card with the window's own controls (the
// window is frameless), and Recover lands back on the canvas instead of
// re-crashing in the overlay that crashed (bug squash 2026-10-29).
export default async function ({ page, assert, shot }) {
  // The crash is the point here: React reports it, the guard catches it.
  page.removeAllListeners("pageerror");
  await page.evaluate(() => window.audit.ui.getState().openOverlay({ kind: "settings", section: "bogus" }));
  await page.locator(".ob-card").waitFor();
  assert.equal(await page.locator(".win-controls").count(), 1, "window controls on the crash card");
  await shot("card");
  await page.getByRole("button", { name: "Recover" }).click();
  await page.locator(".np-line--artist").waitFor();
  assert.equal(await page.locator(".ob-card").count(), 0, "recovered onto the canvas");
  assert.equal(await page.evaluate(() => window.audit.ui.getState().overlay), null);
}
