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
  frozenPositionMs?: number;
  onSeek?: (ms: number) => void;
}) {
  const { track, state } = props;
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

const GLIDE_MS = 900;
const glideEase = (t: number) =>
  t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; // easeInOutCubic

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
  const [free, setFree] = useState(false);
  const [flash, setFlash] = useState<string | null>(null);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const lineEls = useRef<(HTMLDivElement | null)[]>([]);
  const programmatic = useRef(false);
  const liveSeek = usePlayerStore((s) => s.seek);
  const seek = onSeek ?? liveSeek;
  // Recomputed per render: the calibration chip's flash re-renders after
  // ctrl+scroll/click.
  const frozenClockMs =
    frozenPositionMs != null ? frozenPositionMs + currentLyricOffset(trackKey) : undefined;

  const showFlash = (msg: string) => {
    setFlash(msg);
    if (flashTimer.current) clearTimeout(flashTimer.current);
    flashTimer.current = setTimeout(() => setFlash(null), 1600);
  };
  useEffect(() => () => void (flashTimer.current && clearTimeout(flashTimer.current)), []);

  // Attached by hand with passive:false: ctrl+wheel's default is page zoom,
  // and React's delegated wheel listeners can't preventDefault it.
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
  }, [trackKey]);

  const syncTarget = () => {
    const el = active >= 0 ? lineEls.current[active] : null;
    const box = scroller.current;
    if (!el || !box) return null;
    return el.offsetTop - box.clientHeight / 2 + el.clientHeight / 2;
  };

  // The glide is driven by hand: `scrollTo({ behavior: "smooth" })` obeys the
  // OS animation-effects setting and degrades to an instant jump with it off.
  // It steps on the shared frame clock, on the field's own frames, not at
  // the display's rate.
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
  }, [active, free]);

  useLayoutEffect(() => {
    if (scroller.current) paceTransitions(scroller.current);
  }, [active]);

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
  }, [free, active]);

  const clickLine = (line: LyricLine, ctrl: boolean) => {
    if (line.time_ms == null) return;
    if (ctrl) {
      const raw = frozenPositionMs ?? positionMsNow();
      const next = calibrateToLine(trackKey, line.time_ms, raw);
      showFlash(`synced ${fmtOffset(next)}`);
      setFree(false);
      return;
    }
    // A raw seek would land offset-ms away from the calibrated clock.
    seek(Math.max(line.time_ms - currentLyricOffset(trackKey), 0));
    setFree(false);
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

const paced = new Map<Animation, number>();
let stopPacing: (() => void) | null = null;

/**
 * Steps the CSS transitions under `root` on the shared frame clock instead
 * of every display frame: at the display's rate (165Hz) repainting the
 * fading, glowing lines was most of what lyrics cost (measured natively).
 * Call right after the classes change: `getAnimations` flushes style, which
 * starts them.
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

function ctxBucket(i: number, active: number): string {
  if (active < 0) return "b1";
  const d = i - active;
  if (d === -1) return "a1";
  if (d === -2) return "a2";
  if (d === 1) return "b1";
  if (d === 2) return "b2";
  return "far";
}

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

/** The edge follows each word's measured extent (a character count misplaces
 *  it: glyph widths vary, and a wrap point is wherever the browser puts it).
 *  A line that wraps is split into one span per visual line: a single
 *  wrapped span either cuts the italic glyphs at the wrap or, cloned,
 *  restarts its edge on every visual line. The edge only slides composited
 *  windows over a dim and a lit copy of the text, so a frame re-rasterizes
 *  nothing. */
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
  const [starts, setStarts] = useState<number[]>([]);
  const geometry = useRef<Geometry>({ widths: [], pad: 0, wordX: [] });
  const windows = useRef<Windows[]>([]);
  // The lyric clock (calibrated), not the raw play position: a line mounted
  // while paused gets no tick to correct it.
  const position = useRef(frozenPositionMs ?? lyricsPositionNow());
  const pieces = [0, ...starts].map((s, i, all) => full.slice(s, all[i + 1]));

  // One rendering mode for the line's entire active life: plain and
  // gradient-clipped text paint at different weights. Per tick: no layout
  // reads.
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

  // A layout effect's state update re-renders before paint too.
  useLayoutEffect(() => {
    shown.current = starts;
    measure(setStarts);
  }, [words, starts]);

  // Webfonts are font-display: swap, so a line first measured in the fallback
  // font can rewrap without its box changing size. A re-split here is
  // flushed at once: a plain update would render a frame or more later,
  // painting the old pieces' edge on the new layout in between. One observer
  // per line (not per split), so the flush never re-creates it
  // mid-notification.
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

type Windows = {
  dim: HTMLElement;
  dimCopy: HTMLElement;
  lit: HTMLElement;
  litCopy: HTMLElement;
  at: number;
  feather: number;
};

function windowsOf(piece: Element): Windows {
  const windows = piece.firstElementChild!.children;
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

/** A piece's text sits wherever its line box's leading puts it, so the
 *  copies' offset is measured (on the first piece: they all share one
 *  font). */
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
  let before = 0;
  let at = 0;
  for (const word of words) {
    while (piece + 1 < spans.length && at >= offsets[piece + 1]) before += widths[piece++];
    const node = spans[piece].lastChild;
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

/** A piece's own text is its last child, after the windows. */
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
