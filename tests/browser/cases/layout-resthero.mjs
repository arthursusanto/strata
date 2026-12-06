// Lyrics off: the resting canvas (art + info) is one centred group at every
// window size, clear of the chrome and the sliver, scaling with the window.
import { SIZES, checkRestHero, resize } from "../layout.mjs";

export default async function (ctx) {
  const { page, assert, shot } = ctx;
  await page.evaluate(() => window.audit.ui.getState().toggleLyrics());
  await page.locator(".rest-hero").waitFor();
  const runs = [];
  for (const [W, H] of SIZES) {
    await resize(page, W, H);
    runs.push({ W, H, ...(await checkRestHero(ctx, W, H)) });
    await shot(`${W}x${H}`);
  }
  for (let i = 1; i < runs.length; i++) {
    const a = runs[i - 1], b = runs[i];
    assert.ok(b.font >= a.font && b.cover.width >= a.cover.width, `not monotonic between ${a.W}x${a.H} and ${b.W}x${b.H}`);
  }
  console.log(
    "layout-resthero",
    runs.map((r) => `${r.W}x${r.H}: cover ${r.cover.width.toFixed(1)} gap ${r.gap.toFixed(1)} margins ${r.left.toFixed(1)}/${r.right.toFixed(1)} title ${r.font.toFixed(1)}`).join("\n  "),
  );
}
