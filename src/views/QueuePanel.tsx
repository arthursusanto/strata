// Queue panel — glass card rising above the transport's right cluster.
// Now playing + up next via getQueue. Read-only by design: the Web API can
// add to the queue but can't jump to or reorder entries, so rows just inform.

import { useEffect, useRef, useState } from "react";
import { formatMs, artistNames } from "../lib/format";
import { fetchQueue, usePlayer, usePlayerStore } from "../lib/player";
import type { Queue } from "../lib/types";
import { Cover } from "../components/Cover";
import { useDialogFocus } from "../ui/focusTrap";
import "./queue.css";

export function QueuePanel() {
  const p = usePlayer();
  const [queue, setQueue] = useState<Queue | null>(null);
  const [failed, setFailed] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useDialogFocus(ref);

  // Refresh on open, on track change, and every 10s while visible — the
  // queue shifts underneath us as Spotify plays through it. (10s, not 5s:
  // part of the rate-budget diet; track changes refresh immediately anyway.)
  // A skip changes the track on screen before Spotify's queue has moved, so
  // the track Spotify reports refreshes it too.
  // fetchQueue also feeds the player's next-track hint: one queue truth.
  const trackUri = p.track?.uri ?? null;
  const reportedUri = usePlayerStore((s) => s.server?.item?.uri ?? null);
  useEffect(() => {
    let stop = false;
    const load = () =>
      fetchQueue().then(
        (q) => {
          if (!stop) {
            setQueue(q);
            setFailed(false);
          }
        },
        () => {
          if (!stop) setFailed(true);
        },
      );
    load();
    const t = setInterval(load, 10_000);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [trackUri, reportedUri]);

  const now = p.track ?? queue?.currently_playing ?? null;
  // Until the refresh lands, the fetched queue still lists the track a skip
  // just started as its first entry.
  const behind = !!now && !!queue && queue.currently_playing?.uri !== now.uri;
  const upNext = queue?.queue.slice(behind && queue.queue[0]?.uri === now.uri ? 1 : 0) ?? [];

  return (
    <div
      className="q-pop"
      role="dialog"
      aria-label="Queue"
      tabIndex={-1}
      ref={ref}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="q-pop__head">QUEUE</div>

      {queue === null && !failed && (
        <div className="q-pop__note">Loading the queue…</div>
      )}
      {failed && queue === null && (
        <div className="q-pop__note">Couldn't reach Spotify — the queue will appear once it's back.</div>
      )}
      {failed && queue !== null && (
        <div className="q-pop__note">Connection hiccup — showing the last known queue.</div>
      )}

      {now && (
        <div className="q-row q-row--now">
          <Cover images={now.album?.images} name={now.album?.name ?? now.name} size={32} radius={5} />
          <div className="q-row__main">
            <div className="q-row__title q-row__title--now">{now.name}</div>
            <div className="q-row__artist">{artistNames(now.artists)}</div>
          </div>
          <span className="q-row__now-dot" title="Now playing" />
        </div>
      )}

      {queue !== null && (
        <>
          <div className="q-pop__sub">UP NEXT</div>
          <div className="q-pop__list slim-scroll">
            {upNext.length === 0 && (
              <div className="q-pop__note">Nothing queued — Spotify will keep the music going.</div>
            )}
            {upNext.map((t, i) => (
              <div key={`${t.uri}-${i}`} className="q-row">
                <span className="q-row__idx">{i + 1}</span>
                <Cover images={t.album?.images} name={t.album?.name ?? t.name} size={28} radius={5} />
                <div className="q-row__main">
                  <div className="q-row__title">{t.name}</div>
                  <div className="q-row__artist">{artistNames(t.artists)}</div>
                </div>
                <span className="q-row__dur">{formatMs(t.duration_ms)}</span>
              </div>
            ))}
          </div>
        </>
      )}

      <div className="q-pop__foot">
        Queue tracks from search or the drawer — Spotify decides what follows.
      </div>
    </div>
  );
}
