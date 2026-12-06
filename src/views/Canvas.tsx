import { Fragment, useEffect, useMemo, useState, type ReactNode } from "react";
import { api } from "../lib/api";
import { imageUrl } from "../lib/format";
import { usePlayer, usePlayerStore } from "../lib/player";
import { DJ_CONTEXT } from "../lib/playerMath";
import type { Artist, Device, Track } from "../lib/types";
import { Cover } from "../components/Cover";
import { Spinner } from "../components/Spinner";
import { applyPaletteFromCover, usePalette } from "../ui/palette";
import { useLyrics } from "../ui/lyrics";
import { useUi } from "../ui/store";
import { ensureSpotify } from "../ui/actions";
import { getPremium, getSpotify, showSpotify, useConnect, type ConnectFailure } from "../ui/connect";
import { loadLastPlayed, playLastPlayed } from "../ui/lastPlayed";
import { isWebPlayer, pickReviveDevice } from "../ui/startDeviceMath";
import { LyricsPane } from "./LyricsPane";
import { PeekDrawer } from "./PeekDrawer";
import { useSpotifyPreload, warmOn } from "./SpotifyView";
import { Transport } from "./Transport";
import { IdleScene } from "./Idle";
import "./canvas.css";

export function Canvas() {
  const p = usePlayer();
  const gotFirstSnapshot = usePlayerStore((s) => s.serverAt > 0);
  const lyricsSetting = useUi((s) => s.lyricsOn && s.lyricsNetwork);
  const peekOpen = useUi((s) => s.peekOpen);
  const attempting = useConnect((s) => s.attempting);
  const failure = useConnect((s) => s.failure);

  const lastPlayed = useMemo(
    () => (!p.hasPlayback ? loadLastPlayed() : null),
    [gotFirstSnapshot, p.hasPlayback],
  );
  const effTrack = p.track ?? lastPlayed?.track ?? null;
  // A podcast episode has no lyrics: it gets the lyrics-off layout.
  const lyricsOn = lyricsSetting && !effTrack?.uri.startsWith("spotify:episode:");

  // 640px: this URL feeds the hero art (302px+ at hidpi) and the portrait
  // panel.
  const coverUrl = imageUrl(effTrack?.album?.images, 640);
  useEffect(() => {
    applyPaletteFromCover(coverUrl);
  }, [coverUrl]);

  const lyricsState = useLyrics(effTrack);
  useSpotifyPreload(effTrack, lyricsState.status === "ready");
  const portrait = usePalette((s) => s.coverUrl === coverUrl && s.coverPortrait);

  const devices = useDevices(gotFirstSnapshot && !p.hasPlayback, attempting);

  // Held until a fresh track arrives or a timeout: short until Spotify
  // reports the DJ's context (the DJ may not start at all), long once it has.
  const djPending = useUi((s) => s.djPending);
  const setDjPending = useUi((s) => s.setDjPending);
  const trackUri = p.track?.uri ?? null;
  const djStarted = p.contextUri === DJ_CONTEXT;
  useEffect(() => {
    if (!djPending) return;
    if (trackUri && trackUri !== djPending.fromUri) {
      setDjPending(null);
      return;
    }
    // Deadline measured from click time, so effect re-runs can't extend it.
    const deadline = djPending.at + (djStarted ? 30_000 : 8_000);
    const t = setTimeout(() => setDjPending(null), Math.max(0, deadline - Date.now()));
    return () => clearTimeout(t);
  }, [djPending, trackUri, djStarted, setDjPending]);

  const offline = gotFirstSnapshot && !p.authorized;

  const statusPill = (noDevice: boolean) =>
    offline ? (
      <OfflinePill />
    ) : attempting ? (
      <ConnectingPill />
    ) : failure ? (
      <ConnectPill failure={failure} />
    ) : noDevice ? (
      <ConnectPill failure={null} />
    ) : null;

  if (djPending) {
    return (
      <div className="canvas">
        <DjArt deviceName={p.device?.name ?? null} cueing />
        <PeekDrawer />
        <Transport disabled={false} />
        {statusPill(false)}
      </div>
    );
  }

  if (!lastPlayed && (!gotFirstSnapshot || (!p.hasPlayback && devices === null))) {
    return (
      <div className="canvas">
        <SkeletonCanvas />
        {statusPill(false)}
      </div>
    );
  }

  if (!p.hasPlayback && lastPlayed) {
    const noDevice = devices !== null && devices.every(isWebPlayer);
    const deviceName = pickReviveDevice(devices ?? [], lastPlayed.deviceId)?.name ?? null;
    const track = lastPlayed.track;
    return (
      <div className="canvas">
        {!lyricsOn ? (
          <RestHero track={track} deviceName={deviceName} />
        ) : (
          <>
            {portrait ? (
              <PortraitArt track={track} deviceName={deviceName} coverUrl={coverUrl} />
            ) : (
              <SquareArt track={track} deviceName={deviceName} />
            )}
            <LyricsPane
              track={track}
              state={lyricsState}
              portrait={portrait}
              dimmed={peekOpen}
              frozenPositionMs={lastPlayed.progressMs}
              onSeek={(ms) => playLastPlayed(lastPlayed, ms)}
            />
          </>
        )}
        <PeekDrawer />
        {/* Never disabled here: the play button must be able to revive the
            session. */}
        <Transport
          disabled={false}
          cached={{
            positionMs: lastPlayed.progressMs,
            durationMs: track.duration_ms,
            onPlay: () => playLastPlayed(lastPlayed),
          }}
        />
        {statusPill(noDevice)}
      </div>
    );
  }

  if (!p.hasPlayback) {
    const ready = devices!.find((d) => d.is_active) ?? devices![0] ?? null;
    if (!ready) {
      return (
        <div className="canvas">
          <SkeletonCanvas />
          {statusPill(true)}
          <Transport disabled />
        </div>
      );
    }
    return (
      <>
        <IdleScene deviceName={ready.name} />
        {statusPill(false)}
      </>
    );
  }

  const track = p.track;
  const noDevice = !p.device;

  return (
    <div className="canvas">
      {track ? (
        !lyricsOn ? (
          <RestHero track={track} deviceName={p.device?.name ?? null} />
        ) : portrait ? (
          <PortraitArt track={track} deviceName={p.device?.name ?? null} coverUrl={coverUrl} />
        ) : (
          <SquareArt track={track} deviceName={p.device?.name ?? null} />
        )
      ) : p.contextUri === DJ_CONTEXT ? (
        <DjArt deviceName={p.device?.name ?? null} cueing={p.isPlaying} />
      ) : (
        <UnnamedArt deviceName={p.device?.name ?? null} />
      )}
      {track && lyricsOn && (
        <LyricsPane track={track} state={lyricsState} portrait={portrait} dimmed={peekOpen} />
      )}
      <PeekDrawer />
      <Transport disabled={noDevice} />
      {statusPill(noDevice)}
    </div>
  );
}

