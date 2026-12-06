// The canvas follows the window. At every size, with lyrics and without:
// nothing overflows or collides with the chrome.
import { SIZES, checkNowPlaying, checkRestHero, near, rects, resize, settle } from "../layout.mjs";

export default async function (ctx) {
  const { page, assert, shot } = ctx;
  await page.locator(".lyric-line--active").waitFor();
  const growing = (runs, keys) => {
    for (let i = 1; i < runs.length; i++) {
      const a = runs[i - 1], b = runs[i];
      for (const k of keys) assert.ok(k(b) >= k(a), `not monotonic between ${a.W}x${a.H} and ${b.W}x${b.H}`);
    }
  };

  const playing = [];
  for (const [W, H] of SIZES) {
    await resize(page, W, H);
    const m = await checkNowPlaying(ctx, W, H);
    playing.push({ W, H, ...m });
    await shot(`${W}x${H}`);
    if (![720, 1000, 2560].includes(W)) continue;

    await page.evaluate(() => window.audit.ui.getState().setPeekOpen(true));
    await settle(page, ".peek");
    const open = (await rects(page, { peek: ".peek" })).peek;
    assert.ok(near(open.right, W) && open.top > m.bar.bottom && open.bottom < m.scrub.top, `open drawer at ${W}x${H}: ${JSON.stringify(open)}`);
    await shot(`${W}x${H}-drawer`);
    // The row menu anchors at the pointer even though the drawer is zoomed.
    const row = (await rects(page, { r: ".peek__row:nth-child(3)" })).r;
    const clickY = row.top + row.height / 2;
    await page.mouse.click(row.left + 20, clickY, { button: "right" });
    const menu = (await rects(page, { m: ".peek__menu--ctx" })).m;
    assert.ok(menu && near(menu.top, clickY, 2), `row menu at ${menu?.top}, clicked at ${clickY}`);
    await page.keyboard.press("Escape");
    await page.evaluate(() => window.audit.ui.getState().setPeekOpen(false));
    await settle(page, ".peek");
  }
  growing(playing, [(r) => r.font, (r) => r.cover.width, (r) => r.gap, (r) => r.scrubWidth]);

  await page.evaluate(() => window.audit.ui.getState().toggleLyrics());
  await page.locator(".rest-hero").waitFor();
  const resting = [];
  for (const [W, H] of SIZES) {
    await resize(page, W, H);
    resting.push({ W, H, ...(await checkRestHero(ctx, W, H)) });
    await shot(`${W}x${H}-rest`);
  }
  growing(resting, [(r) => r.font, (r) => r.cover.width]);
}
