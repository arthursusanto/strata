// The embedded Spotify page rounds its own corners (its webview is a native
// rectangle with a transparent background), so the radius it clips to must be
// the frame's: one number written in two languages. Drift shows as a sliver
// of page past the frame's curve, or of the page card inside the page's.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

test("the page rounds itself to the frame's page radius", () => {
  const css = /--sp-page-r:\s*(\d+(?:\.\d+)?)px/.exec(read("../src/views/spotify-view.css"));
  const js = /body\.st-pass \{\s*border-radius:\s*(\d+(?:\.\d+)?)px !important;\s*-webkit-mask-image/.exec(
    read("../src-tauri/src/spotify_view.js"),
  );
  assert.ok(css, "--sp-page-r not found in spotify-view.css");
  assert.ok(js, "the page's rounded mask not found in spotify_view.js");
  assert.equal(js[1], css[1]);
});
