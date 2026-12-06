// B01: each now-playing artist is its own control and opens ITS artist page;
// an artist without an id is plain text. Mouse and keyboard.
export default async function ({ page, assert, snapshot, calls, clearCalls, close, shot }) {
  await snapshot({
    item: {
      id: "AuditTrackArtists", uri: "spotify:track:AuditTrackArtists", name: "Three Artists",
      artists: [
        { id: "ArtistFirst", name: "First Artist" },
        { id: null, name: "Idless Artist" },
        { id: "ArtistThird", name: "Third Artist" },
      ],
      album: null, duration_ms: 180000,
    },
  });
  const line = page.locator(".np-line--artist");
  await line.waitFor();
  assert.equal(await line.textContent(), "First Artist, Idless Artist, Third Artist");
  const buttons = line.locator("button");
  assert.equal(await buttons.count(), 2, "only artists with an id are controls");
  await shot("artists");

  await clearCalls();
  await line.getByRole("button", { name: "Third Artist" }).click();
  await page.locator(".spotify-panel").waitFor();
  await page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "show_spotify_view"));
  let shown = await calls("show_spotify_view");
  assert.equal(shown.length, 1);
  assert.deepEqual(shown[0].args.page, { kind: "artist", id: "ArtistThird" });
  assert.equal(await page.locator(".spotify-panel").getAttribute("aria-label"), "Third Artist");
  await close();
  await page.locator(".np-line--artist").waitFor();

  // Keyboard: the first artist button, Tab skips the plain-text artist,
  // Enter opens the third.
  await clearCalls();
  await line.getByRole("button", { name: "First Artist" }).focus();
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Third Artist");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "show_spotify_view"));
  shown = await calls("show_spotify_view");
  assert.deepEqual(shown[0].args.page, { kind: "artist", id: "ArtistThird" });
}
