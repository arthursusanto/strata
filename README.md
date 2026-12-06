> **Public snapshot.** This repository is a one-commit snapshot of a private development repository, republished from time to time.

<p align="center">
  <img src="src-tauri/icons/128x128.png" width="56" alt="" />
</p>
<h1 align="center">Strata</h1>
<p align="center"><strong>Spotify plays. Strata is what you look at.</strong></p>
<p align="center">
  A now-playing window for the Spotify desktop app on Windows: the cover, time-synced lyrics and a backdrop drawn
  from the album's colours, while Spotify keeps doing the playback underneath.
</p>
<p align="center">
  <img src="https://img.shields.io/badge/Windows-10%20%7C%2011-0078d4" alt="Windows 10 and 11" />
  <img src="https://img.shields.io/badge/Tauri-2-24c8db?logo=tauri&logoColor=fff" alt="Tauri 2" />
  <img src="https://img.shields.io/badge/Rust-stable-000?logo=rust&logoColor=fff" alt="Rust" />
  <img src="https://img.shields.io/badge/React-19-20232a?logo=react&logoColor=61dafb" alt="React 19" />
  <img src="https://img.shields.io/badge/TypeScript-5-3178c6?logo=typescript&logoColor=fff" alt="TypeScript" />
</p>

<p align="center">
  <img src="docs/media/01-now-playing.jpg" alt="The now-playing canvas: cover, title, album and artist on the left, synced lyrics on the right, transport along the bottom" />
</p>

Strata is an independent project. It is not affiliated with or endorsed by Spotify. The songs, artists and
covers in these screenshots are invented.

## Get it running

You need **Windows 10 or 11**, the **Spotify desktop app** installed, and a **Spotify Premium** account
(Spotify only lets Premium accounts be controlled from another app).

