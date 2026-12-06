// The lyrics version picker: a quiet caption (revealed on hover for synced
// lyrics) opens the versions, best first; a click away is swallowed by the
// catch layer (no seek underneath), ESC closes, and a pick is fetched,
// shown, remembered as a hand pick and asked for again after a reload.
import { reboot, watchBoots } from "../connect.mjs";

const V1 = { provider: "lrclib", id: "1001", fingerprint: "a1a1a1a1a1a1a1a1" };
const V2 = { provider: "musixmatch", id: "71023887:7895510", fingerprint: "b2b2b2b2b2b2b2b2" };
const V3 = { provider: "lrclib", id: "17958359", fingerprint: "c3c3c3c3c3c3c3c3" };
const versions = [
  { version: V2, granularity: "word", duration_delta_s: 0, lines: 51, text_ok: true },
  { version: V1, granularity: "line", duration_delta_s: -1, lines: 12, text_ok: true },
  { version: V3, granularity: "line", duration_delta_s: 7, lines: 52, text_ok: false },
];
const word = (i) => {
  const text = `Picked word line ${i}`;
  let at = i * 10000;
  const words = text.split(/(?<= )/).map((w) => ({ time_ms: (at += 300), text: w }));
  return { time_ms: i * 10000, text, words, end_ms: i * 10000 + 3000 };
};
const picked = { synced: true, word_synced: true, source: "musixmatch", version: V2, lines: Array.from({ length: 12 }, (_, i) => word(i)) };

export default async function ({ page, assert, calls, clearCalls, shot, geometry }) {
  await watchBoots(page);
  const init = { lyricsVersions: versions, versionLyrics: { [V2.fingerprint]: picked } };
  await reboot(page, init);
  await page.locator(".lyric-line--active").waitFor();

  const caption = page.locator(".lyr-ver__caption");
  const opacity = () => caption.evaluate((el) => getComputedStyle(el).opacity);
  assert.equal(await caption.textContent(), "line-synced · LRCLIB");
  assert.equal(await opacity(), "0", "no permanent caption on synced lyrics");
  await page.locator(".lyrics-region").hover();
  assert.equal(await opacity(), "1", "revealed while the pointer is over the lyrics");
  await shot("caption");

  // Open: the versions, best first, the one on screen marked and focused.
  await caption.click();
  const menu = page.locator(".lyr-ver__menu");
  const items = menu.getByRole("menuitem");
  await items.first().waitFor();
  assert.deepEqual(await items.allInnerTexts().then((t) => t.map((s) => s.replace(/\s+/g, " ").trim())), [
    "Musixmatch word-synced fits best match",
    "LRCLIB line-synced fits",
    "LRCLIB line-synced +7 s other edit?",
  ]);
  assert.equal(await menu.locator('[aria-current="true"]').innerText().then((s) => s.split("\n")[0]), "LRCLIB");
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-current")), "true");
  assert.equal((await calls("get_lyrics_versions")).length, 1);
  // Inside the window, above the caption.
  const box = await menu.boundingBox();
  const cap = await caption.boundingBox();
  assert.ok(box.y >= 0 && box.x >= 0 && box.x + box.width <= geometry.width, JSON.stringify(box));
  assert.ok(box.y + box.height <= cap.y + 1, "opens upward from the caption");
  await shot("menu");

  // A click away lands on the catch layer: the menu closes and the lyric
  // line underneath is NOT seeked to.
  await clearCalls();
  const line = await page.locator(".lyric-line", { hasText: /^Synthetic lyric line 1$/ }).boundingBox();
  const at = { x: line.x + 20, y: line.y + line.height / 2 };
  assert.ok(at.y < box.y, "the line clicked is clear of the menu");
  await page.mouse.click(at.x, at.y);
  await menu.waitFor({ state: "detached" });
  assert.equal((await calls("seek")).length, 0, "the dismissing click went no further");

  // ESC closes too; focus returns to the caption.
  await page.locator(".lyrics-region").hover();
  await caption.click();
  await items.first().waitFor();
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "detached" });
  assert.equal(await page.evaluate(() => document.activeElement?.className.includes("lyr-ver__caption")), true);
  assert.equal((await calls("get_lyrics_versions")).length, 0, "the list is kept while the track is on");

  // Pick the word-synced version: fetched pinned, shown, remembered.
  await caption.click();
  await items.first().click();
  await page.locator(".lyric-line", { hasText: "Picked word line 3" }).waitFor();
  assert.deepEqual((await calls("get_lyrics")).at(-1).args.remembered, { version: V2, pinned: true });
  await page.waitForFunction(
    (fp) => {
      const e = JSON.parse(localStorage.getItem("strata.lyricChoice") ?? "{}").AuditTrack0;
      return e?.v?.fingerprint === fp && e.m === 1;
    },
    V2.fingerprint,
    { timeout: 6000 },
  );
  await page.locator(".lyrics-region").hover();
  assert.equal(await caption.textContent(), "word-synced · Musixmatch");
  await shot("picked");

  // A restart asks for the hand pick again, and shows it.
  await reboot(page, init);
  await page.locator(".lyric-line", { hasText: "Picked word line 3" }).waitFor();
  assert.deepEqual((await calls("get_lyrics")).at(-1).args.remembered, { version: V2, pinned: true });

  // Unsynced text keeps its caption on screen, and it is the same control.
  await reboot(page, {
    ...init,
    versionLyrics: {},
    lyrics: { synced: false, word_synced: false, source: "lrclib", version: V3, lines: [{ time_ms: null, text: "Plain words", words: null }] },
  });
  await page.locator(".lyrics-plain").waitFor();
  assert.equal(await caption.textContent(), "unsynced — full text, no timing");
  assert.equal(await opacity(), "1");
  await caption.click();
  await items.first().waitFor();
  await shot("plain-menu");
  await page.keyboard.press("Escape");

  // Picking synced lyrics from unsynced ones keeps the picker (and its list):
  // reopening it asks the providers nothing more.
  await page.evaluate(({ fp, ly }) => window.audit.set({ versionLyrics: { [fp]: ly } }), { fp: V2.fingerprint, ly: picked });
  const asked = (await calls("get_lyrics_versions")).length;
  await caption.click();
  await items.first().click();
  await page.locator(".lyric-line", { hasText: "Picked word line 3" }).waitFor();
  await page.locator(".lyrics-region").hover();
  await caption.click();
  await items.first().waitFor();
  assert.equal((await calls("get_lyrics_versions")).length, asked, "the list outlived the switch to synced lyrics");
  await page.keyboard.press("Escape");
}
