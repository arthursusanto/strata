// Album-derived window backdrop, three modes over the same palette swatches:
// ink paints soft color pools into one low-resolution canvas; mesh and aurora
// shade a tiny canvas per pixel (src/ui/backdropFields.ts). All of them sit
// under the wash's 46px blur (global.css `.app-wash`).

import { useEffect, useRef, useState } from "react";
import { usePlayer } from "../lib/player";
import {
  FIELD_SLOTS,
  FIELD_WIDTH,
  fadeMix,
  levelSlots,
  shadeField,
  type FieldKind,
} from "../ui/backdropFields";
import { currentEnergy, inkMotion } from "../ui/energy";
import { ENERGY, dissolveRate, inkAmplitude, motionSpeed, smoothEnergy } from "../ui/energyMath";
import { onFrames } from "../ui/frameClock";
import {
  INK_FRAME_MS,
  INK_POOL_CORE_PX,
  INK_POOL_PADDING_PX,
  inkPoolBlurPx,
  inkPoolStops,
} from "../ui/inkPool";
import { usePalette } from "../ui/palette";
import { useUi } from "../ui/store";
import { useWindowShown } from "../ui/windowShown";
import "./backdrop.css";

const INK_SLOTS = [
  { left: -15, top: -18, size: 75, sw: 0, drift: 12, dissolve: 9, delay: 0, peak: 0.95 },
  { left: 45, top: -22, size: 70, sw: 0, drift: 14, dissolve: 11, delay: -9, peak: 0.87 },
  { left: -10, top: 45, size: 68, sw: 1, drift: 13, dissolve: 8, delay: -5, peak: 0.82 },
  { left: 50, top: 40, size: 78, sw: 0, drift: 11, dissolve: 12, delay: -13, peak: 0.92 },
  { left: 20, top: 10, size: 55, sw: 2, drift: 15, dissolve: 7, delay: -3, peak: 0.72 },
  { left: 65, top: 12, size: 48, sw: 1, drift: 13, dissolve: 10, delay: -7, peak: 0.77 },
  { left: 5, top: 70, size: 60, sw: 0, drift: 12, dissolve: 10, delay: -11, peak: 0.87 },
  { left: 38, top: 62, size: 52, sw: 2, drift: 14, dissolve: 8, delay: -15, peak: 0.72 },
  { left: 78, top: 55, size: 58, sw: 1, drift: 11, dissolve: 11, delay: -2, peak: 0.82 },
  { left: 85, top: -15, size: 55, sw: 0, drift: 13, dissolve: 10, delay: -4, peak: 0.87 },
  { left: 88, top: 25, size: 45, sw: 2, drift: 15, dissolve: 8, delay: -10, peak: 0.72 },
  { left: 82, top: 78, size: 60, sw: 0, drift: 12, dissolve: 11, delay: -6, peak: 0.82 },
  { left: 30, top: 82, size: 65, sw: 1, drift: 13, dissolve: 9, delay: -12, peak: 0.82 },
  { left: -12, top: 85, size: 55, sw: 0, drift: 11, dissolve: 8, delay: -8, peak: 0.87 },
  { left: 12, top: 30, size: 42, sw: 0, drift: 16, dissolve: 12, delay: -14, peak: 0.77 },
];

const DRIFT_KEYS = [
  [0, 0, 1],
  [14, -20, 1.45],
  [-17, 15, 0.7],
  [0, 0, 1],
];

const easeInOut = (t: number) =>
  t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;

const startPhase = (delay: number, period: number) =>
  (((-delay / period) % 1) + 1) % 1;