function DjArt({ deviceName, cueing }: { deviceName: string | null; cueing: boolean }) {
  return (
    <div className="art-col">
      <div className="art-col__cover">
        <div className="dj-art" style={{ width: "100%", height: "100%", borderRadius: ui(12) }}>
          <div className="dj-art__label">DJ</div>
        </div>
      </div>
      <div className="eyebrow art-col__eyebrow">NOW PLAYING</div>
      <div className="art-col__title">DJ</div>
      <div className="art-col__meta">{cueing ? "Cueing up what's next…" : "Paused between songs"}</div>
      <DeviceLine deviceName={deviceName} />
    </div>
  );
}

/** Spotify names no track for what plays: seen while playback moves between
 *  devices. */
function UnnamedArt({ deviceName }: { deviceName: string | null }) {
  return (
    <div className="art-col">
      <div className="art-col__cover art-col__cover--unnamed" />
      <div className="eyebrow art-col__eyebrow">NOW PLAYING</div>
      <div className="art-col__title">Playing</div>
      <div className="art-col__meta">Spotify hasn't named the track</div>
      <DeviceLine deviceName={deviceName} />
    </div>
  );
}

function openTrackAlbum(track: Track) {
  const album = track.album;
  if (!album?.id) return;
  useUi.getState().openOverlay({
    kind: "spotify",
    page: { kind: "album", id: album.id, name: album.name },
  });
}

