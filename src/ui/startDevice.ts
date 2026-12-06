// Once Spotify retires an idle session, a start without a device id answers
// 404 NO_ACTIVE_DEVICE; a start that names the device plays and repairs the
// session.

import { api } from "../lib/api";
import { usePlayerStore } from "../lib/player";
import { pickStartDevice } from "./startDeviceMath";

async function startDevice(): Promise<string | undefined> {
  return pickStartDevice(await api.getDevices().catch(() => []));
}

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