export function Backdrop() {
  const swatches = usePalette((s) => s.swatches);
  const luma = usePalette((s) => s.luma);
  const mode = useUi((s) => s.backdropMode);
  const playing = usePlayer().isPlaying;
  const shown = useWindowShown();
  // A Spotify page covers all but the frame's glass: every field holds still
  // under it, so the frame's backdrop blur isn't redone every frame.
  const covered = useUi((s) => s.overlay?.kind === "spotify");

  const gl = 30 + luma * 48;
  const inkBase = {
    background: `linear-gradient(160deg, hsl(216 14% ${(gl + 7).toFixed(0)}%) 0%, hsl(216 12% ${gl.toFixed(0)}%) 50%, hsl(215 11% ${(gl - 6).toFixed(0)}%) 100%)`,
    opacity: 0.4 + luma * 0.16,
  };

  return (
    <div className={`app-wash app-wash--${mode}`}>
      {mode === "ink" ? (
        <>
          <span className="ink-base" style={inkBase} />
          <span
            className="ink-water"
            style={{
              background: `radial-gradient(120% 100% at 50% 38%, ${swatches[0]} 0%, transparent 78%)`,
            }}
          />
          <InkCanvas swatches={swatches} moving={playing && shown && !covered} />
        </>
      ) : (
        <FieldCanvas
          key={mode}
          kind={mode}
          swatches={swatches}
          luma={luma}
          playing={playing && !covered}
          shown={shown}
        />
      )}
    </div>
  );
}

