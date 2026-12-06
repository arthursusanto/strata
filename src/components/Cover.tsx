// Album/playlist artwork. Loads real art from i.scdn.co; when an item has no
// images, falls back to a deterministic generative gradient (the design's
// stand-in treatment) derived from the item's name.

import type { CSSProperties } from "react";
import { imageUrl } from "../lib/format";
import type { Image } from "../lib/types";

const HUES = [204, 262, 41, 330, 96, 208, 210, 24];

export function coverFallback(name: string): string {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  const hue = HUES[h % HUES.length] + (h % 17) - 8;
  return `radial-gradient(90% 90% at 30% 25%, hsl(${hue} 62% 66%) 0%, hsl(${(hue + 14) % 360} 58% 38%) 45%, hsl(${(hue + 26) % 360} 55% 14%) 100%)`;
}

export function Cover(props: {
  images: Image[] | undefined | null;
  name: string;
  size?: number | string;
  radius?: number;
  className?: string;
  round?: boolean;
  style?: CSSProperties;
  /** Override the source-image size choice (e.g. 640 for the canvas hero). */
  imgPx?: number;
}) {
  // 1.5× the CSS size: keeps the 64px variant for row thumbs (a 30px cover
  // decoding a 300px image was ~100× the needed pixels across 2000-row
  // lists) while stepping up before upscaling gets visible on hidpi.
  const targetPx =
    props.imgPx ?? (typeof props.size === "number" ? Math.ceil(props.size * 1.5) : 300);
  const url = imageUrl(props.images, targetPx);
  const style: CSSProperties = {
    width: props.size ?? "100%",
    height: props.size ?? "100%",
    borderRadius: props.round ? "50%" : (props.radius ?? 6),
    flex: "none",
    objectFit: "cover",
    display: "block",
    ...props.style,
  };
  if (url) {
    return (
      <img
        className={props.className}
        src={url}
        alt=""
        draggable={false}
        loading="lazy"
        decoding="async"
        style={style}
      />
    );
  }
  return (
    <div
      className={props.className}
      style={{ ...style, background: coverFallback(props.name) }}
    />
  );
}
