// Which device a start goes to. Once Spotify retires an idle session there is
// no active device, and a start without a device id answers 404
// NO_ACTIVE_DEVICE (a transfer may not revive it either — measured
// 2026-10-25). A start that names the device plays and repairs the session,
// so with no live device known, starts name one.

import { api } from "../lib/api";
import { usePlayerStore } from "../lib/player";
import { pickStartDevice } from "./startDeviceMath";

async function startDevice(): Promise<string | undefined> {
  return pickStartDevice(await api.getDevices().catch(() => []));
}

/** Run `start` on the active device when a live one is known, else on a named
 *  one — and once more on a named one if Spotify says there is no active
 *  device (the last snapshot can predate it retiring the session). */
export async function onDevice<T>(start: (deviceId?: string) => Promise<T>): Promise<T> {
  const live = !!usePlayerStore.getState().server?.device?.id;
  const target = live ? undefined : await startDevice();
  try {
    return await start(target);
  } catch (e) {
    if (target !== undefined || !/Spotify API 404/.test(String(e))) throw e;
    const retry = await startDevice();
    if (retry === undefined) throw e;
    return start(retry);
  }
}
