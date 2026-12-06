// Settings › Lyrics. "Show lyrics" hides and shows the pane; "Fetch lyrics
// online" off is a real network opt-out.
export default async function ({ page, assert, snapshot, open, close, calls, clearCalls, wait }) {
  const track = (i) => ({ id: `AuditTrack${i}`, uri: `spotify:track:AuditTrack${i}`, name: `Synthetic Song ${i}`, artists: [{ id: "ArtistFirst", name: "First Artist" }], album: null, duration_ms: 180000 });
  const show = page.getByRole("switch", { name: /^Show lyrics/ });
  const network = page.getByRole("switch", { name: /^Fetch lyrics online/ });
  const pane = page.locator(".lyrics-region");
  const openLyrics = async () => {
    await open({ kind: "settings", section: "lyrics" });
    await show.waitFor();
  };

  await pane.waitFor();
  await openLyrics();
  assert.equal(await show.getAttribute("aria-checked"), "true");
  await show.click();
  assert.equal(await show.getAttribute("aria-checked"), "false");
  await close();
  await page.locator(".rest-hero").waitFor();
  assert.equal(await pane.count(), 0, "lyrics pane hidden");

  await page.reload();
  await page.locator(".rest-hero").waitFor();
  await open({ kind: "settings", section: "account" });
  await page.getByRole("button", { name: "Log out" }).click();
  await page.getByRole("button", { name: "Connect Spotify" }).click();
  await page.locator(".rest-hero").waitFor();
  assert.equal(await pane.count(), 0, "still hidden after a logout");
  await openLyrics();
  assert.equal(await show.getAttribute("aria-checked"), "false");
  await show.click();
  await close();
  await page.locator(".lyric-line").first().waitFor();

  await openLyrics();
  await network.click();
  assert.equal(await network.getAttribute("aria-checked"), "false");
  assert.equal(await show.isDisabled(), true, "show-lyrics switch unavailable");
  assert.equal(await show.getAttribute("aria-checked"), "false");
  await close();
  assert.equal(await pane.count(), 0, "no lyrics pane");
  await clearCalls();
  await snapshot({ item: track(1) });
  await snapshot({ item: track(2) });
  await wait(300);
  assert.equal((await calls("get_lyrics")).length, 0, "nothing sent");

  await page.reload();
  await page.locator(".np-line--artist").waitFor();
  await wait(300);
  assert.equal((await calls("get_lyrics")).length, 0);
  await openLyrics();
  assert.equal(await show.isDisabled(), true);

  await network.click();
  assert.equal(await show.isDisabled(), false);
  await close();
  await page.locator(".lyric-line").first().waitFor();

  // Hidden (not disabled) lyrics are still fetched: they drive the backdrop.
  await openLyrics();
  await show.click();
  await close();
  await page.locator(".rest-hero").waitFor();
  await clearCalls();
  await snapshot({ item: track(4) });
  await page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "get_lyrics"));

  const centre = async (locator) => {
    const b = await locator.boundingBox();
    return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  };
  const play = await centre(page.getByRole("button", { name: "Play" }));
  const library = await centre(page.getByRole("button", { name: "Library" }));
  for (const [what, at] of [["play", play], ["library", library]]) {
    await open("settings");
    await page.locator(".set-panel").waitFor();
    await clearCalls();
    await page.mouse.click(at.x, at.y);
    await page.locator(".set-panel").waitFor({ state: "detached" });
    await wait(200);
    assert.equal((await calls("resume")).length + (await calls("pause")).length, 0, `dismissing over ${what} also played`);
    assert.equal(await page.evaluate(() => window.audit.ui.getState().overlay), null, `dismissing over ${what} opened something`);
  }
  // Control: the same play click with nothing open does play.
  await page.mouse.click(play.x, play.y);
  await page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "resume"));

  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.locator(".set-panel").waitFor();
  await page.getByRole("button", { name: "Close settings" }).click();
  await page.locator(".set-panel").waitFor({ state: "detached" });
}
