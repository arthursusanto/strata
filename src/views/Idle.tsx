// Idle — nothing playing. The app's own album-derived backdrop shows
// through; "Where to?" offers the DJ tile (a playlist tile whose play action
// happens to call api.playDj()) and an Open Library tile.

import { LibraryIcon, PlayIcon } from "../components/icons";
import { startContent } from "../ui/actions";
import { useUi } from "../ui/store";
import { warmOn } from "./SpotifyView";
import "./idle.css";

export function IdleScene({ deviceName }: { deviceName: string }) {
  const openOverlay = useUi((s) => s.openOverlay);
  return (
    <div className="idle">
      <div className="idle__content">
        <div className="idle__eyebrow">NOTHING PLAYING</div>
        <div className="idle__title">Where to?</div>
        <div className="idle__tiles">
          <button className="idle-tile idle-tile--dj" onClick={() => startContent.dj()}>
            <div className="dj-art">
              <div className="dj-art__label">DJ</div>
            </div>
            <div className="idle-tile__row">
              <div>
                <div className="idle-tile__name">DJ</div>
                <div className="idle-tile__sub">Made for you</div>
              </div>
              <div className="idle-tile__play">
                <PlayIcon size={13} color="var(--acc-ink)" />
              </div>
            </div>
          </button>
          <button
            className="idle-tile"
            // As the top bar's Library: Spotify's own, else Strata's.
            onClick={() => openOverlay({ kind: "spotify", page: { kind: "library" } })}
            {...warmOn({ kind: "library" })}
          >
            <div className="idle-tile__art idle-tile__art--library">
              <LibraryIcon size={30} color="rgba(174,228,255,.8)" strokeWidth={1.6} />
            </div>
            <div className="idle-tile__row">
              <div>
                <div className="idle-tile__name">Open Library</div>
                <div className="idle-tile__sub">Playlists · Liked Songs</div>
              </div>
            </div>
          </button>
        </div>
        <div className="idle__status">
          <span className="dot" style={{ background: "var(--ok)" }} />
          Spotify ready on {deviceName}
        </div>
      </div>
    </div>
  );
}
