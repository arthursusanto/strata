// Settings → Appearance lists the three backdrops with album-coloured
// previews; choosing one swaps the field at once and survives a restart.
export default async function ({ page, assert, open, close, shot }) {
  await open({ kind: "settings", section: "appearance" });
  const rows = page.locator(".set-panel__body .set-row");
  await rows.first().waitFor();
  assert.deepEqual(
    await rows.locator(".set-row__name").allTextContents(),
    ["Ink blobs", "Living gradient", "Aurora"],
  );
  assert.equal(await page.getByRole("button", { name: /^Ink blobs/ }).getAttribute("aria-pressed"), "true");

  // The previews paint with the album's swatches.
  const sw = await page.evaluate(() => {
    const group = document.querySelector(".set-panel__body .set-group");
    return {
      vars: [0, 1, 2, 3].map((i) => group.style.getPropertyValue(`--sw-${i}`)),
      swatches: window.audit.palette.getState().swatches,
      sizes: [...group.querySelectorAll(".set-row__swatch")].map((el) => {
        const r = el.getBoundingClientRect();
        return [Math.round(r.width), Math.round(r.height), getComputedStyle(el).backgroundImage !== "none"];
      }),
    };
  });
  assert.deepEqual(sw.vars, [0, 1, 2, 3].map((i) => sw.swatches[i % sw.swatches.length]));
  assert.equal(sw.sizes.length, 3);
  for (const [w, h, painted] of sw.sizes) assert.ok(w >= 38 && h >= 26 && painted, `swatch ${w}x${h} ${painted}`);
  await shot("appearance");

  // Choosing a backdrop swaps the field and is stored.
  for (const [name, mode] of [["Living gradient", "mesh"], ["Aurora", "aurora"]]) {
    await page.getByRole("button", { name: new RegExp(`^${name}`) }).click();
    await page.locator(`.field-canvas--${mode}`).waitFor();
    assert.equal(await page.locator(".ink-canvas").count(), 0);
    assert.equal(await page.locator(`.app-wash--${mode}`).count(), 1);
    assert.equal(await page.getByRole("button", { name: new RegExp(`^${name}`) }).getAttribute("aria-pressed"), "true");
    assert.equal(await page.evaluate(() => localStorage.getItem("strata.backdrop")), mode);
    await shot(`chose-${mode}`);
  }
  await close();

  // A restart comes back on the chosen backdrop.
  await page.reload();
  await page.locator(".np-line--artist").waitFor();
  assert.equal(await page.evaluate(() => window.audit.ui.getState().backdropMode), "aurora");
  await page.locator(".field-canvas--aurora").waitFor();

  // And back to ink.
  await open({ kind: "settings", section: "appearance" });
  await page.getByRole("button", { name: /^Ink blobs/ }).click();
  await page.locator(".ink-canvas").waitFor();
  assert.equal(await page.locator(".field-canvas").count(), 0);
  assert.equal(await page.evaluate(() => localStorage.getItem("strata.backdrop")), "ink");
}
