// The other canvas states follow the same layout system: the portrait-cover
// panel, the DJ interstitial, the idle scene and the skeleton.
import { SLIVER, assertInside, checkChrome, near, npLeft, rects, resize, scale } from "../layout.mjs";

const SIZES = [[720, 520], [1000, 720], [2560, 1440]];

export default async function (ctx) {
  const { page, assert, shot } = ctx;
  await page.locator(".lyric-line--active").waitFor();

  // Portrait cover: full-bleed left panel, lyrics beside it up to their 30em.
  await page.evaluate(() => {
    const url = document.querySelector(".art-col__cover img").src;
    window.audit.palette.setState({ coverUrl: url, coverPortrait: true });
  });
  await page.locator(".art-portrait").waitFor();
  for (const [W, H] of SIZES) {
    await resize(page, W, H);
    const ui = scale(W, H);
    const c = await checkChrome(ctx, W, H);
    const m = await rects(page, { panel: ".art-portrait", info: ".art-portrait__info", lyrics: ".lyrics-region" });
    for (const k of Object.keys(m)) assertInside(assert, m[k], W, H, `portrait ${k}`);
    assert.ok(near(m.panel.width, 400 * ui) && m.panel.left === 0 && near(m.panel.height, H), `portrait panel ${JSON.stringify(m.panel)}`);
    assert.ok(m.info.bottom <= c.transport.top + 0.5, "portrait info overlaps the transport");
    assert.ok(m.lyrics.width <= 720 * ui + 0.5, "portrait lyrics wider than 30em");
    const gap = m.lyrics.left - m.panel.right;
    const rightGutter = W - SLIVER - m.lyrics.right;
    if (m.lyrics.width < 720 * ui - 0.5) assert.ok(near(gap, 48 * ui) && near(rightGutter, 14 * ui), `bound portrait layout: gap ${gap} right ${rightGutter}`);
    else assert.ok(near(gap, rightGutter, 1.5), `portrait lyrics off-centre: ${gap} vs ${rightGutter}`);
    await shot(`${W}x${H}-portrait`);
  }
  await page.evaluate(() => window.audit.palette.setState({ coverPortrait: false }));

  // DJ interstitial: the art column with the DJ placeholder, no lyrics.
  await page.evaluate(() => window.audit.ui.getState().setDjPending({ fromUri: "spotify:track:AuditTrack0", at: Date.now() }));
  await page.locator(".art-col .dj-art").waitFor();
  for (const [W, H] of SIZES) {
    await resize(page, W, H);
    const ui = scale(W, H);
    const c = await checkChrome(ctx, W, H);
    const m = await rects(page, { art: ".art-col", cover: ".art-col__cover", device: ".device-line" });
    for (const k of Object.keys(m)) assertInside(assert, m[k], W, H, `dj ${k}`);
    assert.ok(near(m.cover.width, 302 * ui) && near(m.art.left, npLeft(W, H)), `dj art ${JSON.stringify(m.cover)} at ${m.art.left}`);
    assert.ok(m.cover.top >= c.bar.bottom - 0.5 && m.device.bottom <= c.transport.top + 0.5, "dj column collides with the chrome");
    await shot(`${W}x${H}-dj`);
  }
  await page.evaluate(() => window.audit.ui.getState().setDjPending(null));

  // Idle (nothing playing, a device ready): centred tiles, zoomed with the chrome.
  // (A session ending on a track re-saves it as last-played; end it on an
  // empty item instead so nothing is left to hold the canvas.)
  await page.evaluate(() => {
    window.audit.snapshot({ item: null });
    localStorage.removeItem("strata.lastPlayed");
    window.audit.player.getState().applySnapshot({ state: null, authorized: true, session: "ok" });
  });
  await page.locator(".idle__tiles").waitFor();
  for (const [W, H] of SIZES) {
    await resize(page, W, H);
    const m = await rects(page, { tiles: ".idle__tiles", title: ".idle__title" });
    for (const k of Object.keys(m)) assertInside(assert, m[k], W, H, `idle ${k}`);
    assert.ok(near((m.tiles.left + m.tiles.right) / 2, W / 2, 1.5), "idle tiles off-centre");
    await shot(`${W}x${H}-idle`);
  }
  const idle = await rects(page, { tiles: ".idle__tiles" });
  assert.ok(near(idle.tiles.width, (210 * 2 + 18) * 1.5), `idle tiles at 4K: ${idle.tiles.width}`);

  // Skeleton (no device at all): the two columns the art and lyrics will take.
  await page.evaluate(() => window.audit.set({ devices: [] }));
  await page.locator(".skeleton").waitFor({ timeout: 12000 });
  for (const [W, H] of SIZES) {
    await resize(page, W, H);
    const ui = scale(W, H);
    const m = await rects(page, { art: ".skeleton__left .shimmer", right: ".skeleton__right" });
    for (const k of Object.keys(m)) assertInside(assert, m[k], W, H, `skeleton ${k}`);
    assert.ok(near(m.art.width, 302 * ui) && near(m.art.left, npLeft(W, H)) && near(m.art.top, 48 * Math.min(1.5, Math.max(1, ui)) + 16 * ui), `skeleton art ${JSON.stringify(m.art)}`);
    assert.ok(near(m.right.left, m.art.right + 64 * ui) && m.right.width <= 720 * ui + 0.5, `skeleton lyric column ${JSON.stringify(m.right)}`);
    await shot(`${W}x${H}-skeleton`);
  }
}
