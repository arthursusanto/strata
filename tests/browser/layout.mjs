// Shared measurements for the layout-* cases: the fluid-layout contract from
// src/styles/global.css (--ui / --chrome) restated in numbers, so the cases
// can assert positions at any window size.

/** Window sizes the owner actually runs, in ascending --ui order: the
 *  720x520 minimum, the 1000x720 default, a laptop, the 2560x1400 monitor at
 *  150% (CSS 1707x933), a 1080p panel, and a 4K panel at 150% (2560x1440). */
export const SIZES = [
  [720, 520],
  [1000, 720],
  [1280, 800],
  [1707, 933],
  [1920, 1080],
  [2560, 1440],
];

export const SLIVER = 34;

/** global.css --ui for a window. */
export const scale = (w, h) => Math.min(1.9, Math.max(0.72, Math.min(w / 1000, h / 720)));
/** global.css --chrome. */
export const chrome = (ui) => Math.min(1.5, Math.max(1, ui));
/** global.css --np-left: where the art column starts (see checkNowPlaying). */
export function npLeft(w, h) {
  const ui = scale(w, h);
  const lyr = Math.min(720 * ui, w - SLIVER - 14 * ui - 64 * ui - 302 * ui - 64 * ui);
  return Math.max(64 * ui, (w - SLIVER - 302 * ui - 64 * ui - lyr) / 2);
}

/** Wait for every animation/transition on the element to finish. Playwright
 *  runs them even though the owner's machine never animates, and headless
 *  frames at 4K sizes are slow enough that a fixed timeout is not enough. */
export function settle(page, sel) {
  // Transitions start on the next frame, so collect them after one paint —
  // otherwise a just-triggered slide is missed and measured mid-flight.
  return page.evaluate(
    async (sel) => {
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      await Promise.all(
        (document.querySelector(sel)?.getAnimations({ subtree: true }) ?? []).map((a) => a.finished.catch(() => {})),
      );
    },
    sel,
  );
}

/** Resize and let the peek drawer's `right` transition settle. */
export async function resize(page, w, h) {
  await page.setViewportSize({ width: w, height: h });
  await page.waitForTimeout(50);
  await settle(page, ".peek");
}

/** Bounding boxes (viewport px) for a {name: selector} map; missing → null. */
export function rects(page, sels) {
  return page.evaluate((sels) => {
    const out = {};
    for (const [k, sel] of Object.entries(sels)) {
      const el = document.querySelector(sel);
      if (!el) {
        out[k] = null;
        continue;
      }
      const b = el.getBoundingClientRect();
      out[k] = { left: b.left, top: b.top, right: b.right, bottom: b.bottom, width: b.width, height: b.height };
    }
    return out;
  }, sels);
}

export const fontSize = (page, sel) =>
  page.evaluate((sel) => parseFloat(getComputedStyle(document.querySelector(sel)).fontSize), sel);

export const near = (a, b, tol = 1) => Math.abs(a - b) <= tol;

/** The element sits fully inside the W×H frame. */
export function assertInside(assert, r, W, H, label) {
  assert.ok(r, `${label}: missing`);
  assert.ok(
    r.left >= -0.5 && r.top >= -0.5 && r.right <= W + 0.5 && r.bottom <= H + 0.5,
    `${label} overflows the ${W}x${H} frame: ${JSON.stringify(r)}`,
  );
}

/** The chrome that every composition must keep clear of, plus the tucked
 *  drawer's sliver. Returns the measured boxes. `pageOpen`: a Spotify page
 *  covers the window, and the top-right bar is gone until it closes. */
export async function checkChrome(ctx, W, H, { pageOpen = false } = {}) {
  const { page, assert } = ctx;
  const ch = chrome(scale(W, H));
  const m = await rects(page, {
    transport: ".transport",
    center: ".transport__cluster--center",
    scrub: ".scrub__track",
    clock: ".top-clock",
    bar: ".top-right-bar",
    peek: ".peek",
  });
  for (const k of ["transport", "center", "scrub", "clock", ...(pageOpen ? [] : ["bar"])]) assertInside(assert, m[k], W, H, k);
  if (pageOpen) assert.equal(m.bar, null, "the top-right bar is still there under a Spotify page");
  assert.ok(near(m.transport.left, 0) && near(m.transport.width, W), `transport spans the window: ${JSON.stringify(m.transport)}`);
  assert.ok(near(m.transport.height, 97 * ch), `transport height ${m.transport.height} ≠ ${97 * ch}`);
  assert.ok(near((m.center.left + m.center.right) / 2, W / 2, 2), `transport controls off-centre: ${JSON.stringify(m.center)}`);
  assert.ok(near(m.clock.bottom, 48 * ch) && near(m.clock.left, 32 * ch), `clock ${JSON.stringify(m.clock)} off the top bar's line`);
  if (!pageOpen) {
    assert.ok(near(m.bar.bottom, 48 * ch), `top bar bottom ${m.bar.bottom} ≠ ${48 * ch}`);
    assert.ok(near(W - m.bar.right, 32 * ch), "top bar insets do not follow the chrome scale");
  }
  // Tucked drawer: exactly the sliver shows, at every size.
  assert.ok(near(W - m.peek.left, SLIVER), `tucked sliver is ${W - m.peek.left}px, not ${SLIVER}`);
  assert.ok(near(m.peek.width, 316 * ch), `drawer width ${m.peek.width} ≠ ${316 * ch}`);
  assert.ok(m.peek.top > m.clock.bottom && m.peek.bottom < m.scrub.top, "drawer collides with the chrome");
  return m;
}

