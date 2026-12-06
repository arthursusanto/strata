// A timing offset from before versions existed (`strata.lyricOffsets`) was
// calibrated against what the old pipeline showed. The lookup asks for that
// pick (`{ legacy: true }`); when it comes back, the offset binds to it
// (which pins it) and keeps its timing across restarts. A stand-in during an outage
// gets no offset and leaves it unbound; when the old pipeline has nothing
// timed, the offset is dropped; and the picker can still switch away.
import { reboot, watchBoots } from "../connect.mjs";

const V1 = { provider: "lrclib", id: "1001", fingerprint: "a1a1a1a1a1a1a1a1" };
const OLD = { provider: "musixmatch", id: "7:55", fingerprint: "b2b2b2b2b2b2b2b2" };
const lines = Array.from({ length: 12 }, (_, i) => ({ time_ms: i * 10000, text: `Synthetic lyric line ${i}`, words: null }));
const asOld = (extra) => ({ synced: true, word_synced: false, source: "musixmatch", version: OLD, lines, ...extra });
const versions = [
  { version: V1, granularity: "line", duration_delta_s: 0, lines: 12, text_ok: true },
  { version: OLD, granularity: "line", duration_delta_s: 7, lines: 12, text_ok: true },
];

export default async function ({ page, assert, calls, wait, shot }) {
  await watchBoots(page);
  // Seeds the pre-version offset (−2 s) before the app's own scripts run.
  await page.addInitScript(() => {
    const seed = sessionStorage.getItem("audit.seedLegacy");
    if (!seed) return;
    sessionStorage.removeItem("audit.seedLegacy");
    localStorage.removeItem("strata.lyricChoice");
    localStorage.setItem("strata.lyricOffsets", seed);
  });
  const entry = () => page.evaluate(() => JSON.parse(localStorage.getItem("strata.lyricChoice") ?? "{}").AuditTrack0 ?? null);
  const until = async (check, what) => {
    for (let i = 0; i < 60; i++) {
      if (check(await entry())) return;
      await wait(100);
    }
    throw new Error(`stored choice never became ${what}: ${JSON.stringify(await entry())}`);
  };
  const lastLookup = async () => (await calls("get_lyrics")).at(-1).args;
  const active = async (text) => {
    await page.locator(".lyric-line--active", { hasText: text }).waitFor();
    return page.locator(".lyric-line--active").textContent();
  };
  const boot = async (init, { seed = false } = {}) => {
    if (seed) await page.evaluate(() => sessionStorage.setItem("audit.seedLegacy", JSON.stringify({ AuditTrack0: -2000 })));
    await reboot(page, init);
    await page.locator(".np-line--artist").waitFor();
    await page.locator(".lyric-line--active").waitFor();
  };

  // The old pick comes back: the offset applies (30 s + 0.12 − 2 s → line 2)
  // and binds to it, pinned.
  const init = { legacyLyrics: asOld({ legacy: true }), versionLyrics: { [OLD.fingerprint]: asOld() }, lyricsVersions: versions };
  await boot(init, { seed: true });
  assert.deepEqual((await lastLookup()).remembered, { legacy: true });
  assert.equal(await active("line 2"), "Synthetic lyric line 2");
  // Pinned by its offset, not marked a hand pick (the user never made one).
  await until((e) => e?.v?.fingerprint === OLD.fingerprint && e.o === -2000 && e.m === undefined, "the old pick, −2 s");
  assert.equal(await page.evaluate(() => localStorage.getItem("strata.lyricOffsets")), null, "the old key is folded in");
  await shot("bound");

  // A restart asks for it by version, pinned, and it keeps its timing.
  await boot(init);
  assert.deepEqual((await lastLookup()).remembered, { version: OLD, pinned: true });
  assert.equal(await active("line 2"), "Synthetic lyric line 2");

  // The picker switches away under the normal rules: the offset was for the
  // old pick's timings.
  await page.locator(".lyrics-region").hover();
  await page.locator(".lyr-ver__caption").click();
  await page.locator(".lyr-ver__menu").getByRole("menuitem").first().click();
  assert.equal(await active("line 3"), "Synthetic lyric line 3");
  await until((e) => e?.v?.fingerprint === V1.fingerprint && e.o === undefined && e.m === 1, "V1, picked, no offset");

  // During an outage the old pick can't be known: the stand-in gets no
  // offset, and the offset stays unbound for the next lookup.
  await boot({ legacyLyrics: asOld({ partial: true }) }, { seed: true });
  assert.deepEqual((await lastLookup()).remembered, { legacy: true });
  assert.equal(await active("line 3"), "Synthetic lyric line 3", "no offset on a stand-in");
  await wait(2300); // past the save debounce
  assert.deepEqual(await entry(), { o: -2000 }, "left unbound and untouched");
  await boot({ legacyLyrics: asOld({ partial: true }) });
  assert.deepEqual((await lastLookup()).remembered, { legacy: true }, "asked for again");

  // The old pipeline has nothing timed: the best available comes back
  // unmarked, and the offset goes.
  await boot({ legacyLyrics: null }, { seed: true });
  assert.equal(await active("line 3"), "Synthetic lyric line 3");
  await until((e) => e?.v?.fingerprint === V1.fingerprint && e.o === undefined && e.m === undefined, "V1, no offset");
  await boot({});
  assert.deepEqual((await lastLookup()).remembered, { version: V1, pinned: false });
}
