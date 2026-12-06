import assert from "node:assert/strict";
import test from "node:test";
import {
  cleanClientId,
  errorProblem,
  isClientId,
  problemOf,
  retryOn,
  sessionNotice,
  signInNotice,
  stepsOf,
  usableDevice,
} from "../src/ui/connectMath.ts";
import type { Device, SpotifyReady } from "../src/lib/types.ts";

const device = (patch: Partial<Device> = {}): Device => ({
  id: "d1",
  name: "Desk",
  device_type: "Computer",
  is_active: false,
  volume_percent: 50,
  is_restricted: false,
  supports_volume: true,
  ...patch,
});

const notReady = (patch: Partial<SpotifyReady> = {}): SpotifyReady => ({
  ready: false,
  launched: false,
  device_name: null,
  device_id: null,
  message: "nope",
  needs_login: false,
  premium_required: false,
  ...patch,
});

test("a finished attempt names the right problem", () => {
  // Premium outranks everything: no retry or launch changes it.
  assert.equal(problemOf(notReady({ premium_required: true }), "spawned", "activating"), "premium");
  assert.equal(problemOf(notReady({ needs_login: true, launched: true }), "spawned", "waiting"), "signed-out");
  assert.equal(problemOf(notReady(), "protocol", "waiting"), "not-installed");
  assert.equal(problemOf(notReady(), "user_running", "waiting"), "timed-out");
  // The app registered, but making it the active device failed.
  assert.equal(problemOf(notReady({ launched: true }), "spawned", "activating"), "no-usable-device");
  assert.equal(problemOf(notReady(), null, "activating"), "no-usable-device");
  assert.equal(problemOf(notReady(), null, null), "no-usable-device");
});

test("only a network failure (or no network) reads as offline", () => {
  assert.equal(errorProblem("network error: connection refused", true), "offline");
  assert.equal(errorProblem("Spotify API 500: oops", false), "offline");
  assert.equal(errorProblem("CreateProcess failed", true), "error");
});

test("usable devices mirror the backend's pick_device", () => {
  assert.ok(usableDevice(device()));
  assert.ok(usableDevice(device({ id: null, is_active: true })));
  assert.ok(!usableDevice(device({ id: null })));
  assert.ok(!usableDevice(device({ is_restricted: true, is_active: true })));
});

test("a standing problem retries only on news", () => {
  // Timeouts saw nothing usable: anything usable now is new.
  assert.ok(retryOn("signed-out", [device()], 0, 0));
  assert.ok(retryOn("timed-out", [device()], 0, 0));
  assert.ok(retryOn("not-installed", [device()], 0, 0));
  assert.ok(!retryOn("signed-out", [], 0, 0));
  assert.ok(!retryOn("signed-out", [device({ is_restricted: true })], 0, 0));
  // A live device ends a failed activation at once.
  assert.ok(retryOn("no-usable-device", [device({ is_active: true })], 0, 1));
  // Offline: Spotify answering at all is the news.
  assert.ok(retryOn("offline", [], 0, 0));
});

test("a failed activation retries a listed device with backoff", () => {
  const usable = [device()];
  // 10 s after the first failure, 30 s after the second, then every 60 s.
  assert.ok(!retryOn("no-usable-device", usable, 9_999, 1));
  assert.ok(retryOn("no-usable-device", usable, 10_000, 1));
  assert.ok(!retryOn("no-usable-device", usable, 29_999, 2));
  assert.ok(retryOn("no-usable-device", usable, 30_000, 2));
  assert.ok(!retryOn("no-usable-device", usable, 59_999, 3));
  assert.ok(retryOn("no-usable-device", usable, 60_000, 3));
  assert.ok(!retryOn("no-usable-device", usable, 59_999, 9));
  assert.ok(retryOn("no-usable-device", usable, 60_000, 9));
  // Nothing transferable listed: nothing to retry on, however long.
  assert.ok(!retryOn("no-usable-device", [], 600_000, 1));
  assert.ok(!retryOn("no-usable-device", [device({ is_restricted: true })], 600_000, 1));
  assert.ok(!retryOn("no-usable-device", [device({ id: null })], 600_000, 1));
});

test("premium is never retried by itself", () => {
  assert.ok(!retryOn("premium", [device({ is_active: true })], 600_000, 1));
  assert.ok(!retryOn("premium", [device()], 600_000, 1));
});

