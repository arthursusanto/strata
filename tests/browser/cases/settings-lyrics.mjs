// The lyrics toggle lives in Settings › Lyrics now: the top bar has no lyrics
// button, the switch hides and shows the pane, the choice survives a reload
// and a logout (a machine preference). And the panel's dim layer swallows
// the dismissing click: what was under it (the play button, a top-bar
// button) does not also act.
import { settle } from "../layout.mjs";

export default async function ({ page, assert, open, close, calls, clearCalls, wait, shot }) {
  const show = page.getByRole("switch", { name: /^Show lyrics/ });
  const openLyrics = async () => {
    await open("settings");
    await page.getByRole("tab", { name: "Lyrics" }).click();
    await show.waitFor();
  };

  // Top bar: search, library, queue, settings — no lyrics button.
  const bar = await page.locator(".top-right-bar button").evaluateAll((els) => els.map((e) => e.getAttribute("aria-label") ?? e.getAttribute("title")));
  assert.deepEqual(bar, ["Search", "Library", "Queue", "Settings", "Minimize", "Maximize", "Close"]);
  assert.equal(await page.locator(".top-quote").count(), 0);

  // The switch hides the pane and shows it again.
  await page.locator(".lyrics-region").waitFor();
  await openLyrics();
  assert.equal(await show.getAttribute("aria-checked"), "true");
  const knob = () => show.locator(".set-switch").evaluate((el) => getComputedStyle(el, "::after").left);
  assert.equal(await knob(), "16px", "knob on the right when on");
  await show.click();
  assert.equal(await show.getAttribute("aria-checked"), "false");
  await settle(page, ".set-panel");
  assert.equal(await knob(), "2px", "knob on the left when off");
  await shot("switch-off");
  await close();
  await page.locator(".rest-hero").waitFor();
  assert.equal(await page.locator(".lyrics-region").count(), 0, "lyrics pane hidden");
  assert.equal(await page.evaluate(() => localStorage.getItem("strata.lyricsOn")), "0", "persisted");
  await shot("hidden");

  // Survives a reload.
  await page.reload();
  await page.locator(".np-line--artist").waitFor();
  await page.locator(".rest-hero").waitFor();
  assert.equal(await page.locator(".lyrics-region").count(), 0, "still hidden after reload");
  await openLyrics();
  assert.equal(await show.getAttribute("aria-checked"), "false");
  await show.click();
  await close();
  await page.locator(".lyrics-region").waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem("strata.lyricsOn")), "1");

  // Survives a logout (the backend wipes the whole profile's storage).
  await openLyrics();
  await show.click();
  await page.getByRole("tab", { name: "Account" }).click();
  await page.getByRole("button", { name: "Log out" }).click();
  await page.getByRole("button", { name: "Connect Spotify" }).waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem("strata.lyricsOn")), "0", "machine preference survives logout");
  await page.getByRole("button", { name: "Connect Spotify" }).click();
  await page.locator(".np-line--artist").waitFor();
  await page.locator(".rest-hero").waitFor();
  await openLyrics();
  await show.click();
  await close();
  await page.locator(".lyric-line").first().waitFor();

  // Dismissal swallows the click: a click outside the panel lands on the
  // dim layer, closes the panel, and goes no further — over the play button
  // it does not play, over the top bar it does not open the library.
  const centre = async (locator) => {
    const b = await locator.boundingBox();
    return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  };
  const play = await centre(page.getByRole("button", { name: "Play" }));
  const library = await centre(page.getByRole("button", { name: "Library" }));
  for (const [what, at] of [["play", play], ["library", library]]) {
    await open("settings");
    await page.locator(".set-panel").waitFor();
    assert.equal(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.className, at), "dim", `the dim is on top of ${what}`);
    await clearCalls();
    await page.mouse.click(at.x, at.y);
    await page.locator(".set-panel").waitFor({ state: "detached" });
    await wait(300);
    assert.equal((await calls("resume")).length + (await calls("pause")).length, 0, `dismissing over ${what} did not play`);
    assert.equal(await page.evaluate(() => window.audit.ui.getState().overlay), null, `dismissing over ${what} opened nothing`);
  }
  // (Control: the same play click with nothing open does play.)
  await page.mouse.click(play.x, play.y);
  await page.waitForFunction(() => window.audit.calls.some((c) => c.cmd === "resume"));

  // The gear opens it; the panel's ✕ closes it.
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.locator(".set-panel").waitFor();
  assert.equal(await page.getByRole("button", { name: "Settings", exact: true }).getAttribute("aria-pressed"), "true");
  await page.getByRole("button", { name: "Close settings" }).click();
  await page.locator(".set-panel").waitFor({ state: "detached" });
}
