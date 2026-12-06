// A first launch, from nothing to playing: the connection page walks the
// Spotify developer app, the browser sign-in, then the desktop app and device
// steps.
import { cardSettled, reboot, watchBoots } from "../connect.mjs";

export const everyGeometry = true;

const REDIRECT = "http://127.0.0.1:8888/callback";
const SETUP_LABELS = ["Spotify developer app", "Spotify account", "Spotify desktop app", "Playback device"];

export default async function ({ page, geometry, assert, calls, clearCalls, fixture, shot }) {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await watchBoots(page);
  const title = page.locator(".cx-title");
  const step = (n) => page.locator(".cx-step").nth(n);
  const labels = () => page.locator(".cx-step__label").allTextContents();
  const waitForCall = (cmd) => page.waitForFunction((cmd) => window.audit.calls.some((c) => c.cmd === cmd), cmd);

  await page.evaluate(() => localStorage.clear());
  await reboot(page, { clientId: null, playback: null }, { firstLogin: true, loggedOut: true });
  await title.filter({ hasText: "Create a Spotify developer app" }).waitFor();
  await cardSettled(page);
  assert.deepEqual(await labels(), SETUP_LABELS);
  assert.match(await step(0).getAttribute("class"), /cx-step--current/);
  assert.match(await page.locator(".cx-eyebrow").textContent(), /FIRST-TIME SETUP/);
  assert.equal(await page.getByRole("button", { name: "Continue to Strata" }).count(), 0, "a way past setup");
  assert.equal(await page.getByRole("button", { name: "Back to sign-in" }).count(), 0);
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Client ID");
  const fit = await page.evaluate(() => {
    const card = document.querySelector(".cx-card");
    const r = card.getBoundingClientRect();
    const bar = document.querySelector(".top-right-bar").getBoundingClientRect();
    return { scrolls: card.scrollHeight > card.clientHeight + 1, top: r.top, bottom: r.bottom, right: r.right, barBottom: bar.bottom, barLeft: bar.left, H: innerHeight };
  });
  assert.ok(!fit.scrolls, `the setup card scrolls at ${geometry.name}: ${JSON.stringify(fit)}`);
  assert.ok(fit.top >= fit.barBottom || fit.right <= fit.barLeft, `setup card under the window controls: ${JSON.stringify(fit)}`);
  assert.ok(fit.bottom <= fit.H, JSON.stringify(fit));
  await shot("setup");

  await clearCalls();
  await page.getByRole("button", { name: "Open the dashboard" }).click();
  await waitForCall("open_link");
  assert.deepEqual((await calls("open_link")).map((c) => c.args), [{ link: "dashboard" }]);

  const copy = page.getByRole("button", { name: `Copy ${REDIRECT}` });
  await copy.click();
  await copy.filter({ hasText: "Copied" }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), REDIRECT);

  const input = page.getByRole("textbox", { name: "Client ID" });
  const save = page.getByRole("button", { name: "Continue", exact: true });
  assert.ok(await save.isDisabled());
  await input.fill("my client secret?");
  await page.locator(".cx-note--warn", { hasText: "32 characters" }).waitFor();
  assert.ok(await save.isDisabled());
  await input.press("Enter");
  assert.equal((await calls("set_client_id")).length, 0);
  await shot("setup-invalid");

  await input.fill('  "ABCDEF0123456789abcdef0123456789" ');
  assert.equal(await page.locator(".cx-note--warn").count(), 0);
  await save.click();
  await title.filter({ hasText: "Connect your Spotify account" }).waitFor();
  assert.deepEqual((await calls("set_client_id")).map((c) => c.args.clientId), ["abcdef0123456789abcdef0123456789"]);
  assert.match(await step(0).getAttribute("class"), /cx-step--done/);
  assert.match(await step(0).textContent(), /Client ID saved/);
  assert.match(await step(1).getAttribute("class"), /cx-step--current/);
  await page.locator(".cx-note", { hasText: "album or search page" }).waitFor();
  await cardSettled(page);
  await shot("login");

  await page.evaluate(() => window.audit.set({ loginHangs: true }));
  await clearCalls();
  await page.getByRole("button", { name: "Connect Spotify" }).click();
  await page.locator(".cx-tips", { hasText: "INVALID_CLIENT: Invalid redirect URI" }).waitFor();
  assert.match(await step(1).getAttribute("class"), /cx-step--active/);
  assert.match(await step(1).textContent(), /Waiting for your browser/);
  assert.ok(await page.locator(".cx-primary").isDisabled());
  await shot("waiting-for-browser");
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.getByRole("button", { name: "Connect Spotify" }).waitFor();
  assert.equal((await calls("cancel_login")).length, 1);
  assert.equal(await page.locator(".cx-help--warn").count(), 0, "a cancel showed an error");
  assert.equal(await page.locator(".cx-tips").count(), 0);

  await page.evaluate(() => window.audit.set({ loginHangs: false }));
  await fixture({ delays: { ensure_spotify_ready: 1500 } });
  await page.getByRole("button", { name: "Connect Spotify" }).click();
  await page.locator(".cx-step--done", { hasText: "Signed in as Next Audit User" }).waitFor();
  assert.deepEqual(await labels(), SETUP_LABELS);
  assert.match(await step(0).getAttribute("class"), /cx-step--done/);
  await page.getByRole("button", { name: "Continue to Strata" }).waitFor();
  await shot("connecting");
  await page.locator(".canvas, .idle").first().waitFor({ timeout: 8000 });
  assert.equal(await page.evaluate(() => localStorage.getItem("strata.hadSession")), "1");

  await page.evaluate(() => window.audit.player.getState().applySnapshot({ state: null, authorized: false, session: "revoked" }));
  await title.filter({ hasText: "Sign in again" }).waitFor();
  assert.deepEqual(await labels(), ["Spotify account", "Spotify desktop app", "Playback device"]);
  assert.match(await page.locator(".cx-eyebrow").textContent(), /^SIGN IN$/);
  await page.getByRole("button", { name: "Connect Spotify" }).click();
  await page.locator(".canvas, .idle").first().waitFor({ timeout: 8000 });

  await reboot(page, { playback: null, delays: { ensure_spotify_ready: 1500 } });
  await page.locator(".cx-card").waitFor();
  assert.deepEqual(await labels(), ["Spotify account", "Spotify desktop app", "Playback device"]);
  assert.equal(await page.locator(".cx-howto, .cx-input").count(), 0);
  await page.locator(".canvas, .idle").first().waitFor({ timeout: 8000 });
}
