// Overlays scale with the chrome: they fit inside the frame at the 720x520
// minimum, sit under the (scaled) top bar, and are larger on a 4K panel than
// at the default window. (The Spotify page panel's webview rect and header:
// layout-spotify.)
import { assertInside, chrome, near, rects, resize, scale, settle } from "../layout.mjs";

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
    const ch = chrome(scale(W, H));
    sizes[W] = {};
    for (const [name, [sel, kind]] of Object.entries(PANELS)) {
      await open(kind);
      await page.locator(sel).waitFor();
      await settle(page, sel);
      const r = (await rects(page, { p: sel })).p;
      assertInside(assert, r, W, H, `${name} at ${W}x${H}`);
      if (name === "queue") {
        assert.ok(near(r.top, 56 * ch) && near(W - r.right, 32 * ch), `${name} not anchored under the top bar at ${W}x${H}: ${JSON.stringify(r)}`);
      } else {
        assert.ok(near((r.left + r.right) / 2, W / 2), `${name} off-centre at ${W}x${H}`);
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
    assert.ok(near(a.width, sizes[720][name].width) || sizes[720][name].width < a.width, `${name} grew on the minimum window`);
  }
  // Library at the default window is its designed 880x620.
  assert.ok(near(sizes[1000].library.width, 880) && near(sizes[1000].library.height, 620), JSON.stringify(sizes[1000].library));
}
