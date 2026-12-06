// B20: scrub bar and volume are keyboard sliders (Left/Right ±5s / ±5%,
// Home/End) with proper ARIA values.
export default async function ({ page, assert, calls, clearCalls, wait }) {
  const scrub = page.getByRole("slider", { name: "Playback position" });
  const vol = page.getByRole("slider", { name: "Volume" });
  assert.equal(await scrub.getAttribute("aria-valuemin"), "0");
  assert.equal(await scrub.getAttribute("aria-valuemax"), "180000");
  assert.equal(await scrub.getAttribute("aria-valuenow"), "30000");
  assert.equal(await scrub.getAttribute("aria-valuetext"), "0:30");
  assert.equal(await vol.getAttribute("aria-valuenow"), "50");

  const lastSeek = async () => {
    await wait(400);
    const s = await calls("seek");
    return s[s.length - 1]?.args.positionMs;
  };
  await scrub.focus();
  await clearCalls();
  await page.keyboard.press("ArrowRight");
  assert.equal(await scrub.getAttribute("aria-valuenow"), "35000", "shown position moves at once");
  assert.equal(await lastSeek(), 35000);
  await page.keyboard.press("ArrowLeft");
  assert.equal(await lastSeek(), 30000);
  await page.keyboard.press("End");
  assert.equal(await lastSeek(), 180000);
  await page.keyboard.press("Home");
  assert.equal(await lastSeek(), 0);
  assert.equal(await page.locator(".scrub__time").first().textContent(), "0:00");

  const lastVolume = async () => {
    await wait(400);
    const v = await calls("set_volume");
    return v[v.length - 1]?.args.percent;
  };
  await vol.focus();
  await clearCalls();
  await page.keyboard.press("ArrowRight");
  assert.equal(await vol.getAttribute("aria-valuenow"), "55", "shown volume moves at once");
  assert.equal(await lastVolume(), 55);
  await page.keyboard.press("ArrowDown");
  assert.equal(await lastVolume(), 50);
  await page.keyboard.press("End");
  assert.equal(await lastVolume(), 100);
  await page.keyboard.press("Home");
  assert.equal(await lastVolume(), 0);
  // A burst of repeats is one command.
  await clearCalls();
  for (let i = 0; i < 6; i++) await page.keyboard.press("ArrowUp");
  await wait(400);
  const burst = await calls("set_volume");
  assert.equal(burst.length, 1);
  assert.equal(burst[0].args.percent, 30);
}