function InkCanvas({ swatches, moving }: { swatches: string[]; moving: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const phases = useRef(
    INK_SLOTS.map((slot) => ({
      drift: startPhase(slot.delay, slot.drift),
      dissolve: startPhase(slot.delay * 0.7, slot.dissolve),
    })),
  );
  // The amplitude stage (ENERGY.AMP_TAU_MS), kept across pauses so a still
  // frame is the last moving one.
  const ampLevel = useRef(currentEnergy(0));

  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    let lastDraw = performance.now();

    // Rasterize the previous CSS gradient + blur(26px) + saturate(2.1) once
    // per slot. The blur radius is converted from CSS pixels to source pixels
    // for each blob size, so large and small pools retain the old profile.
    const makePools = (containerWidth: number) => INK_SLOTS.map((slot) => {
      const color = swatches[slot.sw % swatches.length];
      const poolSize = INK_POOL_CORE_PX + INK_POOL_PADDING_PX * 2;
      const center = poolSize / 2;
      const source = document.createElement("canvas");
      source.width = poolSize;
      source.height = poolSize;
      const sourceCtx = source.getContext("2d")!;
      const gradient = sourceCtx.createRadialGradient(
        center,
        center,
        0,
        center,
        center,
        INK_POOL_CORE_PX / 2,
      );
      for (const [offset, stopColor] of inkPoolStops(color)) {
        gradient.addColorStop(offset, stopColor);
      }
      sourceCtx.fillStyle = gradient;
      sourceCtx.fillRect(0, 0, poolSize, poolSize);

      const pool = document.createElement("canvas");
      pool.width = poolSize;
      pool.height = poolSize;
      const ctx = pool.getContext("2d")!;
      ctx.filter = `blur(${inkPoolBlurPx(containerWidth, slot.size)}px) saturate(2.1)`;
      ctx.drawImage(source, 0, 0);
      return pool;
    });
    let poolWidth = Math.max(el.getBoundingClientRect().width, 1);
    let pools = makePools(poolWidth);

    const sizeCanvas = () => {
      const rect = el.getBoundingClientRect();
      if (Math.abs(rect.width - poolWidth) >= 1) {
        poolWidth = Math.max(rect.width, 1);
        pools = makePools(poolWidth);
      }
      // The field is intentionally soft. Extra device pixels add bandwidth,
      // not visible detail, especially beneath the window glass.
      const width = Math.max(220, Math.min(360, Math.round(rect.width * 0.34)));
      const height = Math.max(1, Math.round(width * rect.height / Math.max(rect.width, 1)));
      if (el.width !== width || el.height !== height) {
        el.width = width;
        el.height = height;
      }
    };

    const draw = (level: number) => {
      const ctx = el.getContext("2d");
      if (!ctx) return;
      const width = el.width;
      const height = el.height;
      const amp = inkAmplitude(level);
      ctx.clearRect(0, 0, width, height);
      ctx.globalCompositeOperation = "screen";

      INK_SLOTS.forEach((slot, i) => {
        const phase = phases.current[i];
        const dp = phase.drift * 3;
        const seg = Math.min(Math.floor(dp), 2);
        const f = easeInOut(dp - seg);
        const a = DRIFT_KEYS[seg];
        const b = DRIFT_KEYS[seg + 1];
        const v = (k: number) => a[k] + (b[k] - a[k]) * f;
        const scale = 1 + (v(2) - 1) * amp;
        const size = (slot.size / 100) * width;
        const cx =
          (slot.left / 100) * width + size / 2 + (v(0) * amp / 100) * size;
        const cy =
          (slot.top / 100) * height + size / 2 + (v(1) * amp / 100) * size;
        const radius = Math.max(1, size * scale / 2);
        const dissolve =
          phase.dissolve < 0.5
            ? easeInOut(phase.dissolve * 2)
            : easeInOut((1 - phase.dissolve) * 2);
        const peak = Math.min(slot.peak * 1.1, 1);
        ctx.globalAlpha = peak * (1 - 0.62 * dissolve);
        const padding = radius * 2 * INK_POOL_PADDING_PX / INK_POOL_CORE_PX;
        ctx.drawImage(
          pools[i],
          cx - radius - padding,
          cy - radius - padding,
          radius * 2 + padding * 2,
          radius * 2 + padding * 2,
        );
      });
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "source-over";
    };

    sizeCanvas();
    // Paused and background states get a still composition with no loop.
    draw(ampLevel.current);
    const resize = new ResizeObserver(() => {
      sizeCanvas();
      draw(ampLevel.current);
    });
    resize.observe(el);
    if (!moving) return () => resize.disconnect();

    // Motion runs on the display-synced frame clock (frameClock.ts), which
    // the lyric and progress clocks ride too. rAF fires at the monitor's
    // rate (165/330Hz here); the field redraws at most ~60 times a second
    // and, because every draw sits on a vsync, the cadence is an exact
    // multiple of the display period (no judder from timer/vsync phase
    // drift). Each presented frame is what costs (~2ms of one core).
    // The drive sets the phase RATES; phases only ever advance by rate × dt,
    // so a change of pace never moves a blob by itself.
    function tick(now: number) {
      const dt = Math.min(now - lastDraw, 200);
      lastDraw = now;
      const drive = currentEnergy(dt);
      ampLevel.current = smoothEnergy(ampLevel.current, drive, dt, ENERGY.AMP_TAU_MS);
      const speed = motionSpeed(drive);
      const dissolve = dissolveRate(drive);
      inkMotion.speed = speed;
      inkMotion.travel += (dt / 1000) * speed;
      for (let i = 0; i < INK_SLOTS.length; i++) {
        const slot = INK_SLOTS[i];
        const phase = phases.current[i];
        phase.drift = (phase.drift + ((dt / 1000) * speed) / slot.drift) % 1;
        phase.dissolve = (phase.dissolve + ((dt / 1000) * dissolve) / slot.dissolve) % 1;
      }
      draw(ampLevel.current);
    }
    const stop = onFrames(INK_FRAME_MS, tick);
    return () => {
      stop();
      resize.disconnect();
    };
  }, [moving, swatches]);

  return <canvas ref={canvas} className="ink-canvas" />;
}

/** The palette swatches (CSS colors) as RGB triplets, one per field slot,
 *  cycled, levelled for `kind`. Parsed by a canvas once per palette change,
 *  never per frame. */
