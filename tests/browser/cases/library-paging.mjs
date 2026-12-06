// B22: a partial playlists listing says so ("75 of 130") and pages further
// into the same grid; the note and "Show more" go once it is complete.
export default async function ({ page, assert, open, calls, clearCalls, shot }) {
  await page.evaluate(() => {
    const a = window.audit;
    a.limits.get_my_playlists = 75;
    for (let i = 1; i < 130; i++) {
      a.playlists.push({ ...a.playlists[0], id: `AuditPlaylist${i}`, uri: `spotify:playlist:AuditPlaylist${i}`, name: `Synthetic Playlist ${i}` });
    }
  });

  await open("library");
  const count = page.locator(".lib-section__count");
  await count.first().waitFor();
  assert.equal(await count.first().innerText(), "75 of 130");
  assert.equal(await page.locator(".lib-tile").count(), 75);
  await shot("partial");

  await clearCalls();
  await page.getByRole("button", { name: "Show more" }).click();
  await page.locator(".lib-tile").nth(129).waitFor();
  const fetches = await calls("get_my_playlists");
  assert.equal(fetches.length, 1);
  assert.equal(fetches[0].args.offset, 75);
  assert.equal(await page.locator(".lib-tile").count(), 130);
  assert.equal(await count.count(), 0, "count note gone once complete");
  assert.equal(await page.getByRole("button", { name: "Show more" }).count(), 0);

  // A tile from the appended page opens its own Spotify page.
  await clearCalls();
  await page.locator(".lib-tile", { hasText: "Synthetic Playlist 120" }).click();
  await page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "show_spotify_view"));
  assert.deepEqual((await calls("show_spotify_view"))[0].args.page, { kind: "playlist", id: "AuditPlaylist120" });
}
