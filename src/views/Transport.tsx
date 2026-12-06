// Transport bar — bottom of the canvas. All transport goes through store
// actions (optimistic); the scrub bar is the only per-frame consumer.
// Controls Spotify refuses right now (restricted device, per-action
// disallows) are disabled with the reason as their title.

import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { usePlayer, usePlayerStore, useProgress } from "../lib/player";
import { controlBlocked, type Control } from "../lib/playerMath";
import { formatMs } from "../lib/format";
import { scheduleSeek } from "../ui/seek";
import { rememberedVolume } from "../ui/volumeMemory";
import {
  NextIcon,
  PauseIcon,
  PlayIcon,
  PrevIcon,
  RepeatIcon,
  ShuffleIcon,
  VolumeIcon,
} from "../components/icons";
import "./transport.css";

export type CachedTransport = {
  positionMs: number;
  durationMs: number;
  onPlay: () => void;
};

/** Keyboard step for the sliders: 5 seconds of playback, 5% of volume. */
const SEEK_STEP_MS = 5000;
const VOLUME_STEP = 5;

export function Transport({ disabled, cached }: { disabled: boolean; cached?: CachedTransport }) {
  const p = usePlayer();
  // Actions only — they're stable for the store's lifetime. Subscribing to
  // the whole store here re-rendered the entire control row on every ~1s
  // snapshot; `usePlayer()` already covers everything displayed.
  const store = usePlayerStore.getState();
  // Cached mode: no live playback — show the remembered position, and the
  // play button revives the session instead of toggling.
  const isCached = !!cached && !p.hasPlayback;
  // Dead session: secondary transport (shuffle/skip/volume) has no device to
  // act on and used to 404 silently. Only the play button revives.
  const inert = isCached;
  // No live device to report a volume: show the one Spotify last reported.
  const volume = isCached ? (rememberedVolume() ?? 0) : p.volume;
  const blocked = (c: Control) => controlBlocked(p, c);
  const playBlock = blocked(p.isPlaying ? "pause" : "play");
  const prevBlock = blocked("previous");
  const nextBlock = blocked("next");
  const shuffleBlock = blocked("shuffle");
  const repeatBlock = blocked("repeat");
  const seekBlock = blocked("seek");
  const volBlock = blocked("volume");

  const repeatActive = p.repeat !== "off";

  return (
    <div className={`transport ${disabled ? "transport--disabled" : ""}`}>
      {isCached ? (
        <StaticScrubRow positionMs={cached!.positionMs} durationMs={cached!.durationMs} />
      ) : (
        <ScrubRow
          durationMs={p.durationMs}
          onSeek={(ms) => store.seek(ms)}
          blocked={seekBlock}
        />
      )}
      <div className="transport__controls">
        <div className="transport__cluster transport__cluster--left">
          <button
            className="transport__mini"
            title={shuffleBlock ?? "Shuffle"}
            aria-label="Shuffle"
            aria-pressed={p.shuffle}
            disabled={inert || !!shuffleBlock}
            onClick={() => store.toggleShuffle()}
          >
            <ShuffleIcon color={p.shuffle ? "var(--acc-fill)" : "rgba(255,255,255,.45)"} />
          </button>
          <button
            className="transport__mini"
            title={repeatBlock ?? `Repeat: ${p.repeat}`}
            aria-label={`Repeat: ${p.repeat}`}
            disabled={inert || !!repeatBlock}
            onClick={() => store.cycleRepeat()}
          >
            <RepeatIcon color={repeatActive ? "var(--acc-fill)" : "rgba(255,255,255,.45)"} />
            {p.repeat === "track" && <span className="transport__repeat-one">1</span>}
          </button>
        </div>

        <div className="transport__cluster transport__cluster--center">
          <button
            className="transport__skip"
            title={prevBlock ?? "Previous"}
            aria-label="Previous"
            disabled={inert || !!prevBlock}
            onClick={() => store.previous()}
          >
            <PrevIcon />
          </button>
          <button
            className="transport__play"
            title={isCached ? "Play" : (playBlock ?? (p.isPlaying ? "Pause" : "Play"))}
            aria-label={p.isPlaying ? "Pause" : "Play"}
            disabled={!isCached && !!playBlock}
            onClick={() => (isCached ? cached!.onPlay() : store.togglePlay())}
          >
            {p.isPlaying ? <PauseIcon /> : <PlayIcon />}
          </button>
          <button
            className="transport__skip"
            title={nextBlock ?? "Next"}
            aria-label="Next"
            disabled={inert || !!nextBlock}
            onClick={() => store.next()}
          >
            <NextIcon />
          </button>
        </div>

        <div className="transport__cluster transport__cluster--right">
          {/* Queue/lyrics toggles live in the top bar now; the bottom right
              is just the (wider) volume control. Some Connect targets report
              a volume they refuse to change — `supports_volume` decides. */}
          <div
            className={`transport__vol ${inert || volBlock ? "transport__vol--off" : ""}`}
            title={volBlock ?? undefined}
          >
            <VolumeIcon />
            <VolumeSlider
              volume={volume}
              onChange={(v) => store.setVolume(v)}
              disabled={inert || !!volBlock}
            />
          </div>
        </div>
      </div>
    </div>
  );
}

