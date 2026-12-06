// The lyrics version shown for a track is remembered and asked for again;
// a timing offset belongs to that version — after a reload it applies to
// the same version only, a stand-in (partial) never replaces it (and its
// own calibration lasts the session only), and a real version change drops
// it.
import { reboot, watchBoots } from "../connect.mjs";

const V1 = { provider: "lrclib", id: "1001", fingerprint: "a1a1a1a1a1a1a1a1" };
const V2 = { provider: "musixmatch", id: "7:55", fingerprint: "b2b2b2b2b2b2b2b2" };
const lines = Array.from({ length: 12 }, (_, i) => ({ time_ms: i * 10000, text: `Synthetic lyric line ${i}`, words: null }));
const asV2 = (partial) => ({ synced: true, word_synced: false, source: "musixmatch", partial, version: V2, lines });

export default async function ({ page, assert, calls, wait, shot }) {
  await watchBoots(page);
  const entry = () => page.evaluate(() => JSON.parse(localStorage.getItem("strata.lyricChoice") ?? "{}").AuditTrack0 ?? null);
  // The choice is saved on a 2 s debounce: poll for the expected state.
  const until = async (check, what) => {
    for (let i = 0; i < 60; i++) {
      const e = await entry();
      if (check(e)) return e;
      await wait(100);
    }
    throw new Error(`stored choice never became ${what}: ${JSON.stringify(await entry())}`);
  };
  const active = async (text) => {
    await page.locator(".lyric-line--active", { hasText: text }).waitFor();
    return page.locator(".lyric-line--active").textContent();
  };
  const lastLookup = async () => (await calls("get_lyrics")).at(-1).args;
  const boot = async (init) => {
    await reboot(page, init);
    await page.locator(".np-line--artist").waitFor();
    await page.locator(".lyric-line--active").waitFor();
  };

  // First listen: nothing remembered yet; the version shown is remembered.
  await page.locator(".lyric-line--active").waitFor();
  assert.equal((await lastLookup()).remembered, undefined);
  // 30 s + the 120 ms auto calibration → line 3 (30 s).
  assert.equal(await active("line 3"), "Synthetic lyric line 3");
  await until((e) => e?.v?.fingerprint === V1.fingerprint && e.o === undefined, "V1");

  // Calibrate −0.2 s: 29.92 s → line 2, tied to V1.
  await page.locator(".lyrics-scroll").hover();
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, -100);
  await wait(150); // two distinct notches (Playwright coalesces back-to-back wheels)
  await page.mouse.wheel(0, -100);
  await page.keyboard.up("Control");
  await page.locator(".lyrics-sync-flash", { hasText: "−0.2s" }).waitFor();
  // Paused, the calibration itself wakes the lyric clock: no playback
  // snapshot is needed for the highlight to move.
  assert.equal(await active("line 2"), "Synthetic lyric line 2");
  await until((e) => e?.v?.fingerprint === V1.fingerprint && e.o === -200, "V1 with −200 ms");

  // Next listen (a restart): V1 is asked for, pinned, and the offset applies.
  await boot({});
  assert.deepEqual((await lastLookup()).remembered, { version: V1, pinned: true });
  assert.equal(await active("line 2"), "Synthetic lyric line 2", "the offset survived the reload");
  await shot("remembered");

  // A stand-in while V1 is unreachable: shown without the offset, never remembered.
  await boot({ lyrics: asV2(true) });
  assert.equal(await active("line 3"), "Synthetic lyric line 3", "no offset on other timings");
  await wait(2300); // past the save debounce: nothing may have been written
  const kept = await entry();
  assert.equal(kept.v.fingerprint, V1.fingerprint);
  assert.equal(kept.o, -200);

  // Calibrating the stand-in: its own timing moves (−0.3 s → line 2), for
  // this session only, and the remembered V1 with its −200 ms is untouched.
  await page.locator(".lyrics-scroll").hover();
  await page.keyboard.down("Control");
  for (let i = 0; i < 3; i++) {
    await page.mouse.wheel(0, -100);
    await wait(150);
  }
  await page.keyboard.up("Control");
  await page.locator(".lyrics-sync-flash", { hasText: "−0.3s" }).waitFor();
  assert.equal(await active("line 2"), "Synthetic lyric line 2", "the stand-in's calibration applies to it");
  await shot("stand-in-calibrated");
  await wait(2300);
  assert.deepEqual(await entry(), { v: V1, o: -200 }, "the remembered version and its offset stay");

  // V1 back: the offset applies again.
  await boot({});
  assert.equal(await active("line 2"), "Synthetic lyric line 2");

  // V1 gone for good (a complete answer with other timings): the offset is
  // dropped with it, and never comes back.
  await boot({ lyrics: asV2(false) });
  assert.equal(await active("line 3"), "Synthetic lyric line 3");
  await until((e) => e?.v?.fingerprint === V2.fingerprint && e.o === undefined, "V2 without an offset");
  await boot({});
  assert.deepEqual((await lastLookup()).remembered, { version: V2, pinned: false });
  assert.equal(await active("line 3"), "Synthetic lyric line 3", "the dropped offset stays dropped");
}
