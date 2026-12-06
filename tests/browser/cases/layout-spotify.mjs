// The Spotify page panel at every window size the owner runs: floating a
// margin (16–40px, 3vmin) in from every window edge, the page inside a 4px
// glass bezel (window px, never zoomed) — with no header, title strip or window controls: nothing in the
// panel but the stage, and the top-right bar (window controls included) gone
// until the page closes, when it is back where it always is. The webview's
// rect is exactly the stage's DOM rect (and follows a resize), the page's
// corners are 6px at every zoom (the page masks itself to exactly that; the
// card behind curves 1px wider), and the page gets far more of the window
// than the old band between the top bar and the transport did. The webview
// itself never renders here (its close button and search box are in-page:
// scripts/probe-spotify-view.mjs).
import { SIZES, assertInside, checkChrome, near, rects, resize } from "../layout.mjs";

/** The previous design's stage (the band between the top bar and the
 *  transport), CSS px — the new one must beat it where the room is tight. */
const OLD_STAGE = { "1000x720": [922, 487], "720x520": [642, 287] };

/** Wait until the last rect handed to the backend is the stage's rect now. */
function synced(page) {
  return page.waitForFunction(() => {
    const last = window.audit.calls
      .filter((c) => c.cmd === "show_spotify_view" || c.cmd === "set_spotify_view_bounds")
      .at(-1)?.args.rect;
    const r = document.querySelector(".spotify-stage")?.getBoundingClientRect();
    return !!last && !!r && last.x === Math.round(r.left) && last.y === Math.round(r.top) &&
      last.width === Math.round(r.width) && last.height === Math.round(r.height);
  });
}

export default async function (ctx) {
  const { page, assert, shot, open, close, calls, clearCalls } = ctx;
  const panel = page.locator(".spotify-panel");
  for (const [W, H] of SIZES) {
    await resize(page, W, H);
    await open({ kind: "spotify", page: { kind: "album", id: "AuditAlbum", name: "Synthetic Album" } });
    await panel.waitFor();
    await synced(page);

    const m = await rects(page, { panel: ".spotify-panel", stage: ".spotify-stage" });
    const at = `at ${W}x${H}`;
    // Floating: the same margin on every side, the page 4px inside the panel.
    const margin = Math.min(40, Math.max(16, 0.03 * Math.min(W, H)));
    assertInside(assert, m.panel, W, H, `panel ${at}`);
    assert.ok(near(m.panel.left, margin) && near(m.panel.top, margin) && near(m.panel.right, W - margin) && near(m.panel.bottom, H - margin),
      `panel not ${margin}px in from the window ${at}: ${JSON.stringify(m.panel)}`);
    assert.ok(near(m.stage.left, margin + 4) && near(m.stage.top, margin + 4) && near(m.stage.right, W - margin - 4) && near(m.stage.bottom, H - margin - 4),
      `stage not 4px inside the panel ${at}: ${JSON.stringify(m.stage)}`);
    const old = OLD_STAGE[`${W}x${H}`];
    if (old) {
      assert.ok(m.stage.width * m.stage.height > old[0] * old[1] * 1.3, `page area ${m.stage.width}x${m.stage.height} not well over the old ${old.join("x")} ${at}`);
    }
    // No header, strip or controls of the panel's own.
    const kids = await page.evaluate(() => [...document.querySelector(".spotify-panel").children].map((c) => c.className));
    assert.deepEqual(kids, ["spotify-stage"], `panel content ${at}`);
    assert.equal(await page.locator(".spotify-panel button, .spotify-panel input").count(), 0, `controls in the panel ${at}`);
    // Nothing else of the app shows: no window controls, no top bar, no
    // canvas (the tucked drawer's re-shown sliver included), no dim.
    const under = await page.evaluate(() => ({
      bar: document.querySelectorAll(".top-right-bar, .win-controls").length,
      scene: getComputedStyle(document.querySelector(".scene")).visibility,
      shown: [...document.querySelectorAll(".scene *")].filter((el) => getComputedStyle(el).visibility !== "hidden").length,
      dim: !!document.querySelector(".dim, .pop-catch"),
    }));
    assert.deepEqual(under, { bar: 0, scene: "hidden", shown: 0, dim: false }, `under the panel ${at}`);
    // The page's corners: 6 window px whatever the zoom (computed lengths
    // come back unzoomed); the card behind curves 1px wider.
    const radius = await page.evaluate(() => {
      const stage = document.querySelector(".spotify-stage");
      const zoom = parseFloat(getComputedStyle(document.querySelector(".spotify-panel")).zoom);
      return ["borderTopLeftRadius", "borderTopRightRadius", "borderBottomLeftRadius", "borderBottomRightRadius"].map(
        (p) => parseFloat(getComputedStyle(stage)[p]) * zoom,
      );
    });
    for (const r of radius) assert.ok(near(r, 7, 0.05), `page card radius ${r} ≠ 7 ${at}`);
    const c = await checkChrome(ctx, W, H, { pageOpen: true });
    assert.ok(m.panel.top <= c.transport.top && m.panel.bottom >= c.transport.bottom - margin, `panel does not reach over the transport ${at}`);
    await shot(`${W}x${H}`);
    await close();
    await panel.waitFor({ state: "detached" });
    // Closed: the canvas and the whole top bar — window controls included —
    // are back, in their places.
    const back = await page.evaluate(() => ({
      scene: getComputedStyle(document.querySelector(".scene")).visibility,
      apps: document.querySelectorAll(".top-right-bar .icon-btn").length,
      controls: document.querySelectorAll(".win-controls__btn").length,
    }));
    assert.deepEqual(back, { scene: "visible", apps: 4, controls: 3 }, `after closing ${at}`);
    await checkChrome(ctx, W, H);
  }

  // A resize while open: the webview follows the stage.
  await resize(page, 1000, 720);
  await open({ kind: "spotify", page: { kind: "artist", id: "ArtistFirst", name: "First Artist" } });
  await panel.waitFor();
  await synced(page);
  await clearCalls();
  await resize(page, 2560, 1440);
  await synced(page);
  assert.ok((await calls("set_spotify_view_bounds")).length > 0, "resize sent no bounds");
  assert.equal((await calls("show_spotify_view")).length, 0, "a resize only moves the view");
  await close();
}
