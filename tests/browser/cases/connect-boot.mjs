// The connection screen at boot. An instant connect never shows it (straight
// to the canvas, on both boot paths); a slow launch walks its steps from the
// backend's progress events, then hands over to the canvas when Spotify is
// ready.
import { cardSettled, progress, reboot, watchBoots } from "../connect.mjs";

export default async function ({ page, assert, snapshot, shot }) {
  await snapshot({}); // remembered: the screen previews the last-played track
  await watchBoots(page);

  // No playback to report: ensure_spotify_ready's answer alone ends the boot.
  for (const firstLogin of [false, true]) {
    await reboot(page, { playback: null }, { firstLogin });
    await page.locator(".np-line--artist").waitFor();
    await page.waitForTimeout(500); // well past the card's appearance delay
    assert.equal(await page.evaluate(() => window.cxSeen), false, `card flashed (firstLogin ${firstLogin})`);
    assert.equal(await page.locator(".pill").count(), 0);
  }

  // A slow launch: the card appears and follows the backend.
  await reboot(page, { playback: null, delays: { ensure_spotify_ready: 8000 } });
  const card = page.locator(".cx-card");
  await card.waitFor();
  assert.equal(await page.locator(".np-line--artist").count(), 0, "no canvas pretending to be ready");
  const step = (n) => page.locator(".cx-step").nth(n);
  await page.locator(".cx-step--done", { hasText: "Signed in as Audit User" }).waitFor();
  assert.match(await step(1).getAttribute("class"), /cx-step--active/);
  assert.match(await page.locator(".cx-resume__track").textContent(), /Synthetic Song 0/);

  await progress(page, { stage: "checking" });
  await step(1).locator(".cx-step__detail", { hasText: "Looking for Spotify" }).waitFor();
  await progress(page, { stage: "launching", launch: "spawned" });
  await step(1).locator(".cx-step__detail", { hasText: "Starting Spotify in the background…" }).waitFor();
  assert.equal(await page.locator(".cx-help").count(), 0, "no help before the step is slow");
  await progress(page, { stage: "waiting", elapsed_ms: 12000 });
  await step(1).locator(".cx-step__detail", { hasText: "0:12" }).waitFor();
  await page.locator(".cx-help", { hasText: "can take a minute" }).waitFor();
  await cardSettled(page);
  await shot("waiting");

  await progress(page, { stage: "activating", device: "Audit Computer" });
  await step(2).locator(".cx-step__detail", { hasText: "Switching playback to Audit Computer…" }).waitFor();
  assert.match(await step(1).getAttribute("class"), /cx-step--done/);
  assert.match(await step(2).getAttribute("class"), /cx-step--active/);
  await page.getByRole("button", { name: "Continue to Strata" }).waitFor();

  // Ready: the canvas takes over, nothing left behind.
  await page.locator(".np-line--artist").waitFor({ timeout: 10000 });
  assert.equal(await card.count(), 0);
  assert.equal(await page.locator(".pill").count(), 0);
}
