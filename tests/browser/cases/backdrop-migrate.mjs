// The retired "cover" backdrop: a profile that still stores it boots into the
// default (ink) and the stale value is dropped, not carried forward.
export const manualBoot = true;

export default async function ({ page, assert, boot, shot }) {
  await page.addInitScript(() => {
    if (!sessionStorage.getItem("audit.migrated")) {
      sessionStorage.setItem("audit.migrated", "1");
      localStorage.setItem("strata.backdrop", "cover");
    }
  });
  await boot();
  assert.equal(await page.evaluate(() => window.audit.ui.getState().backdropMode), "ink");
  await page.locator(".ink-canvas").waitFor();
  assert.equal(await page.locator(".app-wash--ink").count(), 1);
  assert.equal(await page.evaluate(() => localStorage.getItem("strata.backdrop")), null, "stale value dropped");
  await shot("migrated");

  // An unknown value is treated the same way.
  await page.evaluate(() => localStorage.setItem("strata.backdrop", "glow"));
  await page.reload();
  await page.locator(".np-line--artist").waitFor();
  assert.equal(await page.evaluate(() => window.audit.ui.getState().backdropMode), "ink");
  assert.equal(await page.evaluate(() => localStorage.getItem("strata.backdrop")), null);
}
