// Starting new content: api.play* then clear optimistic overrides so server
// truth resumes (per the SDK contract). Failures surface as the error toast.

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
    // Quiet by design (owner): the persistent connect pill covers the
    // actionable case (no device); everything else is console-only.
    console.error("[strata]", e);
    return false;
  }
}

/** Enable shuffle around a play call. Shuffle-first keeps Spotify's own
 *  "random first track" behavior when a device is active; if it 404s (dead
 *  session — the device only comes alive WITH the play), retry it after.
 *  On success the shuffle override is re-applied (run() clears overrides) so
 *  the transport icon lights immediately instead of after the next poll. */
async function runShuffled(start: () => Promise<void>) {
  const ok = await run(async () => {
    let shuffled = false;
    try {
      await api.setShuffle(true);
      shuffled = true;
    } catch {
      /* no active device yet */
    }
    await start();
    if (!shuffled) await api.setShuffle(true);
  });
  if (ok) usePlayerStore.getState().preview({ shuffle_state: true });
}

// Every start here supersedes a Liked Songs start still waiting for its list
// (likedPlayback.ts), which would otherwise land over the new content, and
// names a device when no session is live (startDevice.ts).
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
  // DJ narrates for a while before the first song — flip the canvas to the
  // DJ interstitial IMMEDIATELY so the click visibly landed; Canvas clears
  // the flag when a fresh track arrives (or on timeout/error).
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
    // The queue head may have changed — keep the optimistic-next hint honest.
    refreshNextTrack();
  } catch (e) {
    console.error("[strata]", e);
  }
}

/** Make sure Spotify runs with a usable active device. The connection store
 *  (connect.ts) runs it — one attempt at a time — and owns what the boot
 *  screen and the status pill say about it. */
export function ensureSpotify(): Promise<void> {
  return connect();
}
