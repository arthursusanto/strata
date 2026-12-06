// A returning user's sign-in: they land on the sign-in step and never see
// setup they finished.
import { cardSettled, reboot, watchBoots } from "../connect.mjs";

const NEW_ID = "fedcba9876543210fedcba9876543210";
const ERRORS = [
  { kind: "denied", message: "authorization was denied or failed: access_denied" },
  { kind: "not_allowed", message: "Spotify API 403: Check settings on developer.spotify.com/dashboard, the user may not be registered." },
  { kind: "timeout", message: "timed out waiting for Spotify authorization" },
  { kind: "invalid_client", message: "token request rejected (400): invalid_client" },
];

export default async function ({ page, assert, calls, clearCalls, fixture, snapshot, shot }) {
  await snapshot({}); // a remembered track from the last session
  await watchBoots(page);
  const connect = page.getByRole("button", { name: "Connect Spotify" });
  const changeId = page.getByRole("button", { name: "Use a different Client ID" });
  const back = page.getByRole("button", { name: "Back to sign-in" });
  const input = page.getByRole("textbox", { name: "Client ID" });
  const save = page.getByRole("button", { name: "Continue", exact: true });
  const primary = page.locator(".cx-primary");
  const warn = page.locator(".cx-help--warn");
  const account = page.locator(".cx-step", { hasText: "Spotify account" });
  const waitForCall = (cmd) => page.waitForFunction((cmd) => window.audit.calls.some((c) => c.cmd === cmd), cmd);
  const onSignIn = async (what, shown = connect) => {
    await shown.waitFor();
    assert.equal(await page.locator(".cx-step").count(), 3, `${what}: setup steps for a returning user`);
    assert.equal(await page.locator(".cx-howto, .cx-input").count(), 0, `${what}: setup for a returning user`);
  };

  await reboot(page, { playback: null }, { firstLogin: true, loggedOut: true });
  await onSignIn("signed out");
  await cardSettled(page);
  assert.equal(await page.locator(".cx-resume").count(), 0, "the previous account's track on the sign-in step");
  assert.equal(await warn.count(), 0);

  for (const e of ERRORS) {
    await page.evaluate((e) => window.audit.set({ loginError: e }), e);
    await primary.click();
    await warn.waitFor();
    assert.match(await account.getAttribute("class"), /cx-step--problem/, e.kind);
    assert.equal(await page.locator(".cx-tips").count(), e.kind === "timeout" ? 1 : 0, `${e.kind}: the error-page tips`);
    await shot(e.kind);
    if (e.kind === "not_allowed") {
      await clearCalls();
      await warn.getByRole("button", { name: "Open the dashboard" }).click();
      await waitForCall("open_link");
      assert.deepEqual((await calls("open_link")).map((x) => x.args), [{ link: "dashboard" }]);
    }
    assert.equal(await primary.textContent().then((t) => t.trim()), e.kind === "invalid_client" ? "Use a different Client ID" : "Try again", e.kind);
  }

  await page.evaluate(() => window.audit.set({ loginError: null }));
  await clearCalls();
  await primary.click();
  await input.waitFor();
  assert.equal(await page.locator(".cx-step").count(), 4, "setup shows its own step");
  await cardSettled(page);
  await shot("change-client-id");
  await back.click();
  await onSignIn("back from setup");
  assert.equal(await warn.count(), 0);
  assert.equal((await calls("set_client_id")).length, 0);

  await changeId.click();
  await fixture({ fail: { set_client_id: true } });
  await input.fill(NEW_ID);
  await save.click();
  await page.locator(".cx-error").waitFor();
  await back.click();
  await connect.waitFor();
  assert.equal(await warn.count(), 0, "a setup error shown as a sign-in failure");
  await fixture({ fail: { set_client_id: false } });

  await changeId.click();
  await clearCalls();
  await input.fill(NEW_ID);
  await save.click();
  await onSignIn("new Client ID");
  assert.deepEqual((await calls("set_client_id")).map((c) => c.args.clientId), [NEW_ID]);
  await connect.click();
  await page.locator(".canvas, .idle").first().waitFor({ timeout: 8000 });

  await reboot(page, { playback: null, sessionReason: "auth" }, { loggedOut: true });
  await onSignIn("revoked");
  await page.locator(".cx-step--current").waitFor();
  await cardSettled(page);
  await shot("revoked");

  await page.evaluate(() => localStorage.setItem("strata.hadSession", "1"));
  await reboot(page, { playback: null, sessionReason: "forbidden" }, { loggedOut: true });
  await onSignIn("forbidden", warn);
  await cardSettled(page);
  await shot("forbidden");

  await reboot(page, { playback: null }, { firstLogin: true, loggedOut: true });
  await connect.waitFor();
  await page.evaluate(() => window.audit.set({ clientId: null }));
  await primary.click();
  await input.waitFor();
  assert.equal(await back.count(), 0, "back to a sign-in with no Client ID");
}