let colorProbe: CanvasRenderingContext2D | null = null;
function slotColors(swatches: string[], kind: FieldKind, luma: number): Float32Array {
  colorProbe ??= document.createElement("canvas").getContext("2d");
  const out = new Float32Array(FIELD_SLOTS * 3);
  for (let i = 0; i < FIELD_SLOTS; i++) {
    let hex = "#000000";
    if (colorProbe && swatches.length) {
      colorProbe.fillStyle = "#000000";
      colorProbe.fillStyle = swatches[i % swatches.length];
      hex = String(colorProbe.fillStyle); // normalized to #rrggbb when opaque
    }
    const v = /^#[0-9a-f]{6}$/i.test(hex) ? parseInt(hex.slice(1), 16) : 0;
    out[i * 3] = (v >> 16) & 255;
    out[i * 3 + 1] = (v >> 8) & 255;
    out[i * 3 + 2] = v & 255;
  }
  levelSlots(out, kind, luma);
  return out;
}

/**
 * Mesh / aurora: shaded per pixel into a canvas FIELD_WIDTH wide that the
 * page stretches to the window (the wash blur hides the upscale). Same gates
 * as ink: it moves only while playing and shown, and holds one still frame
 * otherwise. A palette change cross-fades over FIELD_FADE_MS; while paused
 * the loop runs only until that fade lands, then stops on the still frame.
 */
function FieldCanvas({
  kind,
  swatches,
  luma,
  playing,
  shown,
}: {
  kind: FieldKind;
  swatches: string[];
  luma: number;
  playing: boolean;
  shown: boolean;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  // Motion clock and palette fade state, kept across effect runs (pause,
  // hide, palette changes) and created once per mount.
  const [f] = useState(() => ({
    time: 0,
    swatches: null as string[] | null,
    luma: 0,
    from: new Float32Array(FIELD_SLOTS * 3),
    to: new Float32Array(FIELD_SLOTS * 3),
    now: new Float32Array(FIELD_SLOTS * 3),
    fadeAt: -Infinity,
  }));
  const moving = playing && shown;

  useEffect(() => {
    const el = canvas.current;
    const ctx = el?.getContext("2d");
    if (!el || !ctx) return;
    if (f.swatches !== swatches || f.luma !== luma) {
      const target = slotColors(swatches, kind, luma);
      if (f.swatches) {
        f.from.set(f.now);
        f.fadeAt = performance.now();
      } else {
        f.now.set(target);
      }
      f.to.set(target);
      f.swatches = swatches;
      f.luma = luma;
    }
    // Nobody can watch a fade on a hidden window: land it now.
    if (!shown) f.fadeAt = -Infinity;

    const shade = shadeField[kind];
    let image: ImageData | null = null;
    const sizeCanvas = () => {
      const rect = el.getBoundingClientRect();
      const width = FIELD_WIDTH[kind];
      const height = Math.max(1, Math.round(width * rect.height / Math.max(rect.width, 1)));
      if (!image || el.width !== width || el.height !== height) {
        el.width = width;
        el.height = height;
        image = ctx.createImageData(width, height);
      }
    };

    /** Draw the field at `now`; true once the palette fade has landed. */
    const draw = (now: number) => {
      const mix = fadeMix(now - f.fadeAt);
      for (let i = 0; i < f.now.length; i++) f.now[i] = f.from[i] + (f.to[i] - f.from[i]) * mix;
      if (image) {
        shade(image.data, image.width, image.height, f.time, f.now);
        ctx.putImageData(image, 0, 0);
      }
      return mix >= 1;
    };

    sizeCanvas();
    const landed = draw(performance.now());
    const resize = new ResizeObserver(() => {
      sizeCanvas();
      draw(performance.now());
    });
    resize.observe(el);

    let stop = () => {};
    let lastDraw = performance.now();
    // Ink's clock: the frame clock, drawing at most ~60 times a second.
    function tick(now: number) {
      const dt = Math.min(now - lastDraw, 200);
      lastDraw = now;
      if (moving) f.time += (dt / 1000) * motionSpeed(currentEnergy(dt));
      if (draw(now) && !moving) stop();
    }
    if (moving || !landed) stop = onFrames(INK_FRAME_MS, tick);
    return () => {
      stop();
      resize.disconnect();
    };
  }, [f, kind, swatches, luma, moving, shown]);

  return <canvas ref={canvas} className={`field-canvas field-canvas--${kind}`} />;
}
