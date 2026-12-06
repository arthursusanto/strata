// Browser smoke/regression runner: the real React app in isolated Chromium
// with synthetic Tauri IPC (tests/browser/fixture.tsx). No live Spotify calls;
// every non-loopback request is blocked.
//
//   npm run smoke                      all cases, both geometries
//   npm run smoke -- --only peek       cases whose file name contains "peek"
//   npm run smoke -- --geometry 1920   one geometry
//   npm run smoke -- --headed          watch it run
//   npm run smoke -- --gpu             render on the GPU (D3D11, as WebView2
//                                      does) instead of in software: ~60
//                                      frames/s instead of ~20 on the canvas
//   npm run smoke -- --dir perf        the measurement cases (tests/browser/perf)
//
// Each file in tests/browser/cases/*.mjs exports `default async (ctx) => {}`
// and runs in a FRESH browser context (clean localStorage) per geometry.
// Throw (or use ctx.assert) to fail. Screenshots land in tests/browser/out/.
import assert from "node:assert/strict";
import { readdir, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve, dirname, basename } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createServer } from "vite";
import { chromium } from "playwright";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..", "..");
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};
const only = flag("--only");
const geometryFilter = flag("--geometry");
const headed = args.includes("--headed");
const gpu = args.includes("--gpu");
const casesDir = resolve(here, flag("--dir") ?? "cases");
const output = resolve(flag("--out") ?? resolve(here, "out"));
await mkdir(output, { recursive: true });

export const GEOMETRIES = [
  { name: "1920x1080", width: 1920, height: 1080, dpr: 1 },
  // Arthur's 2560x1400 monitor at 150%: CSS viewport 1707x933, DPR 1.5.
  { name: "2560x1400-at-150", width: 1707, height: 933, dpr: 1.5 },
];

const fixture = (await readFile(resolve(here, "fixture.tsx"), "utf8")).replaceAll('"../../src/', '"/src/');
// Preferred port; a parallel run (another checkout) just takes the next free one.
const server = await createServer({
  root,
  logLevel: "error",
  server: { host: "127.0.0.1", port: 1431, strictPort: false, open: false },
  plugins: [
    {
      name: "offline-smoke-fixture",
      enforce: "pre",
      transform(code, id) {
        if (id.replaceAll("\\", "/").endsWith("/src/main.tsx")) return fixture;
      },
    },
  ],
});

const caseFiles = (await readdir(casesDir))
  .filter((f) => f.endsWith(".mjs") && (!only || f.includes(only)))
  .sort();
if (caseFiles.length === 0) {
  console.error(`no cases match ${only ?? "*"}`);
  process.exit(2);
}

const browser = await chromium.launch({
  headless: !headed,
  args: gpu ? ["--use-angle=d3d11", "--enable-gpu-rasterization", "--ignore-gpu-blocklist"] : [],
});
const failures = [];
let passed = 0;
try {
  await server.listen();
  const origin = server.resolvedUrls.local[0].replace(/\/$/, "");
  for (const geometry of GEOMETRIES) {
    if (geometryFilter && !geometry.name.includes(geometryFilter)) continue;
    for (const file of caseFiles) {
      const caseName = basename(file, ".mjs");
      const mod = await import(pathToFileURL(resolve(casesDir, file)).href);
      const context = await browser.newContext({
        viewport: { width: geometry.width, height: geometry.height },
        deviceScaleFactor: geometry.dpr,
        // Arthur's machines run with OS animations off; the app must work here.
        reducedMotion: "reduce",
      });
      await context.route("**/*", (route) => {
        const url = new URL(route.request().url());
        return url.hostname === "127.0.0.1" ? route.continue() : route.abort();
      });
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      const pageErrors = [];
      page.on("pageerror", (e) => pageErrors.push(e.message));
      const ctx = {
        page,
        geometry,
        assert,
        /** Navigate to the app and wait for the now-playing canvas. */
        boot: async () => {
          await page.goto(origin);
          await page.locator(".np-line--artist").waitFor();
          await page.evaluate(() => document.fonts.ready);
        },
        /** Screenshot into the output dir; `options` = Playwright's (e.g. a `clip`). */
        shot: async (name, options = {}) => {
          await page.waitForTimeout(150);
          return page.screenshot({ ...options, path: resolve(output, `${geometry.name}-${caseName}-${name}.png`) });
        },
        /** Write a PNG the case made itself (a crop, a diff) beside the screenshots. */
        save: (name, png) => writeFile(resolve(output, `${geometry.name}-${caseName}-${name}.png`), png),
        calls: (cmd) => page.evaluate((cmd) => window.audit.calls.filter((c) => c.cmd === cmd), cmd),
        clearCalls: () => page.evaluate(() => { window.audit.calls.length = 0; }),
        open: (overlay) => page.evaluate((o) => window.audit.ui.getState().openOverlay(typeof o === "string" ? { kind: o } : o), overlay),
        close: () => page.evaluate(() => window.audit.ui.getState().closeOverlay()),
        snapshot: (patch) => page.evaluate((p) => window.audit.snapshot(p), patch),
        /** Patch fixture knobs: { fail: {cmd: true}, delays: {cmd: ms} }. */
        fixture: (patch) => page.evaluate((p) => {
          Object.assign(window.audit.fail, p.fail ?? {});
          Object.assign(window.audit.delays, p.delays ?? {});
        }, patch),
        wait: (ms) => page.waitForTimeout(ms),
      };
      const label = `${geometry.name} ${caseName}`;
      try {
        if (!mod.manualBoot) await ctx.boot();
        await mod.default(ctx);
        if (pageErrors.length) throw new Error(`uncaught page errors: ${pageErrors.join(" | ")}`);
        passed++;
        console.log(`ok   ${label}`);
      } catch (e) {
        failures.push({ label, error: e });
        console.log(`FAIL ${label}\n     ${String(e?.stack ?? e).split("\n").slice(0, 6).join("\n     ")}`);
        try { await page.screenshot({ path: resolve(output, `${geometry.name}-${caseName}-FAILED.png`) }); } catch {}
      } finally {
        await context.close();
      }
    }
  }
} finally {
  await browser.close();
  await server.close();
}
console.log(`\n${passed} passed, ${failures.length} failed (screenshots: ${output})`);
process.exit(failures.length ? 1 : 0);
