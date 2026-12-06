// The webfonts swap in late (font-display: swap), so a word-fill line first
// measured in the fallback face must be measured again when the real face
// arrives, even when the line keeps its line count and its box never changes
// size.
import { reboot, watchBoots } from "../connect.mjs";
import { settle } from "../layout.mjs";
import { expectedEdge, installSweepReader, paintedEdge } from "../sweep.mjs";

export const everyGeometry = true;

const TEXT = "ƒjord jumpy fly jif self jumpy ƒjord jiff fly jumpy self ƒjord jumpy fly jif yelf jumpy ƒjord jiff";
const FONT = 'italic 400 24px "IBM Plex Serif"';

export default async function ({ page, assert, shot }) {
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
  await settle(page, ".lyrics-region");

  await installSweepReader(page);
  const { s, t } = await page.evaluate(() => ({ s: window.readSweep(), t: window.audit.lyricsNow() }));
  assert.ok(s.pieces.length >= 2 && s.pieces.every((p) => p.rects === 1), `stale split after the font swap: ${JSON.stringify(s.pieces)}`);
  const got = paintedEdge(s);
  const want = expectedEdge(lyrics.lines[s.index], s.xs, t);
  assert.ok(got.ordered && got.partial === 1, `pieces not lit…edge…dim: ${JSON.stringify(s.pieces)}`);
  assert.ok(s.pieces.every((p) => p.copyOff < 0.02), `copies off the text after the swap: ${s.pieces.map((p) => p.copyOff)}`);
  assert.ok(Math.abs(got.px - want.px) <= 1, `edge at ${got.px}px after the swap, the real face puts it at ${want.px}px`);
  await shot("after-swap");
}
