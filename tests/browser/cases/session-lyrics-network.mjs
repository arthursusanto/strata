// S09: "fetch lyrics online" off is a real network opt-out — zero get_lyrics
// across track changes, the show-lyrics switch is unavailable, and the pane
// is gone; hiding lyrics alone keeps fetching.
import { settle } from "../layout.mjs";

export default async function ({ page, assert, snapshot, open, close, calls, clearCalls, wait, shot }) {
  const track = (i) => ({ id: `AuditTrack${i}`, uri: `spotify:track:AuditTrack${i}`, name: `Synthetic Song ${i}`, artists: [{ id: "ArtistFirst", name: "First Artist" }], album: null, duration_ms: 180000 });
  const network = page.getByRole("switch", { name: /^Fetch lyrics online/ });
  const show = page.getByRole("switch", { name: /^Show lyrics/ });
  const openLyrics = async () => {
    await open("settings");
    await page.getByRole("tab", { name: "Lyrics" }).click();
    await network.waitFor();
  };

  // Turn it off through the settings switch.
  await openLyrics();
  assert.match(await network.textContent(), /song title, artist, album and length are sent to Musixmatch and LRCLIB/);
  await network.click();
  assert.equal(await network.getAttribute("aria-checked"), "false");
  await page.getByText("Off — lyrics disabled, nothing is sent.").waitFor();
  assert.equal(await show.isDisabled(), true, "show-lyrics switch unavailable");
  assert.equal(await show.getAttribute("aria-checked"), "false");
  assert.match(await show.textContent(), /Fetch lyrics online/, "says why");
  await settle(page, ".set-panel"); // headless Chromium eases the switch knobs over
  await shot("network-off-settings");
  await close();
  assert.equal(await page.evaluate(() => localStorage.getItem("strata.lyricsNetwork")), "0", "persisted");
  assert.equal(await page.locator(".lyrics-region").count(), 0, "no lyrics pane");
  await shot("network-off");

  await clearCalls();
  await snapshot({ item: track(1) });
  await snapshot({ item: track(2) });
  await wait(300);
  assert.equal((await calls("get_lyrics")).length, 0, "nothing sent");

  // Reload: the preference holds and still nothing is fetched at boot.
  await page.reload();
  await page.locator(".np-line--artist").waitFor();
  await wait(300);
  assert.equal((await calls("get_lyrics")).length, 0);
  await openLyrics();
  assert.equal(await show.isDisabled(), true);

  // Back on: fetching resumes.
  await network.click();
  assert.equal(await show.isDisabled(), false);
  await close();
  await page.locator(".lyric-line").first().waitFor();
  assert.ok((await calls("get_lyrics")).length >= 1);

  // Hidden (not disabled) lyrics still fetch for the energy proxy.
  await openLyrics();
  await show.click();
  await close();
  assert.equal(await page.locator(".lyrics-region").count(), 0);
  await clearCalls();
  await snapshot({ item: track(4) });
  await wait(200);
  assert.equal((await calls("get_lyrics")).length, 1, "hidden ≠ disabled");
}
