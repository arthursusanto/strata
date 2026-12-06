# Live checks of the desktop-client pages

These scripts drive a running debug build of Strata and its own Spotify
desktop client over the DevTools protocol, to check the Spotify page panel
(`src-tauri/src/desktop_view.{rs,js}`) on the real thing. The browser smoke
suite (`npm run smoke`) can't: it has no Spotify client.

## Running

1. Build: `npx tauri build --debug --no-bundle` (a plain `cargo build` loads
   the Vite dev server instead of the bundled UI).
2. From the PowerShell tool or a PowerShell prompt (not `powershell -File`
   from Git Bash, which hangs on the inherited pipe):
   `scripts\desktop-live\restart-dev.ps1`. It closes any Strata (the
   installed one included: one instance per app id), starts a copy of the
   debug build with its main webview on DevTools port 9222, and writes its
   Spotify's DevTools port to `port.txt`. Music that was playing is resumed
   on the new client; nothing else is ever played.
3. If Strata was closed only seconds before, Spotify's API may still list
   the old client's device and the new Strata won't start Spotify: run
   `node mainstate.mjs '(async()=>{await window.__TAURI_INTERNALS__.invoke("ensure_spotify_ready");return 1})()'`
   and put the new `--remote-debugging-port` into `port.txt`.
4. Open and close one page (or wait for the preload once a track's lyrics
   are in) so Strata connects to the client.

In Git Bash, prefix commands that pass paths like `/album/...` with
`MSYS_NO_PATHCONV=1`.

## Scripts

| Script | Checks |
|---|---|
| `measure.mjs <port> [rounds]` | Click-to-page timing: album, artist, search (Ctrl+K and button), library, and Liked Songs / a playlist from the library. `MODE=bare` clicks without a hover or held press. |
| `flows.mjs <port> [flow...]` | Escape, Ctrl+K, search typing, back/forward (posted side-button messages, Alt+arrows), a play control (stopped before Spotify sees it), resize, the "Spotify app" toggle, take-back. |
| `regress.mjs` | Spotify's dialogs, a menu left open, a row's track, a reload, a "100%" search. |
| `libflow.mjs` | The library: a click opens one page, back, a press that drags, a right-click menu, Escape; search typing latency. |
| `libfix.mjs` | The toggle leaves the user's saved sidebar layout as it was; the page already under the library opens; no Expand in the panel. |
| `dblclick.mjs` | A double-click on a library row opens it once; its second click is dropped. |
| `lsprobe.mjs`, `dstate.mjs`, `mainstate.mjs`, `searchnet.mjs` | The client's saved layout, its page state, an expression in Strata's webview, a search's network timing. |
| `children.ps1`, `move.ps1`, `xbutton.ps1`, `close-dev.ps1` | Strata's window tree; move/size Strata without focusing it; a mouse side button posted to the client; close the dev Strata. |

Some flows show the real Spotify window for a moment (the toggle) and move
or resize Strata's window. `move.ps1 -X -Y -W -H` puts it back; the dev copy
shares the installed copy's saved window state.

## Rules the scripts keep

- Nothing starts playback. Play controls are clicked with a listener that
  stops the click before Spotify's handlers; `dblclick.mjs` records and stops
  all real input at the document while it runs, and removes that after.
- The user's Spotify must end as it was: `lsprobe.mjs` shows the saved
  sidebar layout, which the panel never writes.
