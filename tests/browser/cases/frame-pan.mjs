// Audit B33: the app frame must never pan horizontally. The audit's
// liked-shuffle -> settings/device sequence reached .app-frame.scrollLeft
// === 282 (the tucked drawer's offscreen width) because Playwright retries a
// pointer action whose hit-target check failed mid-animation with
// element.scrollIntoView({ block: "center", inline: "center" }), and an
// overflow:hidden frame is still programmatically scrollable. Replays the
// sequence, then forces those scroll calls directly (the retry is
// timing-dependent), and checks the canvas never moved.
export default async function ({ page, assert, open, close, snapshot, shot, wait }) {
  const layout = () => page.evaluate(() => {
    const box = (sel) => {
      const b = document.querySelector(sel).getBoundingClientRect();
      return [Math.round(b.left), Math.round(b.top), Math.round(b.width)];
    };
    return {
      scrollLeft: document.querySelector(".app-frame").scrollLeft,
      canvas: box(".canvas"),
      art: box(".art-col, .rest-hero, .art-portrait"),
      peek: box(".peek"),
    };
  });
  const atBoot = await layout();
  assert.equal(atBoot.scrollLeft, 0);
  assert.equal(atBoot.canvas[0], 0);
  const expectUnmoved = async (step) => {
    const now = await layout();
    assert.deepEqual(now, atBoot, `frame panned at step "${step}"`);
  };

  // The audit's sequence, verbatim.
  const focused = await page.evaluate(() => {
    document.querySelector(".peek__switcher").focus();
    return !!document.activeElement?.closest(".peek");
  });
  assert.equal(focused, false, "focus() reached a control inside the tucked drawer");
  await wait(300);
  await expectUnmoved("switcher focus while tucked");
  await page.getByTitle("Previous", { exact: true }).click();
  await open({ kind: "spotify", page: { kind: "liked" } });
  await page.locator(".spotify-panel").waitFor();
  await page.evaluate(() => window.audit.emit("spotify-view://play", { action: "liked", track: null, shuffle: true }));
  await page.locator(".spotify-panel").waitFor({ state: "detached" });
  await expectUnmoved("liked shuffle");
  await snapshot({ is_playing: false });
  await open("settings");
  const speaker = page.getByText("Audit Speaker", { exact: true });
  await speaker.waitFor();
  await speaker.click();
  await expectUnmoved("device click");
  await shot("settings");
  await expectUnmoved("settings screenshot");

  // What the automation retry does, forced deterministically, plus the same
  // call on content inside the tucked drawer and a direct scroll assignment.
  await page.evaluate(() => {
    for (const sel of [".dev-row", ".peek__meta", ".peek__row"]) {
      document.querySelector(sel)?.scrollIntoView({ block: "center", inline: "center" });
    }
    document.querySelector(".app-frame").scrollLeft = 282;
  });
  await expectUnmoved("forced scrollIntoView / scrollLeft assignment");
  await close();
  await expectUnmoved("settings closed");
  await shot("canvas");
}
