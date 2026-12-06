// Pure half of startDevice.ts (unit-tested without Tauri).

import type { Device } from "../lib/types";

/** A browser's web player ("Web Player (Microsoft Edge)"), never chosen
 *  automatically: Strata drives the desktop app, and the web player most
 *  likely to be listed is Strata's own page view, which registers itself
 *  while its page is awake but never plays (models.rs `is_web_player`). An
 *  active one is still kept: playing in a browser is the user's choice. */
export const isWebPlayer = (d: Device): boolean => d.name.startsWith("Web Player");

const isComputer = (d: Device) => d.device_type.toLowerCase() === "computer";

/** The device a start should name: the active one, else this computer's
 *  client, else any computer (another PC on the account), else any
 *  controllable device, a web player never. Restricted devices refuse Web
 *  API commands, so they never count. */
export function pickStartDevice(devices: Device[]): string | undefined {
  const usable = devices.filter((d) => d.id != null && !d.is_restricted);
  const pickable = usable.filter((d) => !isWebPlayer(d));
  const d =
    usable.find((x) => x.is_active) ??
    pickable.find((x) => x.is_this_computer) ??
    pickable.find(isComputer) ??
    pickable[0];
  return d?.id ?? undefined;
}

/** The device a revive wakes: the one the session was last played on, else
 *  the active one, else this computer's client, else any computer, else any
 *  device, a web player never. */
export function pickReviveDevice(devices: Device[], rememberedId: string | null | undefined): Device | undefined {
  const pickable = devices.filter((d) => !isWebPlayer(d));
  return (
    devices.find((d) => d.id != null && d.id === rememberedId) ??
    devices.find((d) => d.is_active) ??
    pickable.find((d) => d.is_this_computer) ??
    pickable.find(isComputer) ??
    pickable[0]
  );
}
