// Icon set traced from the design prototype's inline SVGs.

type P = { size?: number; color?: string; strokeWidth?: number };

const S = (p: P, d: number) => ({
  width: p.size ?? d,
  height: p.size ?? d,
  viewBox: "0 0 24 24",
});

export const SearchIcon = (p: P) => (
  <svg {...S(p, 12)} fill="none" stroke={p.color ?? "rgba(255,255,255,.75)"} strokeWidth={p.strokeWidth ?? 2}>
    <circle cx="10.5" cy="10.5" r="6" />
    <path d="M15 15l5 5" />
  </svg>
);

export const LibraryIcon = (p: P) => (
  <svg {...S(p, 12)} fill="none" stroke={p.color ?? "rgba(255,255,255,.75)"} strokeWidth={p.strokeWidth ?? 2}>
    <path d="M4 6h16M4 12h16M4 18h10" />
  </svg>
);

export const ComputerIcon = (p: P) => (
  <svg {...S(p, 12)} fill="none" stroke={p.color ?? "rgba(255,255,255,.75)"} strokeWidth={p.strokeWidth ?? 2}>
    <rect x="3" y="5" width="13" height="10" rx="1.5" />
    <path d="M9.5 19h7.5M19 9h2v10h-8" />
  </svg>
);

export const PrevIcon = (p: P) => (
  <svg {...S(p, 20)} fill={p.color ?? "rgba(255,255,255,.85)"}>
    <path d="M18 5v14l-9-7z" />
    <rect x="5" y="5" width="2.3" height="14" />
  </svg>
);

export const NextIcon = (p: P) => (
  <svg {...S(p, 20)} fill={p.color ?? "rgba(255,255,255,.85)"}>
    <path d="M6 5v14l9-7z" />
    <rect x="16.7" y="5" width="2.3" height="14" />
  </svg>
);

export const PlayIcon = (p: P) => (
  <svg {...S(p, 17)} fill={p.color ?? "#fff"}>
    <path d="M8 5l12 7-12 7z" />
  </svg>
);

export const PauseIcon = (p: P) => (
  <svg {...S(p, 17)} fill={p.color ?? "#fff"}>
    <rect x="6" y="4" width="4" height="16" rx="1" />
    <rect x="14" y="4" width="4" height="16" rx="1" />
  </svg>
);

export const ShuffleIcon = (p: P) => (
  <svg {...S(p, 14)} fill="none" stroke={p.color ?? "rgba(255,255,255,.45)"} strokeWidth={p.strokeWidth ?? 2}>
    <path d="M3 6h4l10 12h4M21 6h-4l-2.5 3M3 18h4l2.5-3" />
    <path d="M18 3l3 3-3 3M18 15l3 3-3 3" />
  </svg>
);

export const RepeatIcon = (p: P) => (
  <svg {...S(p, 14)} fill="none" stroke={p.color ?? "rgba(255,255,255,.45)"} strokeWidth={p.strokeWidth ?? 2}>
    <path d="M17 2l4 4-4 4" />
    <path d="M3 11v-1a4 4 0 014-4h14M7 22l-4-4 4-4" />
    <path d="M21 13v1a4 4 0 01-4 4H3" />
  </svg>
);

export const VolumeIcon = (p: P) => (
  <svg {...S(p, 14)} fill={p.color ?? "rgba(255,255,255,.5)"}>
    <path d="M4 9v6h4l6 5V4L8 9z" />
    <rect x="16" y="9" width="2" height="6" rx="1" />
  </svg>
);

export const PeekIcon = (p: P) => (
  <svg {...S(p, 13)} fill="none" stroke={p.color ?? "rgba(255,255,255,.75)"} strokeWidth={p.strokeWidth ?? 2}>
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <path d="M15 4v16" />
  </svg>
);

export const ChevronRightIcon = (p: P) => (
  <svg {...S(p, 11)} fill="none" stroke={p.color ?? "rgba(255,255,255,.5)"} strokeWidth={p.strokeWidth ?? 2.4}>
    <path d="M9 5l7 7-7 7" />
  </svg>
);

export const ChevronLeftIcon = (p: P) => (
  <svg {...S(p, 11)} fill="none" stroke={p.color ?? "currentColor"} strokeWidth={p.strokeWidth ?? 2.4}>
    <path d="M15 5l-7 7 7 7" />
  </svg>
);

export const ArrowRightIcon = (p: P) => (
  <svg {...S(p, 13)} fill="none" stroke={p.color ?? "currentColor"} strokeWidth={p.strokeWidth ?? 2.4}>
    <path d="M5 12h14M13 6l6 6-6 6" />
  </svg>
);

export const QueueIcon = (p: P) => (
  <svg {...S(p, 14)} fill="none" stroke={p.color ?? "rgba(255,255,255,.45)"} strokeWidth={p.strokeWidth ?? 2}>
    <path d="M4 6h16M4 12h16M4 18h7" />
    <path d="M15 15.5l5 2.5-5 2.5z" fill={p.color ?? "rgba(255,255,255,.45)"} stroke="none" />
  </svg>
);

export const GearIcon = (p: P) => (
  <svg {...S(p, 12)} fill="none" stroke={p.color ?? "rgba(255,255,255,.75)"} strokeWidth={p.strokeWidth ?? 2}>
    <circle cx="12" cy="12" r="3.2" />
    <path d="M12 2.8v3M12 18.2v3M2.8 12h3M18.2 12h3M5.5 5.5l2.1 2.1M16.4 16.4l2.1 2.1M18.5 5.5l-2.1 2.1M7.6 16.4l-2.1 2.1" />
  </svg>
);

export const SpeakerIcon = (p: P) => (
  <svg {...S(p, 16)} fill="none" stroke={p.color ?? "rgba(255,255,255,.6)"} strokeWidth={p.strokeWidth ?? 2}>
    <rect x="6" y="3" width="12" height="18" rx="2" />
    <circle cx="12" cy="15" r="3" />
    <circle cx="12" cy="8" r="1" />
  </svg>
);

export const PhoneIcon = (p: P) => (
  <svg {...S(p, 16)} fill="none" stroke={p.color ?? "rgba(255,255,255,.6)"} strokeWidth={p.strokeWidth ?? 2}>
    <rect x="8" y="3" width="8" height="18" rx="2" />
    <path d="M11 18h2" />
  </svg>
);

/** Pick a device icon by Spotify device_type. */
export function DeviceIcon({ type, ...p }: P & { type: string }) {
  const t = (type ?? "").toLowerCase();
  if (t.includes("phone") || t.includes("tablet")) return <PhoneIcon {...p} />;
  if (t.includes("speaker") || t.includes("audio") || t.includes("avr") || t.includes("cast"))
    return <SpeakerIcon {...p} />;
  return <ComputerIcon {...p} size={p.size ?? 16} />;
}
