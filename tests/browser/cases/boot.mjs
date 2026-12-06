// Sanity: the app boots onto the now-playing canvas and the frame stays put.
export default async function ({ page, assert, shot }) {
  await shot("canvas");
  const frame = await page.evaluate(() => ({
    scrollLeft: document.querySelector(".app-frame").scrollLeft,
    title: document.querySelector(".art-col__title, .rest-hero__title, .art-portrait__title")?.textContent,
  }));
  assert.equal(frame.scrollLeft, 0);
  assert.equal(frame.title, "Synthetic Song 0");
}