function openArtistView(artist: Artist) {
  if (!artist.id) return;
  useUi.getState().openOverlay({
    kind: "spotify",
    page: { kind: "artist", id: artist.id, name: artist.name },
  });
}

function TrackInfo({ track, deviceName, titleClass }: {
  track: Track;
  deviceName: string | null;
  titleClass: string;
}) {
  const albumId = track.album?.id;
  const albumWarm = albumId ? warmOn({ kind: "album", id: albumId }) : undefined;
  return (
    <>
      <LineLink
        className={titleClass}
        enabled={!!albumId}
        title="Go to album"
        onClick={() => openTrackAlbum(track)}
        warm={albumWarm}
      >
        {track.name}
      </LineLink>
      {track.album && (
        <LineLink
          className="np-line"
          enabled={!!albumId}
          title="Go to album"
          onClick={() => openTrackAlbum(track)}
          warm={albumWarm}
        >
          {track.album.name}
        </LineLink>
      )}
      <div className="np-line np-line--artist">
        {track.artists.map((a, i) => (
          <Fragment key={i}>
            {i > 0 && ", "}
            {a.id ? (
              <button
                type="button"
                className="meta-link"
                title="Open artist page"
                onClick={() => openArtistView(a)}
                {...warmOn({ kind: "artist", id: a.id })}
              >
                {a.name}
              </button>
            ) : (
              a.name
            )}
          </Fragment>
        ))}
      </div>
      <DeviceLine deviceName={deviceName} />
    </>
  );
}

function LineLink(props: {
  className: string;
  enabled: boolean;
  title: string;
  onClick: () => void;
  warm?: ReturnType<typeof warmOn>;
  children: ReactNode;
}) {
  return props.enabled ? (
    <button
      type="button"
      className={`${props.className} np-link`}
      title={props.title}
      onClick={props.onClick}
      {...props.warm}
    >
      {props.children}
    </button>
  ) : (
    <div className={props.className}>{props.children}</div>
  );
}

function RestHero({ track, deviceName }: { track: Track; deviceName: string | null }) {
  return (
    <div className="rest-hero">
      <div className="rest-hero__cover">
        <Cover
          images={track.album?.images}
          name={track.album?.name ?? track.name}
          radius={14}
          imgPx={640}
        />
      </div>
      <div className="rest-hero__info">
        <TrackInfo track={track} deviceName={deviceName} titleClass="rest-hero__title" />
      </div>
    </div>
  );
}

function SquareArt({ track, deviceName }: { track: Track; deviceName: string | null }) {
  return (
    <div className="art-col">
      <div className="art-col__cover">
        <Cover
          images={track.album?.images}
          name={track.album?.name ?? track.name}
          radius={12}
          imgPx={640}
        />
      </div>
      <TrackInfo track={track} deviceName={deviceName} titleClass="art-col__title" />
    </div>
  );
}

function PortraitArt(props: { track: Track; deviceName: string | null; coverUrl: string | null }) {
  const { track } = props;
  return (
    <div className="art-portrait">
      {props.coverUrl ? (
        <img className="art-portrait__img" src={props.coverUrl} alt="" draggable={false} />
      ) : (
        <div className="art-portrait__img" />
      )}
      <div className="art-portrait__scrim" />
      <div className="art-portrait__info">
        <TrackInfo track={track} deviceName={props.deviceName} titleClass="art-portrait__title" />
      </div>
    </div>
  );
}