1. **Download** `Strata.exe` from the [latest release](https://github.com/arthursusanto/strata/releases/latest)
   and run it. It is one portable file with no installer; keep it wherever you like. The file isn't code-signed,
   so Windows SmartScreen may stop it the first time: choose **More info**, then **Run anyway**.
2. **Create your own Spotify app.** Strata's first screen walks you through this with the link and the address
   to copy. By hand it is:
   - In the [Spotify Developer Dashboard](https://developer.spotify.com/dashboard), log in with the account you
     listen with and choose **Create app**. Any name and description work.
   - Under **Redirect URIs** add exactly `http://127.0.0.1:8888/callback`.
   - Under **Which API/SDKs are you planning to use?** tick **Web API**, then **Save**.
   - Open the app's **Settings**, copy its **Client ID** (not the Client secret) and paste it into Strata.
3. **Sign in.** Strata opens Spotify's sign-in page in your browser and takes it from there.
4. **Play something.** If Spotify isn't running, Strata starts it in the background and closes it again when
   you close Strata.

Each person needs their own Spotify app because new apps are in Spotify's development mode: only the app's
owner and up to five accounts the owner adds under **User Management** can sign in, and anyone else gets an
error that the connection page explains.

| Key | Does |
|---|---|
| `Space` | Play or pause |
| `←` `→` | Seek 10 s back or forward |
| `Ctrl` + `←` `→` | Previous or next track |
| `Ctrl` + `K` | Search |
| `Esc`, mouse back button | Close whatever is on top |

## What it does

| | |
|---|---|
| <img src="docs/media/02-lyrics.jpg" alt="A lyric line filling in word by word" /> | **Lyrics that keep time.** Each word fills as it is sung when word timing exists, otherwise the line lights up. Click a line to jump to it. If a song runs early or late, `Ctrl`+scroll nudges it by 0.1 s or `Ctrl`+click the line you are hearing; the fix is remembered for that track. |
| <img src="docs/media/05-portrait.jpg" alt="A tall cover filling the left edge of the window" /> | **A canvas from the cover.** The backdrop takes its colours from the album art and moves with the sound coming out of your PC. Tall covers get the whole left edge; with lyrics off, the cover and song rest on their own. |
| <img src="docs/media/03-peek.jpg" alt="The peek drawer listing the current playlist beside the lyrics" /> | **Peek, queue and Spotify's pages.** A drawer on the right lists the playlist you are in without leaving the song, and a queue panel shows what is up next. Albums, artists, playlists, search and Your Library open in a panel within the window; they are Spotify's own pages, so they look and behave the way you know. |
| <img src="docs/media/04-idle.jpg" alt="The idle scene with a DJ tile and a library tile" /> | **Somewhere to start.** With nothing playing, Strata offers Spotify's DJ and your library. After a long pause or a restart it keeps your last song on screen, and Play picks it up again. |
| <img src="docs/media/06-settings.jpg" alt="The lyrics page of the settings panel" /> | **Settings that say what they do.** Lyrics on or off, word by word or line by line, whether lyrics are fetched online and what that sends, the backdrop's style, and which device plays. |

## Under the hood

- **Spotify does the playing.** Strata never touches the audio. It drives the desktop app through the Web API's
  Connect endpoints, so lossless output and Spotify's own settings stay exactly as they are.
- **Instant controls over a slow poll.** A press shows on screen at once and is held until Spotify confirms it.
  The Rust core polls `GET /me/player` every second after a change, easing to five while a track plays on, and
  Windows' media controls wake that poll when you pause or skip somewhere else (a media key, Spotify's own
  window).
- **A Spotify that can't outlive Strata.** When no Spotify is running, Strata starts the desktop app hidden
  inside a Windows job object, so closing Strata always closes it. Settings › Playback › Spotify app shows that
  window when you need Spotify's own settings.
- **Spotify's pages are Spotify's.** The page panel is the desktop client's own window, placed inside Strata's
  and cropped to its main view through the client's local DevTools port. If Spotify was already running when
  Strata started, the panel shows `open.spotify.com` in a web view instead.
- **Two lyric sources.** Word timings come from Musixmatch when it has them, line timings or plain text from
  LRCLIB otherwise. Candidates are scored against the track's title, artist, length and explicit flag, and a
  version you picked or calibrated is kept.
- **Nothing secret on disk.** Sign-in is OAuth with PKCE through your browser, with no client secret. Tokens and
  the Client ID live in Windows Credential Manager.
- **Tested without Spotify.** Unit tests cover the playback and lyric maths; a Playwright suite renders the real
  UI against a synthetic Spotify at two window sizes; the Rust core has its own tests for the poll, the OAuth
  flow and the Spotify models.

## Building from source

You need [Node.js](https://nodejs.org) 22.12 or newer, the [Rust](https://rustup.rs) stable toolchain, and
Visual Studio Build Tools with the **Desktop development with C++** workload. The WebView2 runtime ships with
Windows 11 and most Windows 10 machines.

```bash
npm ci

npm run tauri dev          # run the app from source
npm run build:portable     # build dist-portable/Strata.exe, the same file as the release

npm test                   # frontend unit tests
npm run smoke              # browser suite; first run: npx playwright install chromium
cargo test --manifest-path src-tauri/Cargo.toml --locked
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
```

When running from source with `npm run tauri dev`, you can copy `.env.example` to `.env` and set
`STRATA_SPOTIFY_CLIENT_ID` instead of pasting the Client ID into the connection page; `.env` is git-ignored
and a release build doesn't read it.

## Privacy

Strata's own code talks to three services. There is no analytics, crash reporting or telemetry.

| Who | When | What is sent |
|---|---|---|
| **Spotify** (`accounts.spotify.com`, `api.spotify.com`) | Sign-in, every playback read and command, library and search | Your OAuth session. Scopes: `user-read-private user-read-playback-state user-modify-playback-state user-read-currently-playing playlist-read-private playlist-read-collaborative user-library-read`. |
| **Musixmatch** (`apic-appmobile.musixmatch.com`) | A track starts, its lyrics aren't cached, and **Fetch lyrics online** is on | Title, main artist and length, with an anonymous Musixmatch token that Strata obtains itself. Nothing about your Spotify account. |
| **LRCLIB** (`lrclib.net`) | The same, when Musixmatch has nothing usable | Title, main artist, album and length. No token. |

- **Settings › Lyrics › Fetch lyrics online** turns both lyric services off. With it off, no lyric request
  leaves the app.
- The Musixmatch source is **unofficial**: it uses the API host of Musixmatch's mobile app, there is no public
  word-timing API, and Musixmatch may block or change it at any time. Strata then falls back to LRCLIB.
- The two Spotify surfaces Strata embeds load what Spotify's own pages load. The web view can also reach
  Spotify's sign-in pages and, for "Continue with Google/Apple/Facebook", those providers' login pages.
- The Spotify that Strata starts listens for the Chrome DevTools protocol on a random port bound to
  `127.0.0.1`, which is how Strata shows its pages. Programs running as you on this PC can reach that port while
  it runs; web pages can't. A Spotify you started yourself has no such port.
- On this PC: tokens and the Client ID in Windows Credential Manager (service `com.strata.app`); the web view's
  profile, settings and caches (last song, lyric choices and timing fixes, per-device volume) in
  `%LOCALAPPDATA%\com.strata.app\EBWebView`; and a diagnostic log of page paths and timings in
  `%LOCALAPPDATA%\com.strata.app\logs`. Strata gives the web view's two Spotify login cookies a one-year expiry
  so that sign-in survives a restart. Logging out clears the tokens and the web view's browsing data.
- The backdrop reads the level of the Windows output mix to move with the music. No audio is stored or sent.

## Platforms

Windows only for now. Starting and hiding Spotify, showing its pages inside the window, the audio-reactive
backdrop and noticing media keys are each built on a Windows API, and the token store is wired to Windows
Credential Manager, so the Rust core doesn't compile for Linux or macOS yet. Spotify Free accounts can't be
supported on any platform: the Web API refuses to control them.

## License

[MIT](LICENSE) © 2026 Arthur Susanto. The bundled IBM Plex fonts are under the SIL Open Font License; see
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
