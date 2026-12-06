// The Spotify page panel at every window size: floating a margin in from
// every window edge, the webview's rect exactly the stage's DOM rect. The
// webview itself never renders here (its close button and search box are
// in-page).
import { SIZES, assertInside, checkChrome, near, rects, resize } from "../layout.mjs";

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
    const margin = Math.min(40, Math.max(16, 0.03 * Math.min(W, H)));
    assertInside(assert, m.panel, W, H, `panel ${at}`);
    assert.ok(near(m.panel.left, margin) && near(m.panel.top, margin) && near(m.panel.right, W - margin) && near(m.panel.bottom, H - margin),
      `panel not ${margin}px in from the window ${at}: ${JSON.stringify(m.panel)}`);
    assert.ok(near(m.stage.left, margin + 4) && near(m.stage.top, margin + 4) && near(m.stage.right, W - margin - 4) && near(m.stage.bottom, H - margin - 4),
      `stage not 4px inside the panel ${at}: ${JSON.stringify(m.stage)}`);
    assert.equal(await page.locator(".spotify-panel button, .spotify-panel input").count(), 0, `controls in the panel ${at}`);
    const under = await page.evaluate(() => ({
      bar: document.querySelectorAll(".top-right-bar, .win-controls").length,
      scene: getComputedStyle(document.querySelector(".scene")).visibility,
      shown: [...document.querySelectorAll(".scene *")].filter((el) => getComputedStyle(el).visibility !== "hidden").length,
      dim: !!document.querySelector(".dim, .pop-catch"),
    }));
    assert.deepEqual(under, { bar: 0, scene: "hidden", shown: 0, dim: false }, `under the panel ${at}`);
    const c = await checkChrome(ctx, W, H, { pageOpen: true });
    assert.ok(m.panel.top <= c.transport.top && m.panel.bottom >= c.transport.bottom - margin, `panel does not reach over the transport ${at}`);
    await shot(`${W}x${H}`);
    await close();
    await panel.waitFor({ state: "detached" });
    assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector(".scene")).visibility), "visible", `the canvas after closing ${at}`);
    assert.equal(await page.locator(".win-controls").count(), 1, `window controls after closing ${at}`);
    await checkChrome(ctx, W, H);
  }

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