/** Square-art now-playing composition: art column + lyrics column. */
export async function checkNowPlaying(ctx, W, H) {
  const { page, assert } = ctx;
  const ui = scale(W, H);
  const c = await checkChrome(ctx, W, H);
  const m = await rects(page, {
    art: ".art-col",
    cover: ".art-col__cover",
    device: ".device-line",
    lyrics: ".lyrics-region",
  });
  for (const k of ["art", "cover", "device", "lyrics"]) assertInside(assert, m[k], W, H, k);
  // Vertical: between the top bar and the transport, column content inside the column.
  assert.ok(m.cover.top >= c.bar.bottom - 0.5 && m.art.top >= c.bar.bottom - 0.5, "art column under the top bar");
  assert.ok(m.art.bottom <= c.transport.top + 0.5 && m.lyrics.bottom <= c.transport.top + 0.5, "columns overlap the transport");
  assert.ok(m.cover.top >= m.art.top - 0.5 && m.device.bottom <= m.art.bottom + 0.5, `art column content overflows its band: cover.top ${m.cover.top} art.top ${m.art.top} device.bottom ${m.device.bottom} art.bottom ${m.art.bottom}`);
  assert.ok(near(m.lyrics.top, m.art.top) && near(m.lyrics.bottom, m.art.bottom), "lyrics band ≠ art band");
  // Sizes follow --ui.
  assert.ok(near(m.cover.width, 302 * ui) && near(m.cover.height, 302 * ui), `art ${m.cover.width} ≠ ${302 * ui}`);
  const gap = m.lyrics.left - m.art.right;
  assert.ok(near(gap, 64 * ui), `art→lyrics gap ${gap} ≠ ${64 * ui}`);
  const font = await fontSize(page, ".lyric-line--active");
  assert.ok(near(font, 24 * ui, 0.5), `lyric font ${font} ≠ ${24 * ui}`);
  // Composition: readable lyric column, then symmetric gutters around the pair.
  const lyrMax = 720 * ui;
  const leftGutter = m.art.left;
  const rightGutter = W - SLIVER - m.lyrics.right;
  assert.ok(m.lyrics.width <= lyrMax + 0.5, `lyric column ${m.lyrics.width} wider than 30em (${lyrMax})`);
  if (m.lyrics.width < lyrMax - 0.5) {
    // Width-bound: the designed 64px gutter, lyrics fill up to the sliver.
    assert.ok(near(leftGutter, 64 * ui), `bound layout: left gutter ${leftGutter} ≠ ${64 * ui}`);
    assert.ok(near(rightGutter, 14 * ui), `bound layout: right gutter ${rightGutter} ≠ ${14 * ui}`);
  } else {
    assert.ok(near(leftGutter, rightGutter, 1.5), `gutters asymmetric: ${leftGutter} vs ${rightGutter}`);
    assert.ok(leftGutter >= 64 * ui - 0.5, `left gutter ${leftGutter} under the ${64 * ui} minimum`);
  }
  return { ...c, ...m, font, gap, leftGutter, rightGutter, scrubWidth: c.scrub.width };
}

/** Lyrics-off resting canvas: art + info centred as a group. */
export async function checkRestHero(ctx, W, H) {
  const { page, assert } = ctx;
  const ui = scale(W, H);
  const c = await checkChrome(ctx, W, H);
  const m = await rects(page, {
    hero: ".rest-hero",
    cover: ".rest-hero__cover",
    info: ".rest-hero__info",
    device: ".device-line",
  });
  for (const k of ["hero", "cover", "info", "device"]) assertInside(assert, m[k], W, H, k);
  assert.ok(m.hero.right <= W - SLIVER + 0.5, "rest hero runs under the sliver");
  assert.ok(m.cover.top >= c.bar.bottom - 0.5 && m.hero.top >= c.bar.bottom - 0.5, "rest hero under the top bar");
  assert.ok(m.hero.bottom <= c.transport.top + 0.5 && m.device.bottom <= c.transport.top + 0.5, "rest hero overlaps the transport");
  assert.ok(m.cover.top >= m.hero.top - 0.5 && m.cover.bottom <= m.hero.bottom + 0.5, "cover taller than its band");
  const gap = m.info.left - m.cover.right;
  assert.ok(near(gap, 56 * ui), `cover→info gap ${gap} ≠ ${56 * ui}`);
  const expectCover = Math.min(340 * ui, 0.34 * W, 0.52 * H);
  assert.ok(near(m.cover.width, expectCover), `rest cover ${m.cover.width} ≠ ${expectCover}`);
  const left = m.cover.left - m.hero.left;
  const right = m.hero.right - m.info.right;
  assert.ok(near(left, right, 1.5), `rest hero group off-centre: ${left} vs ${right}`);
  const font = await fontSize(page, ".rest-hero__title");
  assert.ok(near(font, 40 * ui, 0.5), `rest title ${font} ≠ ${40 * ui}`);
  return { ...c, ...m, font, gap, left, right };
}
