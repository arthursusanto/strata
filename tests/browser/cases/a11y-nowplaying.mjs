// B20/B01: the now-playing lines are real buttons that keep the exact type
// of the plain lines they replaced (no visual change), and open the album.
export default async function ({ page, assert, calls, clearCalls, close }) {
  // The type ladder scales with the window; its designed sizes hold at 1000x720.
  await page.setViewportSize({ width: 1000, height: 720 });
  const styles = await page.evaluate(() => {
    const pick = (el) => {
      const c = getComputedStyle(el);
      return { tag: el.tagName, fontSize: c.fontSize, fontWeight: c.fontWeight, color: c.color, display: c.display, textAlign: c.textAlign, padding: c.padding };
    };
    const title = document.querySelector(".art-col__title");
    const album = document.querySelector(".np-line:not(.np-line--artist)");
    const artistLine = document.querySelector(".np-line--artist");
    const artist = artistLine.querySelector("button");
    return { title: pick(title), album: pick(album), artistLine: pick(artistLine), artist: pick(artist) };
  });
  assert.equal(styles.title.tag, "BUTTON");
  assert.equal(styles.title.fontSize, "30px");
  assert.equal(styles.title.fontWeight, "600");
  assert.equal(styles.title.textAlign, "left");
  assert.equal(styles.album.tag, "BUTTON");
  assert.equal(styles.album.fontSize, "15px");
  assert.equal(styles.album.fontWeight, "500");
  assert.equal(styles.album.display, "block");
  assert.equal(styles.artist.fontSize, styles.artistLine.fontSize);
  assert.equal(styles.artist.fontSize, "12.5px");
  assert.equal(styles.artist.fontWeight, "400");
  assert.equal(styles.artist.color, styles.artistLine.color);
  assert.equal(styles.artist.padding, "0px");

  // Accessible names and activation.
  const openedPage = () => page.evaluate(() => {
    const o = window.audit.ui.getState().overlay;
    return o?.kind === "spotify" ? o.page.kind : o?.kind ?? null;
  });
  await clearCalls();
  await page.getByRole("button", { name: "Synthetic Album" }).focus();
  await page.keyboard.press("Enter");
  await page.locator(".spotify-panel").waitFor();
  assert.equal(await openedPage(), "album");
  assert.equal((await calls("resume")).length, 0, "Enter on a line never reaches the play shortcut");
  await close();
  await page.locator(".art-col__title").click();
  assert.equal(await openedPage(), "album");
  await close();
}
