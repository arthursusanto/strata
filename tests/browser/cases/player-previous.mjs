// B03: Previous restarts the song once ≥3s in (seek 0), goes back before
// that (previous_track) — paused and playing.
export default async function ({ page, assert, snapshot, calls, clearCalls, wait }) {
  const prev = page.getByRole("button", { name: "Previous" });
  const check = async (patch, expect) => {
    await snapshot(patch);
    await clearCalls();
    await prev.click();
    await wait(100);
    const seeks = await calls("seek");
    const prevs = await calls("previous_track");
    if (expect === "restart") {
      assert.equal(seeks.length, 1, `${JSON.stringify(patch)}: one seek`);
      assert.equal(seeks[0].args.positionMs, 0);
      assert.equal(prevs.length, 0, "no previous_track");
      assert.equal(await page.locator(".scrub__time").first().textContent(), "0:00", "optimistic restart");
    } else {
      assert.equal(prevs.length, 1, `${JSON.stringify(patch)}: previous_track`);
      assert.equal(seeks.length, 0, "no seek");
    }
  };
  await check({ progress_ms: 30000, is_playing: false }, "restart");
  await check({ progress_ms: 1000, is_playing: false }, "previous");
  await check({ progress_ms: 30000, is_playing: true }, "restart");
  await check({ progress_ms: 1000, is_playing: true }, "previous");
}
