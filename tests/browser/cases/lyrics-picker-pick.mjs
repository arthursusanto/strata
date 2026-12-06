// Picking a lyrics version: the lyrics on screen stay while the pick loads,
// and a slow pick overtaken by a newer one never lands.
import { reboot, watchBoots } from "../connect.mjs";

const V1 = { provider: "lrclib", id: "1001", fingerprint: "a1a1a1a1a1a1a1a1" };
const V2 = { provider: "musixmatch", id: "71023887:7895510", fingerprint: "b2b2b2b2b2b2b2b2" };
const V3 = { provider: "lrclib", id: "17958359", fingerprint: "c3c3c3c3c3c3c3c3" };
const versions = [
  { version: V2, granularity: "word", duration_delta_s: 0, lines: 12, text_ok: true },
  { version: V1, granularity: "line", duration_delta_s: -1, lines: 12, text_ok: true },
  { version: V3, granularity: "line", duration_delta_s: 7, lines: 12, text_ok: false },
];
const word = (i) => {
  const text = `Picked word line ${i}`;
  let at = i * 10000;
  const words = text.split(/(?<= )/).map((w) => ({ time_ms: (at += 300), text: w }));
  return { time_ms: i * 10000, text, words, end_ms: i * 10000 + 3000 };
};
const lines = (label) => Array.from({ length: 12 }, (_, i) => ({ time_ms: i * 10000, text: `${label} ${i}`, words: null }));
const asV2 = { synced: true, word_synced: true, source: "musixmatch", version: V2, lines: Array.from({ length: 12 }, (_, i) => word(i)) };
const asV3 = { synced: true, word_synced: false, source: "lrclib", version: V3, lines: lines("Other line") };

export default async function ({ page, assert, calls, shot, wait }) {
  await watchBoots(page);
  await reboot(page, {
    lyricsVersions: versions,
    versionLyrics: { [V2.fingerprint]: asV2, [V3.fingerprint]: asV3 },
    versionDelays: { [V2.fingerprint]: 1000 },
  });
  await page.locator(".lyric-line--active", { hasText: "Synthetic lyric line 3" }).waitFor();

  const caption = page.locator(".lyr-ver__caption");
  const menu = page.locator(".lyr-ver__menu");
  const items = menu.getByRole("menuitem");
  const flash = page.locator(".lyrics-sync-flash");
  const entry = () => page.evaluate(() => JSON.parse(localStorage.getItem("strata.lyricChoice") ?? "{}").AuditTrack0 ?? null);
  // By position in the list: 0 = V2, 1 = V1, 2 = V3.
  const pick = async (n) => {
    await page.locator(".lyrics-region").hover();
    await caption.click();
    await items.first().waitFor();
    await items.nth(n).click();
    await menu.waitFor({ state: "detached" });
  };
  const until = async (check, what) => {
    for (let i = 0; i < 60; i++) {
      if (check(await entry())) return;
      await wait(100);
    }
    throw new Error(`stored choice never became ${what}: ${JSON.stringify(await entry())}`);
  };

  await pick(0);
  await flash.filter({ hasText: "loading version…" }).waitFor();
  assert.equal(await page.locator(".lyrics-skeleton").count(), 0, "no skeleton while a pick loads");
  assert.equal(await page.locator(".lyric-line--active").textContent(), "Synthetic lyric line 3");
  assert.equal(await caption.count(), 1, "the picker stays");
  await shot("pick-loading");
  await page.locator(".lyric-line", { hasText: "Picked word line 3" }).waitFor();
  assert.equal(await flash.count(), 0, "the note goes with the pick shown");
  await until((e) => e?.v?.fingerprint === V2.fingerprint && e.m === 1, "V2, picked");

  await page.locator(".lyrics-region").hover();
  await caption.click();
  await items.first().waitFor();
  assert.equal((await calls("get_lyrics_versions")).length, 1, "asked once for the track");
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "detached" });

  await page.evaluate(() => {
    window.audit.fail.get_lyrics = true;
  });
  await pick(2);
  await flash.filter({ hasText: "couldn't load that version" }).waitFor();
  assert.equal(await page.locator(".lyric-line", { hasText: "Picked word line 3" }).count(), 1);
  assert.equal(await page.locator(".lyrics-none").count(), 0, "not 'lyrics unavailable'");
  await shot("pick-failed");
  await wait(2300); // past the save debounce
  const kept = await entry();
  assert.equal(kept.v.fingerprint, V2.fingerprint);
  assert.equal(kept.m, 1);
  await page.evaluate(() => {
    window.audit.fail.get_lyrics = false;
  });

  await page.evaluate((fp) => window.audit.set({ versionDelays: { [fp]: 1000 } }), V1.fingerprint);
  await pick(1);
  await pick(2);
  await page.locator(".lyric-line", { hasText: "Other line 3" }).waitFor();
  await wait(1300); // the slow pick's answer has landed by now
  assert.equal(await page.locator(".lyric-line", { hasText: "Other line 3" }).count(), 1, "the newer pick stays");
  await until((e) => e?.v?.fingerprint === V3.fingerprint && e.m === 1, "V3, picked");
  await page.evaluate(() => window.audit.snapshot({ item: window.audit.tracks[1] }));
  await page.locator(".lyric-line", { hasText: "Synthetic lyric line" }).first().waitFor();
  await page.evaluate(() => window.audit.snapshot({ item: window.audit.tracks[0] }));
  await page.locator(".lyric-line", { hasText: "Other line 3" }).waitFor();
  await wait(2300);
  const after = await entry();
  assert.equal(after.v.fingerprint, V3.fingerprint, "the hand pick survived the stale answer");
  assert.equal(after.m, 1);
}
