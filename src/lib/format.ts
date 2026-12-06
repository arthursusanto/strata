import type { Artist, Image } from "./types";

/** Milliseconds → "m:ss" (or "h:mm:ss" for long items). */
export function formatMs(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const s = total % 60;
  const m = Math.floor(total / 60) % 60;
  const h = Math.floor(total / 3600);
  const ss = String(s).padStart(2, "0");
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${ss}`;
  return `${m}:${ss}`;
}

/** Pick the smallest cover image that still covers `targetPx` display pixels
 *  (Spotify returns largest-first: 640/300/64). Falls back to the largest when
 *  widths are unknown. Callers pass ~1.5× their CSS size so a 30px row thumb
 *  gets the 64px image instead of decoding a 300px one. */
export function imageUrl(images: Image[] | undefined | null, targetPx = 300): string | null {
  if (!images || images.length === 0) return null;
  for (let i = images.length - 1; i >= 0; i--) {
    const w = images[i].width;
    if (w != null && w >= targetPx && images[i].url) return images[i].url;
  }
  return images[0]?.url ?? null;
}

export function artistNames(artists: Artist[] | undefined): string {
  if (!artists || artists.length === 0) return "";
  return artists.map((a) => a.name).join(", ");
}