/* ---- Static scrub (cached/paused-out mode) ---------------------------- */

function StaticScrubRow({ positionMs, durationMs }: { positionMs: number; durationMs: number }) {
  const frac = durationMs > 0 ? Math.min(positionMs / durationMs, 1) : 0;
  return (
    <div className="scrub">
      <span className="scrub__time">{formatMs(positionMs)}</span>
      <div className="scrub__hit" style={{ cursor: "default" }}>
        <div className="scrub__track">
          <div className="scrub__fill" style={{ width: `${frac * 100}%`, opacity: 0.6 }} />
          <div className="scrub__thumb" style={{ left: `${frac * 100}%`, opacity: 0.7 }} />
        </div>
      </div>
      <span className="scrub__time">−{formatMs(Math.max(durationMs - positionMs, 0))}</span>
    </div>
  );
}

/* ---- Scrub row (per-frame; isolated) --------------------------------- */

function ScrubRow({
  durationMs,
  onSeek,
  blocked,
}: {
  durationMs: number;
  onSeek: (ms: number) => void;
  /** Why seeking is refused right now (null = allowed). */
  blocked: string | null;
}) {
  // 80ms steps: ≤0.5px of bar movement per update, 12 renders/s instead of
  // 60, zero while paused. The time labels only change every 1000ms anyway.
  const pos = useProgress(80);
  const [dragMs, setDragMs] = useState<number | null>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const off = blocked != null || durationMs <= 0;

  // Nothing loaded (the DJ talking): no position to show.
  const shown = durationMs > 0 ? (dragMs ?? pos) : 0;
  const frac = durationMs > 0 ? Math.min(shown / durationMs, 1) : 0;

  function msAt(e: ReactPointerEvent): number {
    const r = trackRef.current!.getBoundingClientRect();
    const f = Math.max(0, Math.min((e.clientX - r.left) / r.width, 1));
    return f * durationMs;
  }

  // Keyboard slider: ±5s, Home/End. Goes through the seek accumulator so a
  // held key moves the shown position at once and sends one command.
  function onKeyDown(e: ReactKeyboardEvent) {
    if (off) return;
    const next =
      e.key === "ArrowLeft"
        ? shown - SEEK_STEP_MS
        : e.key === "ArrowRight"
          ? shown + SEEK_STEP_MS
          : e.key === "Home"
            ? 0
            : e.key === "End"
              ? durationMs
              : null;
    if (next == null) return;
    e.preventDefault();
    scheduleSeek(Math.max(0, Math.min(next, durationMs)));
  }

  return (
    <div className="scrub">
      <span className="scrub__time">{formatMs(shown)}</span>
      <div
        className={`scrub__hit ${off ? "scrub__hit--off" : ""}`}
        ref={trackRef}
        role="slider"
        tabIndex={off ? undefined : 0}
        aria-label="Playback position"
        aria-valuemin={0}
        aria-valuemax={Math.round(durationMs)}
        aria-valuenow={Math.round(shown)}
        aria-valuetext={formatMs(shown)}
        aria-disabled={off || undefined}
        title={blocked ?? undefined}
        onKeyDown={onKeyDown}
        onPointerDown={(e) => {
          if (off) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          setDragMs(msAt(e));
        }}
        onPointerMove={(e) => {
          if (dragMs !== null) setDragMs(msAt(e));
        }}
        onPointerUp={(e) => {
          if (dragMs !== null) {
            onSeek(msAt(e));
            setDragMs(null);
          }
        }}
        onPointerCancel={() => setDragMs(null)}
        onLostPointerCapture={() => setDragMs(null)}
      >
        <div className="scrub__track">
          <div className="scrub__fill" style={{ width: `${frac * 100}%` }} />
          <div className="scrub__thumb" style={{ left: `${frac * 100}%` }} />
        </div>
      </div>
      <span className="scrub__time">−{formatMs(Math.max(durationMs - shown, 0))}</span>
    </div>
  );
}

