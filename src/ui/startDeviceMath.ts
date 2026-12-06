import type { Device } from "../lib/types";

/** Spotify names a browser's web player "Web Player (Microsoft Edge)". The
 *  one most likely to be listed is Strata's own page view, which registers
 *  itself while its page is awake but never plays. */
export const isWebPlayer = (d: Device): boolean => d.name.startsWith("Web Player");

const isComputer = (d: Device) => d.device_type.toLowerCase() === "computer";

/** Restricted devices refuse Web API commands. */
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
