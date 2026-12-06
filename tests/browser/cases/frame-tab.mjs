// Audit B33 (keyboard path): with the drawer tucked, a full Tab cycle through
// the app never lands on a control inside the offscreen drawer (the switcher
// button and the list, a keyboard-focusable scroller, used to be Tab stops)
// and never pans the frame. Then the drawer opens and its controls are
// reachable again, and it tucks back cleanly with no transition.
export default async function ({ page, assert, shot }) {
  const state = () => page.evaluate(() => {
    const a = document.activeElement;
    return {
      scrollLeft: document.querySelector(".app-frame").scrollLeft,
      canvasLeft: document.querySelector(".canvas").getBoundingClientRect().left,
      focus: a === document.body ? "body" : `${a.tagName.toLowerCase()}.${a.className}`,
      inPeek: !!a?.closest(".peek"),
    };
  });

  const stops = [];
  for (let i = 0; i < 80; i++) {
    await page.keyboard.press("Tab");
    const s = await state();
    if (s.focus === "body") break;
    stops.push(s);
  }
  assert.ok(stops.length > 5 && stops.length < 80, `Tab cycle did not wrap: ${stops.length} stops`);
  for (const s of stops) {
    assert.equal(s.inPeek, false, `Tab landed inside the tucked drawer: ${s.focus}`);
    assert.equal(s.scrollLeft, 0, `frame panned at Tab stop ${s.focus}`);
    assert.equal(s.canvasLeft, 0, `canvas moved at Tab stop ${s.focus}`);
  }
  // Every transport/chrome button is still in the cycle.
  assert.ok(stops.some((s) => s.focus.includes("transport__play")), "play button not reachable");
  assert.ok(stops.some((s) => s.focus.includes("icon-btn")), "chrome buttons not reachable");
  await shot("tucked");

  // Open: the drawer settles flush with the right edge (the `right` transition
  // still runs here; on the owner's machine it does not — either way the
  // class-driven end position is what counts) and its switcher is reachable.
  const settled = (right) => page.waitForFunction((right) => {
    const peek = document.querySelector(".peek").getBoundingClientRect();
    return Math.round(document.querySelector(".app-frame").clientWidth - peek.right) === right;
  }, right);
  await page.evaluate(() => window.audit.ui.getState().setPeekOpen(true));
  await settled(0);
  const switcherFocused = await page.evaluate(() => {
    document.querySelector(".peek__switcher").focus();
    return document.activeElement?.className === "peek__switcher";
  });
  assert.equal(switcherFocused, true, "switcher not focusable while open");
  await shot("open");

  // Tuck via the handle: focus leaves the drawer, geometry is back to the
  // 34px sliver (the drawer's width follows the window's chrome scale).
  const peekWidth = await page.locator(".peek").evaluate((el) => el.getBoundingClientRect().width);
  await page.locator(".peek__handle").click();
  await settled(34 - Math.round(peekWidth));
  const tucked = await state();
  assert.equal(tucked.inPeek, false, `focus stayed inside the tucked drawer: ${tucked.focus}`);
  assert.equal(tucked.scrollLeft, 0);
  assert.equal(tucked.canvasLeft, 0);
}
