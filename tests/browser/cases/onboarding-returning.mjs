// Returning users land on the right step and never see setup they finished:
// a slow boot shows only the live steps; a session revoked while Strata was
// closed, or refused by the developer app, lands on the sign-in step saying
// why; a changed Client ID ends the old session and goes through sign-in
// again, with nothing assumed on the next boot.
import { cardSettled, reboot, watchBoots } from "../connect.mjs";

const LIVE_LABELS = ["Spotify account", "Spotify desktop app", "Playback device"];

export default async function ({ page, assert, calls, clearCalls, fixture, shot }) {
  await watchBoots(page);
  const title = page.locator(".cx-title");
  const labels = () => page.locator(".cx-step__label").allTextContents();

  // A slow boot: the live steps only, signed in.
  await reboot(page, { playback: null, delays: { ensure_spotify_ready: 3000 } });
  await page.locator(".cx-step--done", { hasText: "Signed in as Audit User" }).waitFor();
  assert.deepEqual(await labels(), LIVE_LABELS);
  assert.equal(await page.locator(".cx-howto, .cx-input, .cx-tips").count(), 0);
  await page.locator(".canvas, .idle").first().waitFor({ timeout: 8000 });

  // Revoked while Strata was closed (optimistic boot, then the check says so).
  await reboot(page, { playback: null, sessionReason: "auth" }, { loggedOut: true });
  await title.filter({ hasText: "Sign in again" }).waitFor();
  await cardSettled(page);
  assert.deepEqual(await labels(), LIVE_LABELS);
  assert.match(await page.locator(".cx-step--current").textContent(), /Sign-in expired/);
  assert.match(await page.locator(".cx-lead").textContent(), /expired or was turned off/);
  assert.equal(await page.evaluate(() => localStorage.getItem("strata.hadSession")), null);
  await shot("revoked");

  // Refused by the developer app (403 on the profile): explained, not "expired".
  await page.evaluate(() => localStorage.setItem("strata.hadSession", "1"));
  await reboot(page, { playback: null, sessionReason: "forbidden" }, { loggedOut: true });
  await title.filter({ hasText: "This account isn't allowed in" }).waitFor();
  assert.match(await page.locator(".cx-help--warn").textContent(), /User Management/);
  assert.deepEqual(await labels(), LIVE_LABELS);
  await cardSettled(page);
  await shot("forbidden");

  // Changing the Client ID: setup (for this user too), Back keeps the old
  // one, a new one ends the session and goes through sign-in.
  await reboot(page, { playback: null }, { firstLogin: true, loggedOut: true });
  await title.filter({ hasText: "Connect your Spotify account" }).waitFor();
  await page.getByRole("button", { name: "Use a different Client ID" }).click();
  await title.filter({ hasText: "Use a different Client ID" }).waitFor();
  assert.deepEqual(await labels(), ["Spotify developer app", ...LIVE_LABELS]);
  assert.match(await page.locator(".cx-eyebrow").textContent(), /SPOTIFY DEVELOPER APP/);
  await cardSettled(page);
  await shot("change-client-id");
  await page.getByRole("button", { name: "Back to sign-in" }).click();
  await title.filter({ hasText: "Connect your Spotify account" }).waitFor();
  assert.deepEqual(await labels(), LIVE_LABELS);
  assert.equal((await calls("set_client_id")).length, 0);

  // A save that fails (the keychain refused) says so in setup, and isn't
  // carried back to the sign-in step as a sign-in failure.
  await page.getByRole("button", { name: "Use a different Client ID" }).click();
  await fixture({ fail: { set_client_id: true } });
  await page.getByRole("textbox", { name: "Client ID" }).fill("fedcba9876543210fedcba9876543210");
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await page.locator(".cx-error", { hasText: "Synthetic failure: set_client_id" }).waitFor();
  await page.getByRole("button", { name: "Back to sign-in" }).click();
  await title.filter({ hasText: "Connect your Spotify account" }).waitFor();
  assert.equal(await page.locator(".cx-help--warn").count(), 0, "a setup error shown as a sign-in failure");
  await fixture({ fail: { set_client_id: false } });

  await page.getByRole("button", { name: "Use a different Client ID" }).click();
  await clearCalls();
  await page.getByRole("textbox", { name: "Client ID" }).fill("fedcba9876543210fedcba9876543210");
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await title.filter({ hasText: "Connect your Spotify account" }).waitFor();
  assert.deepEqual((await calls("set_client_id")).map((c) => c.args.clientId), ["fedcba9876543210fedcba9876543210"]);
  assert.equal(await page.evaluate(() => localStorage.getItem("strata.hadSession")), null, "a new Client ID kept the optimistic boot");
  await page.getByRole("button", { name: "Connect Spotify" }).click();
  await page.locator(".canvas, .idle").first().waitFor({ timeout: 8000 });
}
