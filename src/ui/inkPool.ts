export type InkPoolStop = readonly [offset: number, color: string];

export const INK_POOL_CORE_PX = 128;
export const INK_POOL_PADDING_PX = 32;
const PREVIOUS_BLOB_BLUR_CSS_PX = 26;

export function inkPoolStops(color: string): readonly InkPoolStop[] {
  return [
    [0, color],
    [0.72, "transparent"],
    [1, "transparent"],
  ];
}

export function inkPoolBlurPx(containerWidth: number, sizePercent: number): number {
  const blobWidth = Math.max(1, containerWidth * sizePercent / 100);
  return PREVIOUS_BLOB_BLUR_CSS_PX * INK_POOL_CORE_PX / blobWidth;
}

/** Ink redraw cap: ~60Hz presentation regardless of the monitor's refresh
 *  rate. The frame clock (frameClock.ts) lands it on every vsync at 60Hz and
 *  every third at 165Hz. */
export const INK_FRAME_MS = 1000 / 60;