const steps = (patch: Partial<Parameters<typeof stepsOf>[0]> = {}) =>
  stepsOf({
    phase: "connect",
    firstRun: false,
    signingIn: false,
    signInFailed: false,
    sessionChecked: true,
    attempting: false,
    progress: null,
    failure: null,
    ready: false,
    ...patch,
  });

test("the connection steps follow the attempt", () => {
  assert.deepEqual(steps({ sessionChecked: false }), { dev: null, account: "active", app: "pending", device: "pending" });
  assert.deepEqual(steps({ attempting: true, progress: { stage: "waiting", elapsed_ms: 3000 } }), {
    dev: null,
    account: "done",
    app: "active",
    device: "pending",
  });
  assert.deepEqual(steps({ attempting: true, progress: { stage: "activating", device: "Desk" } }), {
    dev: null,
    account: "done",
    app: "done",
    device: "active",
  });
  assert.deepEqual(steps({ failure: { problem: "signed-out", message: "" } }), {
    dev: null,
    account: "done",
    app: "problem",
    device: "pending",
  });
  assert.deepEqual(steps({ failure: { problem: "no-usable-device", message: "" } }), {
    dev: null,
    account: "done",
    app: "done",
    device: "problem",
  });
  assert.deepEqual(steps({ failure: { problem: "premium", message: "" } }), {
    dev: null,
    account: "done",
    app: "done",
    device: "problem",
  });
  assert.deepEqual(steps({ ready: true }), { dev: null, account: "done", app: "done", device: "done" });
});

test("onboarding steps: setup and sign-in come first, and only once", () => {
  // A fresh machine: the developer app, then everything else waits.
  assert.deepEqual(steps({ phase: "setup", firstRun: true }), {
    dev: "current",
    account: "pending",
    app: "pending",
    device: "pending",
  });
  // Changing the Client ID shows the step too, even for a returning user.
  assert.equal(steps({ phase: "setup", firstRun: false }).dev, "current");
  // Sign-in: waiting on the user, in the browser, or stuck.
  assert.deepEqual(steps({ phase: "login", firstRun: true }), {
    dev: "done",
    account: "current",
    app: "pending",
    device: "pending",
  });
  assert.equal(steps({ phase: "login", signingIn: true }).account, "active");
  assert.equal(steps({ phase: "login", signInFailed: true }).account, "problem");
  // A returning user never sees the developer-app step.
  assert.equal(steps({ phase: "login", firstRun: false }).dev, null);
  assert.equal(steps({ phase: "loading" }).dev, null);
  assert.equal(steps({ phase: "loading" }).account, "active");
  // The first run carries on into the connection with setup ticked off.
  assert.deepEqual(steps({ firstRun: true, ready: true }), { dev: "done", account: "done", app: "done", device: "done" });
});

test("a failed sign-in is read from the backend's LoginError", () => {
  assert.equal(signInNotice({ kind: "cancelled", message: "login cancelled" }), null);
  assert.deepEqual(signInNotice({ kind: "not_allowed", message: "Spotify API 403: …" }), {
    problem: "not_allowed",
    message: "Spotify API 403: …",
  });
  assert.equal(signInNotice({ kind: "port_busy", message: "x" })?.problem, "port_busy");
  assert.equal(signInNotice({ kind: "no_client_id", message: "x" })?.problem, "no_client_id");
  // Unknown kinds and stray shapes still explain something.
  assert.equal(signInNotice({ kind: "brand_new", message: "x" })?.problem, "other");
  assert.equal(signInNotice("login cancelled"), null);
  assert.equal(signInNotice("network error: dns")?.problem, "network");
  assert.deepEqual(signInNotice(new Error("boom")), { problem: "other", message: "boom" });
});

test("a signed-out session check explains itself only when it means something", () => {
  assert.equal(sessionNotice("auth")?.problem, "expired");
  assert.equal(sessionNotice("forbidden")?.problem, "not_allowed");
  assert.equal(sessionNotice(null), null);
  assert.equal(sessionNotice(undefined), null);
});

test("a pasted Client ID is tidied and checked", () => {
  const id = "0123456789abcdef0123456789abcdef";
  assert.equal(cleanClientId(`  ${id}\n`), id);
  assert.equal(cleanClientId(`"${id}"`), id);
  assert.equal(cleanClientId(`“${id.toUpperCase()}”`), id);
  assert.ok(isClientId(cleanClientId(id)));
  assert.ok(!isClientId(id.slice(1)));
  assert.ok(!isClientId(`${id}0`));
  assert.ok(!isClientId(id.replace("a", "g")));
  assert.ok(!isClientId(""));
});

