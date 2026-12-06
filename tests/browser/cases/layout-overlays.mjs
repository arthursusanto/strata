// Overlays scale with the chrome: they fit inside the frame at the 720x520
// minimum, sit centred, and are larger on a 4K panel than at the default.
import { assertInside, near, rects, resize, settle } from "../layout.mjs";

const SIZES = [[720, 520], [1000, 720], [2560, 1440]];
const PANELS = {
  settings: [".set-panel", "settings"],
  queue: [".q-pop", "queue"],
  spotify: [".spotify-panel", { kind: "spotify", page: { kind: "search" } }],
  library: [".lib-panel", "library"],
};

export default async function (ctx) {
  const { page, assert, shot, open, close } = ctx;
  const sizes = {};
  for (const [W, H] of SIZES) {
    await resize(page, W, H);
    const bar = (await rects(page, { bar: ".top-right-bar" })).bar;
    sizes[W] = {};
    for (const [name, [sel, kind]] of Object.entries(PANELS)) {
      await open(kind);
      await page.locator(sel).waitFor();
      await settle(page, sel);
      const r = (await rects(page, { p: sel })).p;
      assertInside(assert, r, W, H, `${name} at ${W}x${H}`);
      if (name === "queue") {
        assert.ok(r.top >= bar.bottom && near(r.right, bar.right), `${name} not anchored under the top bar at ${W}x${H}: ${JSON.stringify(r)}`);
      } else {
        assert.ok(near((r.left + r.right) / 2, W / 2), `${name} off-centre at ${W}x${H}`);
      }
      if (name === "settings") {
        const m = await rects(page, { rail: ".set-panel__rail", lastTab: "#set-tab-about", close: ".set-panel__close" });
        assert.ok(m.lastTab.bottom <= m.rail.bottom, `section rail clipped at ${W}x${H}`);
        assert.ok(m.close.right <= r.right && m.close.top >= r.top, "close button inside the panel");
        await page.getByRole("tab", { name: "Lyrics" }).click();
        const body = await page.locator(".set-panel__body").evaluate((el) => ({ scroll: el.scrollHeight, client: el.clientHeight, bottom: el.getBoundingClientRect().bottom }));
        assert.ok(body.bottom <= r.bottom + 0.5, `section body runs past the panel at ${W}x${H}`);
        if (W === 720) assert.ok(body.scroll > body.client, "Lyrics scrolls at the minimum window");
        await page.getByRole("tab", { name: "Playback" }).click();
      }
      sizes[W][name] = r;
      await shot(`${W}x${H}-${name}`);
      await close();
      await page.locator(sel).waitFor({ state: "detached" });
    }
  }
  for (const name of Object.keys(PANELS)) {
    const a = sizes[1000][name], b = sizes[2560][name];
    assert.ok(b.width > a.width * 1.4 && b.height > a.height * 1.4, `${name} did not grow on the 4K panel: ${a.width}x${a.height} → ${b.width}x${b.height}`);
    assert.ok(sizes[720][name].width <= a.width + 1, `${name} grew on the minimum window`);
  }
}
