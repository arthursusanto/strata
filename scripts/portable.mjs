// The portable build: `tauri build --no-bundle`, then the exe copied out of
// target/release into dist-portable/Strata.exe. Run via `npm run build:portable`.
// The exe is fully portable: secrets live in Windows Credential Manager, not
// next to the binary. It only needs the WebView2 Evergreen runtime, which
// Windows 10/11 ship by default.

import { execSync } from "node:child_process";
import { copyFileSync, mkdirSync, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

// rustc writes source paths into the binary (panic locations): without this
// a released exe names the home folder of whoever built it.
execSync("npx tauri build --no-bundle", {
  stdio: "inherit",
  env: { ...process.env, CARGO_ENCODED_RUSTFLAGS: `--remap-path-prefix=${homedir()}=~` },
});

const candidates = [
  resolve("src-tauri/target/release/Strata.exe"),
  resolve("src-tauri/target/release/strata.exe"),
];
const src = candidates.find((p) => existsSync(p));
if (!src) {
  console.error("[portable] no built exe found — did `tauri build --no-bundle` succeed?");
  process.exit(1);
}
mkdirSync("dist-portable", { recursive: true });
const dest = resolve("dist-portable/Strata.exe");
copyFileSync(src, dest);
const mb = (statSync(dest).size / 1024 / 1024).toFixed(1);
console.log(`[portable] ${dest} (${mb} MB) — single-file, drop anywhere and run.`);
