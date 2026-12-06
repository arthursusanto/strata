import { api } from "../lib/api";
import { refreshNextTrack, usePlayerStore } from "../lib/player";
import { connect } from "./connect";
import { cancelLikedStart } from "./likedPlayback";
import { onDevice } from "./startDevice";
import { useUi } from "./store";

async function run(fn: () => Promise<unknown>): Promise<boolean> {
  try {
    await fn();
    usePlayerStore.setState({ overrides: null });
    return true;
  } catch (e) {
    console.error("[strata]", e);
    return false;
  }
}

/** Shuffle first keeps Spotify's own random first track when a device is
 *  active; with a dead session it 404s (the device only comes alive with the
 *  play), so it is retried after. run() clears overrides, so the shuffle
 *  override is re-applied. */
async function runShuffled(start: () => Promise<void>) {
  const ok = await run(async () => {
    let shuffled = false;
    try {
      await api.setShuffle(true);
      shuffled = true;
    } catch {
    }
    await start();
    if (!shuffled) await api.setShuffle(true);
  });
  if (ok) usePlayerStore.getState().preview({ shuffle_state: true });
}

// Every start must cancel a Liked Songs start still waiting for its list,
// which would otherwise land over the new content.
export const startContent = {
  context: (uri: string, offset?: number) => {
    cancelLikedStart();
    return run(() => onDevice((d) => api.playContext(uri, offset, d)));
  },
  contextTrack: (contextUri: string, trackUri: string) => {
    cancelLikedStart();
    return run(() => onDevice((d) => api.playContextTrack(contextUri, trackUri, d)));
  },
  track: (uri: string) => {
    cancelLikedStart();
    return run(() => onDevice((d) => api.playTrack(uri, d)));
  },
  shuffledContext: (uri: string) => {
    cancelLikedStart();
    return runShuffled(() => onDevice((d) => api.playContext(uri, undefined, d)));
  },
  // The DJ narrates for a while before the first song.
  dj: async () => {
    cancelLikedStart();
    const ui = useUi.getState();
    ui.setDjPending({
      fromUri: usePlayerStore.getState().server?.item?.uri ?? null,
      at: Date.now(),
    });
    try {
      await api.playDj();
      usePlayerStore.setState({ overrides: null });
    } catch (e) {
      console.error("[strata]", e);
      useUi.getState().setDjPending(null);
    }
  },
};

export async function queueTrack(uri: string) {
  try {
    await api.addToQueue(uri);
    refreshNextTrack();
  } catch (e) {
    console.error("[strata]", e);
  }
}

export function ensureSpotify(): Promise<void> {
  return connect();
}
