// The lyrics version picker: the caption under the lyrics (always shown for
// unsynced text; revealed on hover or keyboard focus for synced lyrics —
// the owner removed the permanent synced captions) opens a small menu of the
// versions the providers have, best first. Picking one remembers it as a
// hand pick (pinned: it comes back on every listen while it exists).
//
// The menu and its click-away catch layer are portalled to the document
// body: inside the lyrics column they were trapped in its stacking context
// whenever it is dimmed (the peek drawer open), under the drawer and the
// transport — and a dismissing click then reached those.

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { api } from "../lib/api";
import type { Lyrics, LyricsVersionInfo, Track } from "../lib/types";
import { menuKeyHandler } from "../ui/a11y";
import type { LyricsState } from "../ui/lyrics";
import { useDismissable } from "../ui/store";
import "./lyricsVersions.css";

const PROVIDER: Record<string, string> = { musixmatch: "Musixmatch", lrclib: "LRCLIB" };
const KIND = { word: "word-synced", line: "line-synced", plain: "unsynced" } as const;

const providerName = (p: string) => PROVIDER[p] ?? p;

/** "fits" within 2 s, else the signed difference; "length ?" when unknown. */
export function fitLabel(deltaS: number | null): string {
  if (deltaS == null) return "length ?";
  if (Math.abs(deltaS) <= 2) return "fits";
  return `${deltaS > 0 ? "+" : "−"}${Math.abs(deltaS)} s`;
}

function captionText(ly: Lyrics, plain: boolean): string {
  if (plain) return "unsynced — full text, no timing";
  return `${ly.word_synced ? KIND.word : KIND.line} · ${providerName(ly.version?.provider ?? ly.source)}`;
}

/** Where the menu goes: over the lyrics column's bottom-left, as wide as it
 *  at most (the column is the caption's parent). */
function anchorOf(caption: HTMLElement | null): CSSProperties | null {
  const r = caption?.parentElement?.getBoundingClientRect();
  if (!r) return null;
  return {
    left: r.left,
    "--lyr-ver-bottom": `${window.innerHeight - r.bottom}px`,
    "--lyr-ver-width": `${r.width}px`,
  } as CSSProperties;
}

export function LyricsVersions({ track, state, plain }: { track: Track; state: LyricsState; plain: boolean }) {
  const ly = state.lyrics!;
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<CSSProperties | null>(null);
  const [list, setList] = useState<LyricsVersionInfo[] | null>(null);
  const [failed, setFailed] = useState(false);
  // "loading version…" while a pick is fetched, then a failure notice; the
  // lyrics on screen stay either way.
  const [flash, setFlash] = useState<string | null>(null);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);

  const close = () => {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  };
  useDismissable(open, close, trigger.current);

  const showFlash = (msg: string | null, ms?: number) => {
    if (flashTimer.current) clearTimeout(flashTimer.current);
    flashTimer.current = ms ? setTimeout(() => setFlash(null), ms) : null;
    setFlash(msg);
  };
  useEffect(() => () => void (flashTimer.current && clearTimeout(flashTimer.current)), []);

  // The window can be resized while the menu is open: keep it on the column.
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => setAnchor(anchorOf(trigger.current));
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open]);

  const load = () => {
    setFailed(false);
    api
      .getLyricsVersions(
        track.name,
        track.artists?.[0]?.name ?? "",
        track.album?.name ?? "",
        track.duration_ms,
        track.explicit ?? false,
      )
      .then(setList, () => setFailed(true));
  };

  // Focus the version on screen once the list is there.
  useEffect(() => {
    if (!open || !list) return;
    const items = menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]');
    const on = menu.current?.querySelector<HTMLElement>('[aria-current="true"]');
    (on ?? items?.[0])?.focus({ preventScroll: true });
  }, [open, list]);

  const choose = (v: LyricsVersionInfo) => {
    showFlash("loading version…");
    state.choose(v.version).then((outcome) => {
      if (outcome === "shown") showFlash(null);
      else if (outcome === "failed") showFlash("couldn't load that version", 2400);
    });
  };

  const current = ly.version?.fingerprint;
  return (
    <>
      {flash && (
        <div className="lyrics-sync-flash" role="status">
          {flash}
        </div>
      )}
      <button
        ref={trigger}
        type="button"
        className={`lyrics-caption lyr-ver__caption ${plain ? "lyrics-caption--plain" : "lyr-ver__caption--quiet"} ${
          open ? "lyr-ver__caption--open" : ""
        }`}
        aria-haspopup="menu"
        aria-expanded={open}
        title="Choose the lyrics version"
        onClick={() => {
          if (open) return close();
          setAnchor(anchorOf(trigger.current));
          setOpen(true);
          // Asked once per track while it is on screen: a pick keeps this
          // component (and the list) mounted.
          if (!list) load();
        }}
      >
        {captionText(ly, plain)}
      </button>
      {open &&
        anchor &&
        createPortal(
          <>
            {/* Click-away catch layer: the dismissing click goes no further. */}
            <div
              className="lyr-ver__catch"
              onClick={(e) => {
                e.stopPropagation();
                close();
              }}
            />
            <div
              ref={menu}
              role="menu"
              aria-label="Lyrics versions"
              className="lyr-ver__menu"
              style={anchor}
              onKeyDown={menuKeyHandler}
            >
              <div className="lyr-ver__head">Lyrics versions</div>
              {!list && !failed && <div className="lyr-ver__note">Finding versions…</div>}
              {failed && (
                <div className="lyr-ver__note">
                  The lyrics services couldn't be reached.{" "}
                  <button type="button" className="lyr-ver__retry" onClick={load}>
                    Retry
                  </button>
                </div>
              )}
              {list?.length === 0 && <div className="lyr-ver__note">No versions found</div>}
              {list?.map((v, i) => {
                const on = v.version.fingerprint === current;
                return (
                  <button
                    key={`${v.version.provider}:${v.version.id}`}
                    type="button"
                    role="menuitem"
                    aria-current={on ? "true" : undefined}
                    className={`lyr-ver__item ${on ? "lyr-ver__item--on" : ""}`}
                    onClick={() => {
                      close();
                      if (!on) choose(v);
                    }}
                  >
                    <span className="lyr-ver__name">{providerName(v.version.provider)}</span>
                    <span className="lyr-ver__kind">{KIND[v.granularity]}</span>
                    <span className="lyr-ver__fit">{fitLabel(v.duration_delta_s)}</span>
                    <span className="lyr-ver__tags">
                      {i === 0 && <span className="lyr-ver__tag">best match</span>}
                      {!v.text_ok && <span className="lyr-ver__tag lyr-ver__tag--warn">other edit?</span>}
                    </span>
                  </button>
                );
              })}
            </div>
          </>,
          document.body,
        )}
    </>
  );
}