function DeviceLine({ deviceName, prefix = "" }: { deviceName: string | null; prefix?: string }) {
  return (
    <div className="device-line">
      <span className="dot" style={{ background: deviceName ? "var(--ok)" : "var(--warn)" }} />
      {deviceName ? `${prefix}${deviceName}` : "No active device"}
    </div>
  );
}

function ConnectingPill() {
  return (
    <div className="pill">
      <Spinner small />
      <span className="pill__main">Connecting to Spotify…</span>
    </div>
  );
}

function ConnectPill({ failure }: { failure: ConnectFailure | null }) {
  const handoff = useConnect((s) => s.handoff);
  const retry = () => void ensureSpotify();
  const [text, action, run] = ((): [string, string, () => void] => {
    switch (failure?.problem) {
      case undefined:
        return ["Spotify isn't connected", "Start Spotify", retry];
      case "not-installed":
        return ["Spotify isn't installed", "Get Spotify", getSpotify];
      case "signed-out":
        return handoff
          ? ["Sign in to Spotify, then", "Retry", retry]
          : ["Spotify may be signed out", "Show Spotify", () => void showSpotify()];
      case "timed-out":
        return ["Spotify hasn't come online", "Retry", retry];
      case "no-usable-device":
        return [
          "No device to play on",
          "Choose one",
          () => useUi.getState().openOverlay({ kind: "settings", section: "playback" }),
        ];
      case "premium":
        return ["Playback control needs Spotify Premium", "Get Premium", getPremium];
      case "offline":
        return ["Can't reach Spotify", "Retry", retry];
      case "error":
        return [failure.message, "Retry", retry];
    }
  })();
  return (
    <div className="pill">
      <span className="dot" style={{ background: "var(--warn)", width: 7, height: 7 }} />
      <span className="pill__main" title={failure?.message}>
        {text}
      </span>
      <button className="pill__action" onClick={run}>
        {action}
      </button>
    </div>
  );
}

function OfflinePill() {
  return (
    <div className="pill">
      <span className="dot" style={{ background: "var(--warn)", width: 7, height: 7 }} />
      <span className="pill__main">Can't reach Spotify — reconnecting…</span>
    </div>
  );
}

const ui = (px: number) => `calc(${px}px * var(--ui))`;

export function SkeletonCanvas() {
  return (
    <div className="skeleton">
      <div className="skeleton__left">
        <div className="shimmer" style={{ width: "var(--art)", height: "var(--art)", borderRadius: ui(12) }} />
        <div className="shimmer" style={{ width: ui(210), height: ui(22), marginTop: ui(30) }} />
        <div className="shimmer" style={{ width: ui(150), height: ui(13), marginTop: ui(12) }} />
      </div>
      <div className="skeleton__right">
        <div className="shimmer shimmer--soft" style={{ width: "70%", height: ui(15) }} />
        <div className="shimmer shimmer--soft" style={{ width: "58%", height: ui(15) }} />
        <div className="shimmer shimmer--soft" style={{ width: "76%", height: ui(15) }} />
        <div className="shimmer shimmer--soft" style={{ width: "50%", height: ui(15) }} />
      </div>
    </div>
  );
}

function useDevices(active: boolean, attempting: boolean): Device[] | null {
  const [devices, setDevices] = useState<Device[] | null>(null);
  useEffect(() => {
    if (!active) {
      setDevices(null);
      return;
    }
    let stop = false;
    const load = () =>
      api.getDevices().then(
        (d) => {
          if (!stop) setDevices(d);
        },
        () => {
          if (!stop) setDevices([]);
        },
      );
    load();
    const t = setInterval(load, 10_000);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [active, attempting]);
  return devices;
}
