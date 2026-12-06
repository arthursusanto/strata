// The version picker opened from the keyboard while the peek drawer is open
// (the lyrics are dimmed then: their opacity makes a stacking context of the
// lyrics column). The menu and its click-away catch layer must still sit
// above everything: the menu is usable, and a click away — on the transport
// or the drawer — only closes the menu, never activates what is underneath
// (owner rule: a dismissing click goes no further).
import { reboot, watchBoots } from "../connect.mjs";

const V1 = { provider: "lrclib", id: "1001", fingerprint: "a1a1a1a1a1a1a1a1" };
const V2 = { provider: "musixmatch", id: "71023887:7895510", fingerprint: "b2b2b2b2b2b2b2b2" };
const versions = [
  { version: V2, granularity: "word", duration_delta_s: 0, lines: 51, text_ok: true },
  { version: V1, granularity: "line", duration_delta_s: -1, lines: 12, text_ok: true },
];

export default async function ({ page, assert, calls, clearCalls, shot }) {
  await watchBoots(page);
  await reboot(page, { lyricsVersions: versions });
  await page.locator(".lyric-line--active").waitFor();

  const caption = page.locator(".lyr-ver__caption");
  const menu = page.locator(".lyr-ver__menu");
  const items = menu.getByRole("menuitem");
  const openFromKeyboard = async () => {
    // Tab to the caption, as a keyboard user would, and press Enter.
    for (let i = 0; i < 300; i++) {
      if (await caption.evaluate((el) => el === document.activeElement)) break;
      await page.keyboard.press("Tab");
    }
    assert.equal(await caption.evaluate((el) => el === document.activeElement), true, "the caption is reachable by Tab");
    await page.keyboard.press("Enter");
    await items.first().waitFor();
  };
  const centre = async (locator) => {
    const b = await locator.boundingBox();
    return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  };

  // Peek open: the lyrics dim.
  await page.locator(".peek").click();
  await page.locator(".peek--open").waitFor();
  await page.locator(".peek").evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
  assert.equal(await page.locator(".lyrics-region").evaluate((el) => getComputedStyle(el).opacity), "0.45");

  await openFromKeyboard();
  await shot("menu-over-peek");
  // The menu is on top where it is drawn: its first item is what a click
  // there hits.
  const first = await centre(items.first());
  assert.equal(
    await page.evaluate(({ x, y }) => !!document.elementFromPoint(x, y)?.closest(".lyr-ver__menu"), first),
    true,
    "the menu is under the pointer, not covered",
  );

  // A click away on the play button closes the menu and goes no further.
  await clearCalls();
  const play = await centre(page.locator(".transport__play"));
  await page.mouse.click(play.x, play.y);
  await menu.waitFor({ state: "detached" });
  const sent = (await page.evaluate(() => window.audit.sent())).filter((c) => !c.startsWith("get_"));
  assert.deepEqual(sent, [], "the dismissing click reached nothing underneath");
  assert.equal(await page.locator(".peek--open").count(), 1, "the drawer stayed open");

  // A click away on a drawer row (the one in the middle of the drawer's
  // list): the same.
  await openFromKeyboard();
  await page.locator(".peek__row-title").first().waitFor();
  await clearCalls();
  const row = await centre(page.locator(".peek__body"));
  assert.equal(
    await page.evaluate(({ x, y }) => {
      const catcher = document.querySelector(".lyr-ver__catch");
      catcher.style.pointerEvents = "none"; // what lies under the catch layer
      const hit = document.elementFromPoint(x, y)?.closest(".peek__row");
      catcher.style.pointerEvents = "";
      return !!hit;
    }, row),
    true,
    "a drawer row lies under the click",
  );
  await page.mouse.click(row.x, row.y);
  await menu.waitFor({ state: "detached" });
  const sent2 = (await page.evaluate(() => window.audit.sent())).filter((c) => !c.startsWith("get_"));
  assert.deepEqual(sent2, [], "no track was played");

  // And the menu works: a pick from it is fetched.
  await openFromKeyboard();
  await clearCalls();
  const pick = await centre(items.first());
  await page.mouse.click(pick.x, pick.y);
  await menu.waitFor({ state: "detached" });
  await page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "get_lyrics"));
  assert.deepEqual((await calls("get_lyrics")).at(-1).args.remembered, { version: V2, pinned: true });
}
