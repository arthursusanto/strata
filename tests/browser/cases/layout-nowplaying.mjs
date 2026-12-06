// The now-playing composition follows the window (owner: "the gui doesn't
// scale to the window size … make the scaling reactive like a real app").
// At every size the owner runs: nothing overflows, the art and lyrics stay
// one centred pair with a scaled gap, type and controls grow monotonically
// and stay bounded, the tucked sliver is constant. 1000x720 is the designed
// look and must come out pixel-identical to the original fixed layout.
import { SIZES, checkNowPlaying, near, rects, resize, settle } from "../layout.mjs";

export default async function (ctx) {
  const { page, assert, shot } = ctx;
  await page.locator(".lyric-line--active").waitFor();
  const runs = [];
  for (const [W, H] of SIZES) {
    await resize(page, W, H);
    const m = await checkNowPlaying(ctx, W, H);
    runs.push({ W, H, ...m });
    await shot(`${W}x${H}`);

    // Open drawer: flush right, inside the frame, clear of the chrome.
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
    await page.waitForTimeout(450);
  }

  // The designed window renders exactly as the original fixed layout did.
  const d = runs.find((r) => r.W === 1000);
  assert.deepEqual(
    [d.art.left, d.art.top, d.art.width, d.art.height, d.lyrics.left, d.lyrics.width, d.transport.top, d.peek.left],
    [64, 64, 302, 544, 430, 522, 623, 966],
  );

  // Monotonic growth across the sizes (SIZES is in ascending --ui order),
  // bounded: 17px lyrics at the minimum window, 45.6px on a 4K panel.
  for (let i = 1; i < runs.length; i++) {
    const a = runs[i - 1], b = runs[i];
    assert.ok(b.font >= a.font && b.cover.width >= a.cover.width && b.gap >= a.gap, `not monotonic between ${a.W}x${a.H} and ${b.W}x${b.H}`);
    assert.ok(b.scrubWidth > a.scrubWidth, `scrub bar did not widen between ${a.W} and ${b.W}`);
  }
  assert.ok(runs[0].font >= 17 && runs.at(-1).font <= 46, `lyric font out of bounds: ${runs.map((r) => r.font)}`);
  console.log(
    "layout-nowplaying",
    runs.map((r) => `${r.W}x${r.H}: art ${r.cover.width.toFixed(1)}@${r.art.left.toFixed(1)} gap ${r.gap.toFixed(1)} lyrics ${r.lyrics.width.toFixed(1)} gutters ${r.leftGutter.toFixed(1)}/${r.rightGutter.toFixed(1)} font ${r.font.toFixed(1)} transport ${r.transport.height.toFixed(1)}`).join("\n  "),
  );
}
