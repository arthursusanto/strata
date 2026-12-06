// Every way the browser sign-in fails lands on the sign-in step with a plain
// title, a one-line step state, an explanation and the action that fixes it:
// Cancel pressed on Spotify's page, an account the developer app doesn't
// allow, a Client ID Spotify rejects, port 8888 taken, no answer from the
// browser, no network, no browser, anything else. A Client ID the backend
// lost goes back to setup.
import { cardSettled, reboot, watchBoots } from "../connect.mjs";

const CASES = [
  { kind: "denied", message: "authorization was denied or failed: access_denied", title: "Spotify access was declined", short: "Declined in the browser", help: /press Agree/ },
  {
    kind: "not_allowed",
    message: "Spotify API 403: Check settings on developer.spotify.com/dashboard, the user may not be registered.",
    title: "This account isn't allowed in",
    short: "Not allowed by this developer app",
    help: /development mode.*User Management/s,
  },
  { kind: "invalid_client", message: "token request rejected (400): invalid_client", title: "Spotify doesn't know this Client ID", short: "Client ID not recognised", help: /Copy it again/ },
  { kind: "port_busy", message: "Port 8888 is already in use — close the app using it", title: "Port 8888 is busy", short: "Port 8888 is in use", help: /another program is using it/ },
  { kind: "timeout", message: "timed out waiting for Spotify authorization", title: "The browser didn't come back", short: "No answer from the browser", help: /five minutes/ },
  { kind: "network", message: "network error: error sending request", title: "Can't reach Spotify", short: "No connection to Spotify", help: /internet connection/ },
  { kind: "browser", message: "could not open the browser: no default", title: "Couldn't open your browser", short: "The browser didn't open", help: /default browser/ },
  { kind: "other", message: "secure storage error: Access is denied.", title: "Sign-in didn't finish", short: "Didn't finish", help: /secure storage error: Access is denied\./ },
];

export default async function ({ page, assert, calls, clearCalls, snapshot, shot }) {
  await snapshot({}); // a remembered track from the last session
  await watchBoots(page);
  const title = page.locator(".cx-title");
  const account = page.locator(".cx-step", { hasText: "Spotify account" });
  const waitForCall = (cmd) => page.waitForFunction((cmd) => window.audit.calls.some((c) => c.cmd === cmd), cmd);

  // A returning user, signed out (the session ended while Strata was closed).
  await reboot(page, { playback: null }, { firstLogin: true, loggedOut: true });
  await title.filter({ hasText: "Connect your Spotify account" }).waitFor();
  await cardSettled(page);
  // Nothing of the old account's on the sign-in step.
  assert.equal(await page.locator(".cx-resume").count(), 0, "the previous account's track on the sign-in step");
  assert.equal(await page.evaluate(() => localStorage.getItem("strata.lastPlayed")), null);
  assert.equal(await page.locator(".cx-step", { hasText: "developer app" }).count(), 0, "a returning user saw setup");
  assert.equal(await page.locator(".cx-note", { hasText: "album or search page" }).count(), 0, "first-run note for a returning user");

  for (const c of CASES) {
    await page.evaluate((e) => window.audit.set({ loginError: e }), { kind: c.kind, message: c.message });
    await page.locator(".cx-primary").click();
    await title.filter({ hasText: c.title }).waitFor();
    assert.match(await page.locator(".cx-eyebrow").textContent(), /SIGN-IN DIDN'T FINISH/);
    assert.match(await account.getAttribute("class"), /cx-step--problem/, c.kind);
    assert.match(await account.textContent(), new RegExp(c.short), c.kind);
    assert.match(await page.locator(".cx-help--warn").textContent(), c.help, c.kind);
    assert.equal(await page.locator(".cx-tips").count(), c.kind === "timeout" ? 1 : 0, `${c.kind} tips`);
    await shot(c.kind);
    // The primary action: fix the Client ID for one Spotify rejects, else try again.
    const primary = (await page.locator(".cx-primary").textContent()).trim();
    assert.equal(primary, c.kind === "invalid_client" ? "Use a different Client ID" : "Try again", c.kind);
    if (c.kind === "not_allowed") {
      await clearCalls();
      await page.locator(".cx-help--warn").getByRole("button", { name: "Open the dashboard" }).click();
      await waitForCall("open_link");
      assert.deepEqual((await calls("open_link")).map((x) => x.args), [{ link: "dashboard" }]);
    }
    if (c.kind === "invalid_client") {
      // Setup to fix it, with a way back that keeps the saved one.
      await page.locator(".cx-primary").click();
      await title.filter({ hasText: "Use a different Client ID" }).waitFor();
      assert.match(await page.locator(".cx-step").first().getAttribute("class"), /cx-step--current/);
      await page.getByRole("button", { name: "Back to sign-in" }).click();
      await title.filter({ hasText: "Connect your Spotify account" }).waitFor();
      assert.equal(await page.locator(".cx-help--warn").count(), 0);
    }
  }

  // Success after all that: on into the connection, no error left behind.
  await page.evaluate(() => window.audit.set({ loginError: null }));
  await page.locator(".cx-primary").click();
  await page.locator(".canvas, .idle").first().waitFor({ timeout: 8000 });

  // The backend has no Client ID any more: straight to setup, with no way
  // "back" to a sign-in that can't work.
  await reboot(page, { playback: null }, { firstLogin: true, loggedOut: true });
  await title.filter({ hasText: "Connect your Spotify account" }).waitFor();
  await page.evaluate(() => window.audit.set({ clientId: null }));
  await page.locator(".cx-primary").click();
  await title.filter({ hasText: "Use a different Client ID" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Back to sign-in" }).count(), 0, "back to a sign-in with no Client ID");
}
