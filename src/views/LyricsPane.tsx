// The lyrics element — the canvas hero. Four granularities per the contract:
// word-synced (per-word fill), line-synced (line karaoke), unsynced (plain
// text), none-found (first-class empty state) — plus the "lyrics off" resting
// treatment. Ticking work updates the active sweep element directly; line
// changes subscribe to the same clock without per-tick React renders.

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { lyricsPositionNow, subscribeLyricsProgress, usePlayerStore } from "../lib/player";
import type { LyricLine, Lyrics, LyricWord, Track } from "../lib/types";
import { onFrames } from "../ui/frameClock";
import { INK_FRAME_MS } from "../ui/inkPool";
import { adjustTrackOffset, calibrateToLine, currentLyricOffset } from "../ui/lyricOffset";
import { activeLineIndex, type LyricsState } from "../ui/lyrics";
import { positionMsNow } from "../ui/position";
import { useUi } from "../ui/store";
import { SWEEP_MODE } from "../ui/visualCadence";
import { sweepCentre, sweepFeather, sweepPx, sweepStops } from "../ui/wordFill";
import { LyricsVersions } from "./LyricsVersions";
import "./lyrics.css";

export function LyricsPane(props: {
  track: Track;
  state: LyricsState;
  portrait: boolean;
  dimmed: boolean;
  /** Last known playback position when Spotify has retired the session. */
  frozenPositionMs?: number;
  /** What a clicked line does with its (offset-corrected) time. Default:
   *  the live seek; cached mode revives playback there instead. */
  onSeek?: (ms: number) => void;
}) {
  const { track, state } = props;
  // Settings can force line-by-line even when per-word timings exist.
  const wordSyncOn = useUi((s) => s.wordSync);
  const cls = `lyrics-region ${props.portrait ? "lyrics-region--portrait" : ""} ${
    props.dimmed ? "lyrics-region--dim" : ""
  }`;

  if (state.status === "loading" || state.status === "idle") {
    return (
      <div className={cls}>
        <div className="lyrics-skeleton">
          <div className="shimmer shimmer--soft" style={{ width: "70%", height: 15 }} />
          <div className="shimmer shimmer--soft" style={{ width: "58%", height: 15 }} />
          <div className="shimmer shimmer--soft" style={{ width: "76%", height: 15 }} />
          <div className="shimmer shimmer--soft" style={{ width: "50%", height: 15 }} />
        </div>
      </div>
    );
  }

  const ly = state.lyrics;
  if (state.failed) {
    // The providers couldn't be reached — not "this song has no lyrics".
    return (
      <div className={cls}>
        <div className="lyrics-none">
          <div className="lyrics-none__glyph">"</div>
          <div className="lyrics-none__title">Lyrics unavailable right now</div>
          <div className="lyrics-none__help">
            The lyrics services couldn't be reached.{" "}
            <button type="button" className="lyrics-none__retry" onClick={state.retry}>
              Retry
            </button>
          </div>
        </div>
      </div>
    );
  }
  if (!ly || state.granularity === "none") {
    return (
      <div className={cls}>
        <div className="lyrics-none">
          <div className="lyrics-none__glyph">"</div>
          <div className="lyrics-none__title">No lyrics for this track</div>
          <div className="lyrics-none__help">
            Lyrics are matched best-effort from lrclib. Instrumentals and deep cuts often have
            none — the music doesn't mind.
          </div>
        </div>
      </div>
    );
  }

  if (state.granularity === "plain") {
    return (
      <div className={cls}>
        <div className="lyrics-plain slim-scroll">
          {ly.lines.map((l, i) => (
            <div key={i}>{l.text || " "}</div>
          ))}
        </div>
        <LyricsVersions key={`versions:${track.id ?? track.uri}`} track={track} state={state} plain />
      </div>
    );
  }

  return (
    <div className={cls}>
      <SyncedLyrics
        key={track.id ?? track.uri}
        lyrics={ly}
        word={state.granularity === "word" && wordSyncOn}
        trackKey={track.id ?? track.uri}
        frozenPositionMs={props.frozenPositionMs}
        onSeek={props.onSeek}
      />
      <LyricsVersions key={`versions:${track.id ?? track.uri}`} track={track} state={state} plain={false} />
    </div>
  );
}

