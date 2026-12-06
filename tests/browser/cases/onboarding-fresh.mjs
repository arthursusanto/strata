// A friend's first launch, from nothing to playing: the connection page
// walks the Spotify developer app (dashboard link, redirect URI copy,
// Client ID paste + validation), the browser sign-in (waiting, the error-page
// tips, cancel), then carries straight on into the desktop app and device
// steps. The next launch is a returning user's: no setup steps at all.
import { cardSettled, reboot, watchBoots } from "../connect.mjs";

const REDIRECT = "http://127.0.0.1:8888/callback";
const SETUP_LABELS = ["Spotify developer app", "Spotify account", "Spotify desktop app", "Playback device"];

export default async function ({ page, geometry, assert, calls, clearCalls, fixture, shot }) {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await watchBoots(page);
  const title = page.locator(".cx-title");
  const step = (n) => page.locator(".cx-step").nth(n);
  const labels = () => page.locator(".cx-step__label").allTextContents();
  const waitForCall = (cmd) => page.waitForFunction((cmd) => window.audit.calls.some((c) => c.cmd === cmd), cmd);

  // A fresh machine: no Client ID, no session, nothing remembered.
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
  // The whole guide is on screen at once at both geometries: no scrolling
  // inside the card, clear of the window controls.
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

  // The dashboard opens through the allowlisted command.
  await clearCalls();
  await page.getByRole("button", { name: "Open the dashboard" }).click();
  await waitForCall("open_link");
  assert.deepEqual((await calls("open_link")).map((c) => c.args), [{ link: "dashboard" }]);

  // The redirect URI copies exactly.
  const copy = page.getByRole("button", { name: `Copy ${REDIRECT}` });
  await copy.click();
  await copy.filter({ hasText: "Copied" }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), REDIRECT);

  // Not a Client ID: said so, and nothing is saved (button or Enter).
  const input = page.getByRole("textbox", { name: "Client ID" });
  const save = page.getByRole("button", { name: "Continue", exact: true });
  assert.ok(await save.isDisabled());
  await input.fill("my client secret?");
  await page.locator(".cx-note--warn", { hasText: "32 characters" }).waitFor();
  assert.ok(await save.isDisabled());
  await input.press("Enter");
  assert.equal((await calls("set_client_id")).length, 0);
  await shot("setup-invalid");

  // A real one, pasted with quotes and spaces: tidied and saved.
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

  // The browser is out: the step works, the error-page tips show, Cancel
  // brings the step back without an error.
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

  // It goes through while Spotify is slow to start: the same page carries
  // on, setup ticked off, and a way on to the canvas appears.
  await page.evaluate(() => window.audit.set({ loginHangs: false }));
  await fixture({ delays: { ensure_spotify_ready: 2500 } });
  await page.getByRole("button", { name: "Connect Spotify" }).click();
  await page.locator(".cx-step--done", { hasText: "Signed in as Next Audit User" }).waitFor();
  assert.deepEqual(await labels(), SETUP_LABELS);
  assert.match(await step(0).getAttribute("class"), /cx-step--done/);
  await page.getByRole("button", { name: "Continue to Strata" }).waitFor();
  await shot("connecting");
  await page.locator(".canvas, .idle").first().waitFor({ timeout: 8000 });
  assert.equal(await page.evaluate(() => localStorage.getItem("strata.hadSession")), "1");

  // Revoked later in the same run: a returning user's sign-in, not setup.
  await page.evaluate(() => window.audit.player.getState().applySnapshot({ state: null, authorized: false, session: "revoked" }));
  await title.filter({ hasText: "Sign in again" }).waitFor();
  assert.deepEqual(await labels(), ["Spotify account", "Spotify desktop app", "Playback device"]);
  assert.match(await page.locator(".cx-eyebrow").textContent(), /^SIGN IN$/);
  await page.getByRole("button", { name: "Connect Spotify" }).click();
  await page.locator(".canvas, .idle").first().waitFor({ timeout: 8000 });

  // The next launch: a returning user sees only the live steps.
  await reboot(page, { playback: null, delays: { ensure_spotify_ready: 3000 } });
  await page.locator(".cx-card").waitFor();
  assert.deepEqual(await labels(), ["Spotify account", "Spotify desktop app", "Playback device"]);
  assert.equal(await page.locator(".cx-howto, .cx-input").count(), 0);
  await page.locator(".canvas, .idle").first().waitFor({ timeout: 8000 });
}