/* ---- Volume ----------------------------------------------------------- */

function VolumeSlider({
  volume,
  onChange,
  disabled,
}: {
  volume: number;
  onChange: (v: number) => void;
  disabled: boolean;
}) {
  const [drag, setDrag] = useState<number | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const shown = drag ?? volume;
  // Keyboard steps preview instantly and send one command per 300ms burst
  // (a held key is ~30 repeats/s — one API call each would trip the limit).
  const pending = useRef<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);

  function pctAt(e: ReactPointerEvent): number {
    const r = ref.current!.getBoundingClientRect();
    return Math.max(0, Math.min(((e.clientX - r.left) / r.width) * 100, 100));
  }

  function nudge(v: number) {
    const next = Math.max(0, Math.min(100, v));
    pending.current = next;
    usePlayerStore.getState().preview({ volume: next });
    if (timer.current) return;
    timer.current = setTimeout(() => {
      timer.current = null;
      if (pending.current != null) onChange(pending.current);
      pending.current = null;
    }, 300);
  }

  function onKeyDown(e: ReactKeyboardEvent) {
    if (disabled) return;
    const next =
      e.key === "ArrowLeft" || e.key === "ArrowDown"
        ? shown - VOLUME_STEP
        : e.key === "ArrowRight" || e.key === "ArrowUp"
          ? shown + VOLUME_STEP
          : e.key === "Home"
            ? 0
            : e.key === "End"
              ? 100
              : null;
    if (next == null) return;
    e.preventDefault();
    nudge(next);
  }

  return (
    <div
      className="vol__hit"
      ref={ref}
      role="slider"
      tabIndex={disabled ? undefined : 0}
      aria-label="Volume"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(shown)}
      aria-disabled={disabled || undefined}
      title={disabled ? undefined : `Volume ${Math.round(shown)}%`}
      onKeyDown={onKeyDown}
      onPointerDown={(e) => {
        if (disabled) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        setDrag(pctAt(e));
      }}
      onPointerMove={(e) => {
        if (drag !== null) setDrag(pctAt(e));
      }}
      onPointerUp={(e) => {
        if (drag === null) return;
        onChange(pctAt(e));
        setDrag(null);
      }}
      onPointerCancel={() => setDrag(null)}
      onLostPointerCapture={() => setDrag(null)}
    >
      <div className="vol__track">
        <div className="vol__fill" style={{ width: `${shown}%` }} />
      </div>
    </div>
  );
}