/* ---- Synced (word + line) ------------------------------------------- */

/** The line-change glide: duration + ease of the hand-driven re-center. */
const GLIDE_MS = 900;
const glideEase = (t: number) =>
  t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; // easeInOutCubic

/** "+0.4s" / "−1.2s" for the calibration flash chip. */
const fmtOffset = (ms: number) => `${ms >= 0 ? "+" : "−"}${(Math.abs(ms) / 1000).toFixed(1)}s`;

function SyncedLyrics({
  lyrics,
  word,
  trackKey,
  frozenPositionMs,
  onSeek,
}: {
  lyrics: Lyrics;
  word: boolean;
  trackKey: string;
  frozenPositionMs?: number;
  onSeek?: (ms: number) => void;
}) {
  const [active, setActive] = useState(-1);
  // Free-scroll mode: the user scrolled away, so auto-centering pauses until
  // they scroll back to (near) the live line.
  const [free, setFree] = useState(false);
  const [flash, setFlash] = useState<string | null>(null);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const lineEls = useRef<(HTMLDivElement | null)[]>([]);
  const programmatic = useRef(false);
  const liveSeek = usePlayerStore((s) => s.seek);
  const seek = onSeek ?? liveSeek;
  // The frozen (cached-track) clock gets the same calibration as the live
  // one, so reopening an idle track highlights the line it left off on.
  // The stored audio position itself is untouched. Recomputed per render:
  // the calibration chip's flash re-renders after ctrl+scroll/click.
  const frozenClockMs =
    frozenPositionMs != null ? frozenPositionMs + currentLyricOffset(trackKey) : undefined;

  const showFlash = (msg: string) => {
    setFlash(msg);
    if (flashTimer.current) clearTimeout(flashTimer.current);
    flashTimer.current = setTimeout(() => setFlash(null), 1600);
  };
  useEffect(() => () => void (flashTimer.current && clearTimeout(flashTimer.current)), []);

  // Ctrl+scroll trims the per-track lyric offset by 0.1s. Attached manually
  // with passive:false — ctrl+wheel's default is page zoom, and React's
  // delegated wheel listeners can't preventDefault it.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) {
        setFree(true);
        return;
      }
      e.preventDefault();
      const next = adjustTrackOffset(trackKey, e.deltaY > 0 ? 100 : -100);
      showFlash(`sync ${fmtOffset(next)}`);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trackKey]);

  /** Where the scroller should sit to center the active line. */
  const syncTarget = () => {
    const el = active >= 0 ? lineEls.current[active] : null;
    const box = scroller.current;
    if (!el || !box) return null;
    return el.offsetTop - box.clientHeight / 2 + el.clientHeight / 2;
  };

  // Keep the active line vertically centered — unless the user scrolled away.
  // The glide is driven BY HAND: the browser's `scrollTo({ behavior:
  // "smooth" })` obeys the OS animation-effects toggle (off on the owner's
  // machine), where it degrades to an instant jump. It steps on the shared
  // frame clock at the field's 60Hz, on the field's own frames, not at the
  // display's rate (165Hz on the owner's panel). A new active line mid-glide
  // retargets from the current position, so back-to-back lines chain into
  // one continuous motion.
  useEffect(() => {
    if (free) return;
    const box = scroller.current;
    const target = syncTarget();
    if (box == null || target == null) return;
    const from = box.scrollTop;
    const delta = target - from;
    if (Math.abs(delta) < 1) return;
    programmatic.current = true;
    const start = performance.now();
    const stop = onFrames(INK_FRAME_MS, (now) => {
      const t = Math.min((now - start) / GLIDE_MS, 1);
      box.scrollTop = from + delta * glideEase(t);
      if (t < 1) return;
      stop();
      programmatic.current = false;
    });
    return () => {
      stop();
      programmatic.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, free]);

  // The line-change fades (color, opacity, glow) step on the same frames.
  useLayoutEffect(() => {
    if (scroller.current) paceTransitions(scroller.current);
  }, [active]);

  // A resize re-flows the lines at the new scale: re-centre at once (no
  // glide — the window is mid-drag), unless the user scrolled away.
  useEffect(() => {
    const onResize = () => {
      if (free) return;
      const box = scroller.current;
      const target = syncTarget();
      if (box && target != null) {
        programmatic.current = true;
        box.scrollTop = target;
        programmatic.current = false;
      }
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [free, active]);

  // A click seeks to the line; Ctrl+click calibrates to it. The line being
  // sung takes both too (word-synced, it renders apart from the others).
  const clickLine = (line: LyricLine, ctrl: boolean) => {
    if (line.time_ms == null) return;
    if (ctrl) {
      // Calibrate: "THIS line is what's being sung right now."
      const raw = frozenPositionMs ?? positionMsNow();
      const next = calibrateToLine(trackKey, line.time_ms, raw);
      showFlash(`synced ${fmtOffset(next)}`);
      setFree(false);
      return;
    }
    // Seek so the clicked line becomes current under the calibrated clock
    // (a raw seek would land offset-ms away).
    seek(Math.max(line.time_ms - currentLyricOffset(trackKey), 0));
    setFree(false); // seeking re-locks the view to the song
  };

  return (
    <>
      <ProgressWatcher lyrics={lyrics} onIndex={setActive} frozenPositionMs={frozenClockMs} />
      {flash && <div className="lyrics-sync-flash">{flash}</div>}
      <div
        className="lyrics-scroll slim-scroll"
        ref={scroller}
        onTouchMove={() => setFree(true)}
        // On scroll end, not on scroll: a wheel notch is animated, and its
        // first steps are still within reach of the line it is leaving.
        onScrollEnd={() => {
          if (!free || programmatic.current) return;
          // Scrolled back to where the song actually is → resync.
          const target = syncTarget();
          const box = scroller.current;
          if (target != null && box && Math.abs(box.scrollTop - target) < 56) {
            setFree(false);
          }
        }}
      >
        <div className="lyrics-pad" />
        {lyrics.lines.map((line, i) => {
          const onClick = (e: { ctrlKey: boolean }) => clickLine(line, e.ctrlKey);
          const isActive = i === active;
          if (isActive && word && line.words && line.words.length > 0) {
            // --lit on the PARENT: mid-sweep the child overrides it, and the
            // fully-sung state inherits it — so when this line stops being
            // active, the color fades via the parent's transition, no snap.
            return (
              <div
                key={i}
                className="lyric-line lyric-line--active lyric-line--lit lyric-line--wordfill"
                ref={(el) => void (lineEls.current[i] = el)}
                onClick={onClick}
              >
                <WordFillLine words={line.words} endMs={line.end_ms} frozenPositionMs={frozenClockMs} />
              </div>
            );
          }
          return (
            <div
              key={i}
              ref={(el) => void (lineEls.current[i] = el)}
              className={`lyric-line ${isActive ? "lyric-line--active lyric-line--lit" : `lyric-line--ctx lyric-line--d${ctxBucket(i, active)}`}`}
              onClick={onClick}
            >
              {word && SWEEP_MODE !== "compositor" ? (
                // The gradient sweeps (a comparison only) are gradient-clipped
                // text, which paints thinner than plain text: every line of
                // their lyric is clipped too (the solid variant fills with
                // currentColor, so parent color transitions still drive the
                // fade), so nothing changes weight entering or leaving it.
                <span className="lyric-sweep lyric-sweep--solid">{line.text || " "}</span>
              ) : (
                line.text || " "
              )}
            </div>
          );
        })}
        <div className="lyrics-pad" />
      </div>
    </>
  );
}

/* ---- Line-change fades on the frame clock ----------------------------- */

/** The CSS transitions being stepped by hand, and when each started. */
const paced = new Map<Animation, number>();
let stopPacing: (() => void) | null = null;

/**
 * Step the CSS transitions now running under `root` on the shared frame
 * clock (60Hz, the field's frames) instead of every display frame. A line
 * change fades the color, opacity and glow of half a dozen lines for
 * 450–700 ms; at the display's rate (165Hz on the owner's panel) repainting
 * those glowing lines was most of what lyrics cost (measured natively,
 * docs/PERFORMANCE_QA_2026-10-25.md). CSS still makes the transitions —
 * from-values, durations, easing, the stagger, a retarget mid-fade — they
 * are only paused as they start and moved to each frame's time, so every
 * frame shows exactly what CSS would have shown at that moment. Call right
 * after the classes change (`getAnimations` flushes style, which starts them).
 */
function paceTransitions(root: Element): void {
  const now = performance.now();
  for (const a of root.getAnimations({ subtree: true })) {
    if (!(a instanceof CSSTransition) || paced.has(a)) continue;
    a.pause();
    paced.set(a, now);
  }
  if (paced.size > 0) stopPacing ??= onFrames(INK_FRAME_MS, stepTransitions);
}

function stepTransitions(now: number): void {
  for (const [a, start] of paced) {
    // Replaced by a retarget (a new class mid-fade) or its line unmounted.
    if (a.playState === "idle") {
      paced.delete(a);
      continue;
    }
    const end = Number(a.effect?.getComputedTiming().endTime ?? 0);
    if (now - start >= end) {
      a.finish();
      paced.delete(a);
    } else {
      a.currentTime = now - start;
    }
  }
  if (paced.size === 0) {
    stopPacing?.();
    stopPacing = null;
  }
}

/** Distance bucket for context-line opacity: matches the design's
 *  .26/.34 above and .30/.22 below the active line. */
function ctxBucket(i: number, active: number): string {
  if (active < 0) return "b1";
  const d = i - active;
  if (d === -1) return "a1";
  if (d === -2) return "a2";
  if (d === 1) return "b1";
  if (d === 2) return "b2";
  return "far";
}

/** Reports line changes directly from the shared lyrics clock. Keeping this
 *  out of React state avoids a null component render on every word-fill tick. */
function ProgressWatcher({
  lyrics,
  onIndex,
  frozenPositionMs,
}: {
  lyrics: Lyrics;
  onIndex: (i: number) => void;
  frozenPositionMs?: number;
}) {
  const last = useRef(-2);
  useEffect(() => {
    const publish = (pos: number) => {
      const idx = activeLineIndex(lyrics, pos);
      if (idx === last.current) return;
      last.current = idx;
      onIndex(idx);
    };
    if (frozenPositionMs != null) {
      publish(frozenPositionMs);
      return;
    }
    return subscribeLyricsProgress(publish);
  }, [frozenPositionMs, lyrics, onIndex]);
  return null;
}

/** The word-synced sweep: a single feathered edge travels across the line,
 *  driven piecewise-linearly by the word timings over each word's MEASURED
 *  extent (a character count misplaces it: glyph widths vary, and a wrap
 *  point is wherever the browser puts it). One edge — no per-word color
 *  handoffs, no italic-glyph clipping at word seams.
 *
 *  A line that wraps is split into one span per visual line, at the points
 *  where the browser wraps it: each span then has its own clip box with room
 *  for the italic overhangs on both sides (a single wrapped span either cuts
 *  the glyphs at the wrap or, cloned, restarts its edge on every visual
 *  line). The edge runs along the visual lines laid end to end; each one is
 *  all lit once the edge has passed it and all dim until it arrives.
 *
 *  The edge moves on every frame of the lyric clock (~60Hz) and repaints
 *  nothing doing so: each visual line is drawn three times, stacked in its
 *  span's clip box — the span's own text, transparent, which carries the
 *  line's glow; a dim copy; a lit copy — and each copy shows through a
 *  window: the dim one right of the edge's feather, the lit one left of it,
 *  fading out across the feather. The edge only slides the windows: a window
 *  moves by `translate` and the copy inside it moves back by as much, so the
 *  text stays put while the window's edges pass over it. Both are composited
 *  layers, so a frame re-rasterizes nothing; only within 16px of either end
 *  of a visual line, where the feather narrows, is the lit window's mask (a
 *  plain gradient) repainted. The copies are plain colored text, like every
 *  other line, and sit on the span's own text to the subpixel, so they
 *  rasterize identically to the context lines and nothing changes weight as
 *  a line enters or leaves the sweep. (Gradient-clipped text, which the
 *  copies were until 2026-10-29, paints about a quarter less ink than plain
 *  text: word-synced lyrics read thinner than line-synced ones. SWEEP_MODE
 *  can select the previous technique — one gradient-clipped span per visual
 *  line, its gradient rewritten every tick — for a native comparison.) */
export function WordFillLine({
  words,
  endMs,
  frozenPositionMs,
}: {
  words: LyricWord[];
  endMs?: number | null;
  frozenPositionMs?: number;
}) {
  const full = words.map((w) => w.text).join("");
  const box = useRef<HTMLSpanElement>(null);
  // Text offsets where the 2nd, 3rd… visual line starts ([] = one line).
  const [starts, setStarts] = useState<number[]>([]);
  // Measured with `starts`: each piece's text width, the pieces' padding,
  // and every word boundary's x along the pieces laid end to end (px).
  const geometry = useRef<Geometry>({ widths: [], pad: 0, wordX: [] });
  // Measured with `starts`, too: each piece's windows, and where they were
  // last moved to.
  const windows = useRef<Windows[]>([]);
  // The lyric clock (calibrated), not the raw play position: a line mounted
  // while paused gets no tick to correct it.
  const position = useRef(frozenPositionMs ?? lyricsPositionNow());
  const pieces = [0, ...starts].map((s, i, all) => full.slice(s, all[i + 1]));

  // ONE rendering mode for the line's entire active life (plain text for
  // the compositor sweep, gradient-clipped for the gradient ones): the two
  // paint at different weights, so switching at completion made the text
  // visibly "bold" the instant the sweep finished. Per tick: arithmetic and a few style writes for the piece the edge is
  // on — no layout reads, no allocations but the written values.
  const paint = () => {
    const { widths, pad, wordX } = geometry.current;
    if (wordX.length === 0) return;
    let local = sweepPx(words, wordX, position.current, endMs);
    if (SWEEP_MODE === "compositor") {
      const wins = windows.current;
      for (let i = 0; i < wins.length; i++) {
        const width = widths[i] ?? 0;
        // In the piece's clip box, which starts `pad` before its text.
        moveWindows(wins[i], sweepCentre(local, width, pad) + pad, sweepFeather(local, width));
        local -= width;
      }
      return;
    }
    const spans = box.current?.children;
    if (!spans) return;
    for (let i = 0; i < spans.length; i++) {
      const width = widths[i] ?? 0;
      // Stops in the piece's background box, which starts `pad` before its text.
      const [lit, dim] = sweepStops(local, width, pad);
      (spans[i] as HTMLElement).style.backgroundImage =
        `linear-gradient(90deg, var(--acc-lyric) ${lit + pad}px, rgba(255,255,255,0.34) ${dim + pad}px)`;
      local -= width;
    }
  };

  // Re-split if the wraps moved (`resplit` renders the new pieces, after
  // which the first effect below measures them), otherwise measure the
  // pieces and repaint the edge. Never per tick.
  const shown = useRef<number[]>([]); // the split the DOM shows (`starts`, committed)
  const measure = (resplit: (next: number[]) => void) => {
    const el = box.current;
    if (!el) return;
    const next = lineStarts(el);
    if (next.join() !== shown.current.join()) return resplit(next);
    geometry.current = measurePieces(el, words, [0, ...shown.current]);
    if (SWEEP_MODE === "compositor") {
      windows.current = Array.from(el.children, windowsOf);
      alignCopies(el);
    }
    paint();
  };

  // On mount and after every re-split, before paint (a layout effect's
  // state update re-renders before paint too).
  useLayoutEffect(() => {
    shown.current = starts;
    measure(setStarts);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [words, starts]);

  // Again whenever the line's box changes size (window resize, portrait
  // layout), and when webfonts finish loading — the faces are font-display:
  // swap, so a line first measured in the fallback font can rewrap without
  // its box changing size. A re-split here is flushed at once, so the frame
  // that shows the new layout already shows the new pieces, measured: a
  // plain update would render a frame or more later, painting the old
  // pieces' edge on the new layout in between. One observer per line (not
  // per split), so the flush never re-creates it mid-notification.
  useLayoutEffect(() => {
    const line = box.current?.parentElement;
    if (!line) return;
    const remeasure = () => measure((next) => flushSync(() => setStarts(next)));
    const observer = new ResizeObserver(remeasure);
    observer.observe(line);
    document.fonts.addEventListener("loadingdone", remeasure);
    return () => {
      observer.disconnect();
      document.fonts.removeEventListener("loadingdone", remeasure);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [words]);

  useEffect(() => {
    const apply = (pos: number) => {
      position.current = pos;
      paint();
    };
    if (frozenPositionMs != null) {
      apply(frozenPositionMs);
      return;
    }
    return subscribeLyricsProgress(apply);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [frozenPositionMs, words]);

  return (
    <span ref={box}>
      {pieces.map((text, i) =>
        SWEEP_MODE === "compositor" ? (
          // The windows come first: placed after the text, they followed a
          // wrap's trailing space onto the next line, giving the span an
          // empty second fragment there (and the windows a two-line box).
          <span key={i} className="lyric-piece">
            <span className="lyric-windows" aria-hidden>
              <span className="lyric-window lyric-window--dim">
                <span className="lyric-copy">{text}</span>
              </span>
              <span className="lyric-window lyric-window--lit">
                <span className="lyric-copy">{text}</span>
              </span>
            </span>
            {text}
          </span>
        ) : (
          <span key={i} className="lyric-sweep">
            {text}
          </span>
        ),
      )}
    </span>
  );
}

/** One piece's windows (and the copies inside them), and where they were
 *  last moved to (NaN: not yet). */
type Windows = {
  dim: HTMLElement;
  dimCopy: HTMLElement;
  lit: HTMLElement;
  litCopy: HTMLElement;
  at: number;
  feather: number;
};

function windowsOf(piece: Element): Windows {
  const windows = piece.firstElementChild!.children; // .lyric-windows
  const dim = windows[0] as HTMLElement;
  const lit = windows[1] as HTMLElement;
  return {
    dim,
    dimCopy: dim.firstElementChild as HTMLElement,
    lit,
    litCopy: lit.firstElementChild as HTMLElement,
    at: NaN,
    feather: NaN,
  };
}

/** Slide one piece's windows so the edge's feather is centred `at` px into
 *  its clip box and reaches `feather` px to either side: the lit window ends
 *  where the feather ends (its mask fades it out across the feather), the
 *  dim window starts where the feather starts. Each copy moves back by as
 *  much as its window, so its text stays put. Writes only what changed. */
function moveWindows(w: Windows, at: number, feather: number): void {
  if (at === w.at && feather === w.feather) return;
  if (feather !== w.feather) w.lit.style.setProperty("--sweep-ramp", `${2 * feather}px`);
  w.at = at;
  w.feather = feather;
  const litEnd = at + feather;
  const dimStart = at - feather;
  w.lit.style.translate = `${litEnd}px`;
  w.litCopy.style.translate = `${-litEnd}px`;
  w.dim.style.translate = `${dimStart}px`;
  w.dimCopy.style.translate = `${-dimStart}px`;
}

/** Lay the copies exactly over the pieces' own text. A copy is a block of
 *  its own, placed `--sweep-dy` off its clip box's top padding; a piece's
 *  text sits wherever its line box's leading puts it. Measured on the first
 *  piece (they all share one font) and corrected in place. */
function alignCopies(el: HTMLElement): void {
  const piece = el.firstElementChild;
  const own = piece?.lastChild;
  const copy = piece?.querySelector(".lyric-copy")?.firstChild;
  if (!own || !copy) return;
  const range = document.createRange();
  range.selectNodeContents(own);
  const want = range.getBoundingClientRect().top;
  range.selectNodeContents(copy);
  const off = want - range.getBoundingClientRect().top;
  if (off === 0) return;
  const dy = parseFloat(el.style.getPropertyValue("--sweep-dy") || "0") + off;
  el.style.setProperty("--sweep-dy", `${dy}px`);
}

type Geometry = { widths: number[]; pad: number; wordX: number[] };

/** The pieces' text widths, their padding, and the x of every word's first
 *  glyph along the pieces laid end to end (plus the end: `words.length + 1`
 *  entries). `offsets` are the pieces' start offsets in the line's text. */
function measurePieces(el: HTMLElement, words: LyricWord[], offsets: number[]): Geometry {
  const spans = Array.from(el.children) as HTMLElement[];
  if (spans.length === 0) return { widths: [], pad: 0, wordX: [] };
  const pad = parseFloat(getComputedStyle(spans[0]).paddingLeft);
  const boxes = spans.map((s) => s.getBoundingClientRect());
  const widths = boxes.map((b) => b.width - 2 * pad);
  const total = widths.reduce((a, b) => a + b, 0);
  const range = document.createRange();
  const wordX: number[] = [];
  let piece = 0;
  let before = 0; // text width of the pieces before `piece`
  let at = 0; // the word's offset in the line's text
  for (const word of words) {
    while (piece + 1 < spans.length && at >= offsets[piece + 1]) before += widths[piece++];
    const node = spans[piece].lastChild; // its own text, after its windows
    const i = at - offsets[piece];
    if (node && i < (node.textContent ?? "").length) {
      range.setStart(node, i);
      range.setEnd(node, i + 1);
      wordX.push(before + range.getBoundingClientRect().left - boxes[piece].left - pad);
    } else {
      wordX.push(total);
    }
    at += word.text.length;
  }
  wordX.push(total);
  return { widths, pad, wordX };
}

/** Offsets into `el`'s text where its 2nd, 3rd… visual lines begin. A
 *  piece's own text is its last child (after the windows, if any). */
function lineStarts(el: HTMLElement): number[] {
  const starts: number[] = [];
  const range = document.createRange();
  let offset = 0;
  let top: number | null = null;
  for (const piece of el.children) {
    const node = piece.lastChild;
    if (!node) continue;
    const text = node.textContent ?? "";
    for (let i = 0; i < text.length; i++) {
      // The space at a wrap stays on the line before it.
      if (/\s/.test(text[i])) continue;
      range.setStart(node, i);
      range.setEnd(node, i + 1);
      const r = range.getBoundingClientRect();
      if (r.height === 0) continue;
      if (top === null) top = r.top;
      else if (r.top > top + r.height / 2) {
        starts.push(offset + i);
        top = r.top;
      }
    }
    offset += text.length;
  }
  return starts;
}
