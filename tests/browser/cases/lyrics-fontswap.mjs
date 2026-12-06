// The word-fill sweep splits a wrapping line at the browser's own wrap
// points and drives one edge across the pieces by their measured glyphs. The
// webfonts swap in late (font-display: swap), so a line first measured in the
// fallback face must be measured again when the real face arrives — even when
// the line keeps its line count and its box never changes size — or the
// split is stale and the edge lights words that haven't been sung. All of it
// is event-driven: while the sweep ticks it reads no layout at all.
import { reboot, watchBoots } from "../connect.mjs";
import { expectedEdge, installSweepReader, paintedEdge } from "../sweep.mjs";

const TEXT = "ƒjord jumpy fly jif self jumpy ƒjord jiff fly jumpy self ƒjord jumpy fly jif yelf jumpy ƒjord jiff";
const FONT = 'italic 400 24px "IBM Plex Serif"';

export default async function ({ page, assert, wait, shot }) {
  const words = TEXT.split(" ").map((w, j, all) => ({ time_ms: 10_000 + j * 300, text: j < all.length - 1 ? `${w} ` : w }));
  const one = (t, text) => ({ time_ms: t, text, words: [{ time_ms: t, text }] });
  const lyrics = { synced: true, word_synced: true, source: "audit", lines: [one(0, "a"), { time_ms: 10_000, text: TEXT, words }, one(60_000, "z")] };
  const item = await page.evaluate(() => ({ ...window.audit.playback.item, id: "FontSwap", uri: "spotify:track:FontSwap" }));
  const playback = { ...(await page.evaluate(() => window.audit.defaults.playback)), item, is_playing: false, progress_ms: 14_000 };

  // A cold start: the italic face arrives well after the first measure.
  await watchBoots(page);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
  await page.route(/ibm-plex-serif.*italic.*\.woff2?/, async (route) => {
    await new Promise((r) => setTimeout(r, 2500));
    await route.continue();
  });
  await reboot(page, { lyrics, playback });
  await page.locator(".lyric-line--wordfill").waitFor({ timeout: 8000 });
  assert.equal(await page.evaluate((f) => document.fonts.check(f), FONT), false, "the face was already in (the case proves nothing)");
  await page.waitForFunction((f) => document.fonts.check(f), FONT, { timeout: 10_000 });
  await wait(300);

  await installSweepReader(page);
  const { s, t } = await page.evaluate(() => ({ s: window.readSweep(), t: window.audit.lyricsNow() }));
  assert.ok(s.pieces.length >= 2 && s.pieces.every((p) => p.rects === 1), `stale split after the font swap: ${JSON.stringify(s.pieces)}`);
  // The edge sits where the word timings put it on the glyphs as they are
  // now laid out (geometry kept from the fallback face puts it elsewhere).
  const got = paintedEdge(s);
  const want = expectedEdge(lyrics.lines[s.index], s.xs, t);
  assert.ok(got.ordered && got.partial === 1, `pieces not lit…edge…dim: ${JSON.stringify(s.pieces)}`);
  // The copies were laid back over the text in the real face's metrics.
  assert.ok(s.pieces.every((p) => p.copyOff < 0.02), `copies off the text after the swap: ${s.pieces.map((p) => p.copyOff)}`);
  assert.ok(Math.abs(got.px - want.px) <= 1, `edge at ${got.px}px after the swap, the real face puts it at ${want.px}px`);
  await shot("after-swap");

  // Playing: the sweep ticks without a single layout read.
  await page.evaluate(() => {
    window.layoutReads = 0;
    for (const proto of [Element.prototype, Range.prototype]) {
      for (const name of ["getBoundingClientRect", "getClientRects"]) {
        const real = proto[name];
        proto[name] = function (...args) {
          window.layoutReads++;
          return real.apply(this, args);
        };
      }
    }
  });
  await page.evaluate((state) => window.audit.player.getState().applySnapshot({ state, authorized: true }), { ...playback, is_playing: true, progress_ms: 11_000 });
  await wait(500); // the snapshot's own re-render settles
  await page.evaluate(() => {
    window.layoutReads = 0;
  });
  const windows = () => [...document.querySelectorAll(".lyric-line--wordfill .lyric-window")].map((w) => w.style.translate).join();
  const before = await page.evaluate(`(${windows})()`);
  await wait(2000);
  const after = await page.evaluate(`({ reads: window.layoutReads, bg: (${windows})() })`);
  assert.notEqual(after.bg, before, "the sweep did not move while playing");
  assert.equal(after.reads, 0, `the sweep read layout while ticking (${after.reads} reads in 2 s)`);
}
