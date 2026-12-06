// The peek row menu stays inside the visible body (bottom row, top row, and
// after scrolling) and offers Play now / Add to queue / Go to album.
import { settle } from "../layout.mjs";

export const everyGeometry = true;

export default async function ({ page, assert, shot }) {
  await page.evaluate(() => window.audit.ui.getState().setPeekOpen(true));
  const body = page.locator(".peek__body");
  const menu = page.locator(".peek__menu--ctx");
  await page.locator(".peek__row-title").first().waitFor(); // real rows, not the loading shimmer
  // Clicking a row while the drawer is still sliding in makes Playwright
  // scroll the row into view first, which reads as "opening the menu
  // scrolled the list": wait for the slide to finish.
  await settle(page, ".peek");

  const lastVisible = () =>
    page.locator(".peek__row").evaluateAll((rows) => {
      const b = document.querySelector(".peek__body").getBoundingClientRect();
      return rows.findLastIndex((r) => r.getBoundingClientRect().bottom <= b.bottom);
    });
  const placement = () =>
    page.evaluate(() => {
      const m = document.querySelector(".peek__menu--ctx").getBoundingClientRect();
      const body = document.querySelector(".peek__body");
      const b = body.getBoundingClientRect();
      return { top: m.top, bottom: m.bottom, bodyTop: b.top, bodyBottom: b.bottom, clipped: Math.max(0, m.bottom - b.bottom), scrollTop: body.scrollTop };
    });

  assert.equal(await body.evaluate((el) => el.scrollTop), 0);
  await page.locator(".peek__row").nth(await lastVisible()).click({ button: "right" });
  await menu.waitFor();
  let p = await placement();
  assert.equal(p.scrollTop, 0, "opening the menu scrolled the list");
  assert.equal(p.clipped, 0, `bottom menu clipped by ${p.clipped}px`);
  assert.ok(p.top >= p.bodyTop, "bottom menu below the body's top");
  await shot("bottom");
  assert.deepEqual(await menu.locator('[role="menuitem"]').allInnerTexts(), ["Play now", "Add to queue", "Go to album"]);
  assert.equal(await menu.locator(".peek__menu-item--hi").innerText(), "Add to queue");
  await page.keyboard.press("Escape");
  assert.equal(await menu.count(), 0);
  assert.equal(await page.locator(".peek--open").count(), 1, "ESC closed only the menu");

  await page.locator(".peek__row").first().click({ button: "right" });
  await menu.waitFor();
  p = await placement();
  assert.ok(p.top >= p.bodyTop && p.clipped === 0, "top menu inside the body");
  await shot("top");
  await page.keyboard.press("Escape");

  await body.evaluate((el) => { el.scrollTop = 1000; });
  await settle(page, ".peek");
  // The drawer is zoomed with the window (peek.css), so the offset can land
  // a fraction off the assignment; what matters is that it then holds.
  const scrolled = await body.evaluate((el) => el.scrollTop);
  assert.equal(Math.round(scrolled), 1000);
  await page.locator(".peek__row").nth(await lastVisible()).click({ button: "right" });
  await menu.waitFor();
  p = await placement();
  assert.equal(p.scrollTop, scrolled, "opening the menu scrolled the list");
  assert.equal(p.clipped, 0, `scrolled menu clipped by ${p.clipped}px`);
  assert.ok(p.top >= p.bodyTop, "scrolled menu below the body's top");
  await shot("scrolled");
  await page.keyboard.press("Escape");

  const row = page.locator(".peek__row").nth(await lastVisible());
  await row.focus();
  await page.keyboard.press("ContextMenu");
  await menu.waitFor();
  p = await placement();
  assert.equal(p.clipped, 0);
  assert.equal(await menu.locator('[role="menuitem"]').first().evaluate((el) => document.activeElement === el), true);
  await page.keyboard.press("Escape");
  assert.equal(await row.evaluate((el) => document.activeElement === el), true, "focus back on the row");
}
