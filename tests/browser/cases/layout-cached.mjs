// The cached (session-retired) canvas — last-played track, frozen lyrics,
// then lyrics off — follows the same layout system as the live one.
import { checkNowPlaying, checkRestHero, resize } from "../layout.mjs";

const SIZES = [[720, 520], [1000, 720], [2560, 1440]];

export default async function (ctx) {
  const { page, assert, shot } = ctx;
  await page.evaluate(() => window.audit.player.getState().applySnapshot({ state: null, authorized: true, session: "ok" }));
  await page.locator(".lyric-line--active").waitFor();
  assert.equal(await page.locator(".scrub__time").first().textContent(), "0:30", "cached canvas shows the frozen position");
  for (const [W, H] of SIZES) {
    await resize(page, W, H);
    await checkNowPlaying(ctx, W, H);
    await shot(`${W}x${H}`);
  }
  await page.evaluate(() => window.audit.ui.getState().toggleLyrics());
  await page.locator(".rest-hero").waitFor();
  for (const [W, H] of SIZES) {
    await resize(page, W, H);
    await checkRestHero(ctx, W, H);
    await shot(`${W}x${H}-rest`);
  }
}
