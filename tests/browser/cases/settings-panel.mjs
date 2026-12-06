// The settings panel at every window size the owner runs: a centred glass
// panel zoomed with the chrome (880x620 at the default window, 1.5x on a 4K
// panel), inside the frame at the 720x520 minimum, over the dim layer, with
// the whole section rail visible and the section scrolling inside the panel.
import { SIZES, assertInside, chrome, near, rects, resize, scale, settle } from "../layout.mjs";

export default async function (ctx) {
  const { page, assert, shot, open, close } = ctx;
  const sizes = {};
  for (const [W, H] of SIZES) {
    await resize(page, W, H);
    const ch = chrome(scale(W, H));
    await open("settings");
    await page.locator(".set-panel").waitFor();
    await settle(page, ".set-panel");
    const m = await rects(page, {
      panel: ".set-panel",
      rail: ".set-panel__rail",
      lastTab: "#set-tab-about",
      body: ".set-panel__body",
      close: ".set-panel__close",
      dim: ".dim",
    });
    assertInside(assert, m.panel, W, H, `settings at ${W}x${H}`);
    assert.ok(m.dim && near(m.dim.width, W) && near(m.dim.height, H), `no full-window dim at ${W}x${H}`);
    assert.ok(near((m.panel.left + m.panel.right) / 2, W / 2) && near((m.panel.top + m.panel.bottom) / 2, H / 2), `settings off-centre at ${W}x${H}: ${JSON.stringify(m.panel)}`);
    // Zoomed with the chrome: the designed 880x620, bounded by the frame.
    const expectW = Math.min(880 * ch, W - 64 * ch);
    const expectH = Math.min(620 * ch, H - 64 * ch);
    assert.ok(near(m.panel.width, expectW, 1.5) && near(m.panel.height, expectH, 1.5), `settings ${m.panel.width}x${m.panel.height} ≠ ${expectW}x${expectH} at ${W}x${H}`);
    assert.ok(near(m.rail.width, 188 * ch, 1), `rail width ${m.rail.width} at ${W}x${H}`);
    assert.ok(m.lastTab.bottom <= m.rail.bottom - 8 * ch, `section rail clipped at ${W}x${H}`);
    assert.ok(m.close.right <= m.panel.right && m.close.top >= m.panel.top, "close button inside the panel");
    // Above the dim, which covers the top bar.
    const z = await page.evaluate(() => [".set-panel", ".dim", ".top-right-bar"].map((s) => Number(getComputedStyle(document.querySelector(s)).zIndex)));
    assert.ok(z[0] > z[1] && z[1] > z[2], `stacking ${z}`);
    sizes[W] = m.panel;
    await shot(`${W}x${H}-playback`);

    // The longest section scrolls inside the body, never past the panel.
    await page.getByRole("tab", { name: "Lyrics" }).click();
    const body = await page.locator(".set-panel__body").evaluate((el) => ({ scroll: el.scrollHeight, client: el.clientHeight, bottom: el.getBoundingClientRect().bottom }));
    assert.ok(body.bottom <= m.panel.bottom + 0.5, `section body runs past the panel at ${W}x${H}`);
    if (W === 720) assert.ok(body.scroll > body.client, "Lyrics scrolls at the minimum window");
    await shot(`${W}x${H}-lyrics`);
    if (W === 720 || W === 1000 || W === 2560) {
      for (const name of ["Appearance", "Library", "Account", "About"]) {
        await page.getByRole("tab", { name }).click();
        await shot(`${W}x${H}-${name.toLowerCase()}`);
      }
    }
    await page.getByRole("tab", { name: "Playback" }).click();
    await close();
    await page.locator(".set-panel").waitFor({ state: "detached" });
  }
  assert.ok(near(sizes[1000].width, 880) && near(sizes[1000].height, 620), `default window: ${JSON.stringify(sizes[1000])}`);
  assert.ok(near(sizes[2560].width, 880 * 1.5) && near(sizes[2560].height, 620 * 1.5), `4K panel: ${JSON.stringify(sizes[2560])}`);
}
