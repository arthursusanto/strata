// The scrub bar and the volume are keyboard sliders (Left/Right ±5s / ±5%,
// Home/End) with proper ARIA values.
export default async function ({ page, assert, calls, clearCalls }) {
  const scrub = page.getByRole("slider", { name: "Playback position" });
  const vol = page.getByRole("slider", { name: "Volume" });
  assert.equal(await scrub.getAttribute("aria-valuemin"), "0");
  assert.equal(await scrub.getAttribute("aria-valuemax"), "180000");
  assert.equal(await scrub.getAttribute("aria-valuenow"), "30000");
  assert.equal(await scrub.getAttribute("aria-valuetext"), "0:30");
  assert.equal(await vol.getAttribute("aria-valuenow"), "50");

  /** The command goes out a moment after the key: wait for it. */
  const sends = (cmd, field, value) =>
    page.waitForFunction(({ cmd, field, value }) => window.audit.calls.filter((c) => c.cmd === cmd).at(-1)?.args[field] === value, { cmd, field, value });
  const seeks = (ms) => sends("seek", "positionMs", ms);
  const volume = (percent) => sends("set_volume", "percent", percent);
  await scrub.focus();
  await clearCalls();
  await page.keyboard.press("ArrowRight");
  assert.equal(await scrub.getAttribute("aria-valuenow"), "35000", "shown position moves at once");
  await seeks(35000);
  await page.keyboard.press("ArrowLeft");
  await seeks(30000);
  await page.keyboard.press("End");
  await seeks(180000);
  await page.keyboard.press("Home");
  await seeks(0);
  assert.equal(await page.locator(".scrub__time").first().textContent(), "0:00");

  await vol.focus();
  await clearCalls();
  await page.keyboard.press("ArrowRight");
  assert.equal(await vol.getAttribute("aria-valuenow"), "55", "shown volume moves at once");
  await volume(55);
  await page.keyboard.press("ArrowDown");
  await volume(50);
  await page.keyboard.press("End");
  await volume(100);
  await page.keyboard.press("Home");
  await volume(0);
  await clearCalls();
  for (let i = 0; i < 6; i++) await page.keyboard.press("ArrowUp");
  await volume(30);
  assert.equal((await calls("set_volume")).length, 1);
}
