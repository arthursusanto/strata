import assert from "node:assert/strict";
import test from "node:test";
import { pickReviveDevice, pickStartDevice } from "../src/ui/startDeviceMath.ts";
import type { Device } from "../src/lib/types.ts";

const device = (
  id: string | null,
  type: string,
  active = false,
  restricted = false,
  here = false,
): Device => ({
  id,
  name: id ?? "anon",
  device_type: type,
  is_active: active,
  volume_percent: 50,
  is_restricted: restricted,
  supports_volume: true,
  is_this_computer: here,
});

test("a start names the active device first", () => {
  assert.equal(pickStartDevice([device("pc", "Computer"), device("phone", "Smartphone", true)]), "phone");
});

test("with nothing active, any computer, then anything controllable", () => {
  assert.equal(pickStartDevice([device("phone", "Smartphone"), device("pc", "computer")]), "pc");
  assert.equal(pickStartDevice([device("phone", "Smartphone")]), "phone");
});

test("this machine's client comes before another computer on the account", () => {
  const here = device("desk", "Computer", false, false, true);
  assert.equal(pickStartDevice([device("laptop", "Computer"), device("phone", "Smartphone"), here]), "desk");
  // ...but never over the active device, nor when it can't be controlled.
  assert.equal(pickStartDevice([device("laptop", "Computer", true), here]), "laptop");
  assert.equal(pickStartDevice([device("laptop", "Computer"), { ...here, is_restricted: true }]), "laptop");
  assert.equal(pickStartDevice([device("laptop", "Computer"), { ...here, id: null }]), "laptop");
});

test("restricted and id-less devices never count", () => {
  assert.equal(pickStartDevice([device("tv", "TV", true, true), device(null, "Computer")]), undefined);
  assert.equal(pickStartDevice([]), undefined);
});

// Strata's own page view registers itself as a web player while its page is
// awake (measured 2026-11-01): never a target unless already playing.
const web = (active = false): Device => ({ ...device("web", "Computer", active), name: "Web Player (Microsoft Edge)" });

test("a web player is never picked to start on, unless it is already playing", () => {
  assert.equal(pickStartDevice([web(), device("phone", "Smartphone")]), "phone");
  assert.equal(pickStartDevice([web()]), undefined);
  assert.equal(pickStartDevice([web(true), device("pc", "Computer", false, false, true)]), "web");
});

test("a revive wakes the remembered device, else this computer, never a web player", () => {
  const here = device("desk", "Computer", false, false, true);
  assert.equal(pickReviveDevice([web(), here], null)?.id, "desk");
  assert.equal(pickReviveDevice([web(), device("laptop", "Computer"), device("phone", "Smartphone")], null)?.id, "laptop");
  assert.equal(pickReviveDevice([web()], null), undefined);
  assert.equal(pickReviveDevice([here, device("phone", "Smartphone")], "phone")?.id, "phone");
  assert.equal(pickReviveDevice([device("phone", "Smartphone", true), here], null)?.id, "phone");
});
