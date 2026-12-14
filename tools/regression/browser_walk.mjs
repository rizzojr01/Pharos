/**
 * Automated browser regression walk: one command, no clicking.
 *
 * Why: the flag-off regression walk (harness.js + compare.mjs) used to be
 * driven by hand in Chrome: start the dev server and serve.mjs, paste the
 * harness into the console, reload, click Navigate, run the track, post the
 * result, compare. That cost minutes per task. This script does the same
 * steps with Playwright driving the installed Google Chrome (the browser the
 * CP0 baseline was recorded in), in a fresh profile every run, so no
 * leftover localStorage / IndexedDB can leak between runs.
 *
 * Steps: start Vite on a private port -> open the app -> eval harness.js and
 * prepare(reference trip) [+ test mode on] -> reload -> eval harness again,
 * install() -> click Navigate (a real, trusted click: AudioContext needs a
 * user gesture; Start is clicked too if navigation did not auto-start) ->
 * run(track) -> write runs/<out>.json -> compare with the baseline.
 *
 * With --test-mode, the walk runs with test mode ON (the web fallback: no
 * native logger, Capacitor Filesystem on IndexedDB) and the recorded session
 * is copied to runs/<out>/PharosTestLogs/ and checked with check_session.mjs.
 * In Phase 1 the cues must still be identical to the baseline.
 *
 * Usage (from app/):  npm run regression [-- --test-mode] [-- --out NAME]
 *   node tools/regression/browser_walk.mjs [--out NAME] [--test-mode]
 *        [--baseline baseline_cp0.json] [--track reference_track.json]
 *        [--trip reference_trip.json] [--headed] [--no-compare] [--stacks] [--offline]
 *        [--strategy <id>] [--no-shadow] [--gap MS]
 *        [--click <fixIdx>:<button label>]...
 * Exit code 0 = IDENTICAL (and session check PASS with --test-mode).
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, "../../app");
const require = createRequire(path.join(appDir, "package.json"));
const { chromium } = require("playwright");

const argv = process.argv.slice(2);
const flag = (k) => argv.includes(`--${k}`);
const opt = (k, d) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : d;
};
// --strategy ID / --no-shadow (T2.2): test-mode GPS strategy settings,
// saved before the reload like the test flag. --strategy implies --test-mode.
const strategy = opt("strategy", null);
const noShadow = flag("no-shadow");
const testMode = flag("test-mode") || strategy != null;
const offline = process.argv.includes("--offline");
const out = opt("out", testMode ? "browser_testmode" : "browser_flagoff");
const baseline = path.resolve(here, opt("baseline", "baseline_cp0.json"));
const trackPath = path.resolve(here, opt("track", "reference_track.json"));
// --click <fixIdx>:<button label> (repeatable): press an on-screen button
// after that fix, e.g. --click "120:Mark corner" (T1.8). Adds cues, so use
// it with --no-compare.
const clicks = {};
process.argv.forEach((a, i) => {
  if (a !== "--click") return;
  const m = /^(\d+):(.+)$/.exec(process.argv[i + 1] ?? "");
  if (!m) throw new Error(`bad --click ${process.argv[i + 1]} (want <fixIdx>:<label>)`);
  (clicks[m[1]] ??= []).push(m[2]);
});
const tripPath = path.resolve(here, opt("trip", "reference_trip.json"));
// --gap MS: wall time between fixes (default 40). Each fix is 1 s of walk
// time, so a server reply that takes ~1 s lands ~25 fixes late at 40 ms;
// the sample walk uses ~250 so re-routes arrive about when they would live.
const gapMs = Number(opt("gap", "40"));
const runs = path.join(here, "runs");
fs.mkdirSync(runs, { recursive: true });

const log = (m) => console.log(`[browser_walk ${new Date().toTimeString().slice(0, 8)}] ${m}`);

/** A free localhost port (never the user's own dev server on 5173). */
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });
}

async function startVite(port) {
  const vite = spawn(
    path.join(appDir, "node_modules/.bin/vite"),
    ["--port", String(port), "--strictPort", "--host", "127.0.0.1"],
    { cwd: appDir, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, BROWSER: "none" } },
  );
  let outText = "";
  vite.stdout.on("data", (d) => { outText += d; });
  vite.stderr.on("data", (d) => { outText += d; });
  const url = `http://127.0.0.1:${port}/`;
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(url);
      if (r.ok) return { vite, url };
    } catch { /* not up yet */ }
    if (vite.exitCode != null) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  vite.kill();
  throw new Error(`vite did not start:\n${outText}`);
}

const harness = fs.readFileSync(path.join(here, "harness.js"), "utf8");
const tripJson = fs.readFileSync(tripPath, "utf8");
const track = JSON.parse(fs.readFileSync(trackPath, "utf8"));

const port = await freePort();
log(`starting vite on ${port}`);
const { vite, url } = await startVite(port);
let browser;
let code = 1;
try {
  browser = await chromium.launch({ channel: "chrome", headless: !flag("headed") });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  // --offline: only our own Vite server is reachable, for a walk that must
  // not depend on servers. Blocked requests fail like no signal does, so a
  // re-route is logged as failed. Default: the network, as the app uses it.
  const blocked = new Map();
  if (offline) await ctx.route("**/*", (route) => {
    const u = new URL(route.request().url());
    if (["localhost", "127.0.0.1", "[::1]"].includes(u.hostname) || u.protocol === "data:" || u.protocol === "blob:") {
      return route.continue();
    }
    blocked.set(u.hostname, (blocked.get(u.hostname) ?? 0) + 1);
    return route.abort("internetdisconnected");
  });
  const page = await ctx.newPage();
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(flag("stacks") ? String(e.stack ?? e) : String(e)));

  await page.goto(url);
  await page.evaluate(async ({ harness, tripJson, testMode, strategy, noShadow }) => {
    if (testMode) localStorage.setItem("pharos.testMode", "1");
    if (strategy) localStorage.setItem("pharos.test.strategy", strategy);
    if (noShadow) localStorage.setItem("pharos.test.shadow", "0");
    (0, eval)(harness);
    await window.__ph.prepare(tripJson);
  }, { harness, tripJson, testMode, strategy, noShadow });
  await page.reload();
  await page.evaluate((harness) => {
    (0, eval)(harness);
    window.__ph.install();
  }, harness);

  await page.getByRole("button", { name: "Navigate", exact: true }).click();
  const watching = () => page.evaluate(() => window.__ph.state.watchers.size);
  for (let i = 0; i < 40 && (await watching()) === 0; i++) await page.waitForTimeout(250);
  if ((await watching()) === 0) {
    log("no auto-start; clicking Start");
    await page.getByRole("button", { name: /^(Start|Resume)/ }).first().click();
    for (let i = 0; i < 40 && (await watching()) === 0; i++) await page.waitForTimeout(250);
  }
  const w = await watching();
  if (w !== 1) throw new Error(`expected 1 geolocation watcher, found ${w}`);

  log(`navigation running${testMode ? " (test mode ON)" : ""}; playing ${track.length} fixes`);
  const res = await page.evaluate(([t, c, gap]) => window.__ph.run(t, gap, c), [track, clicks, gapMs]);
  for (const c of res.clicks ?? []) log(`click fix ${c.fix} "${c.label}": ${c.ok ? "pressed" : "NOT FOUND"}`);
  const clicksOk = (res.clicks ?? []).every((c) => c.ok);
  const resPath = path.join(runs, `${out}.json`);
  fs.writeFileSync(resPath, JSON.stringify(res));
  log(`${res.cues.length} cues -> ${path.relative(process.cwd(), resPath)}`);

  let ok = clicksOk;
  if (!flag("no-compare")) {
    const cmp = spawnSync("node", [path.join(here, "compare.mjs"), baseline, resPath], { encoding: "utf8" });
    process.stdout.write(cmp.stdout);
    ok = ok && cmp.status === 0;
  }

  if (testMode) {
    // Let the session's end record and summary.json land (stop() on arrival).
    await page.waitForTimeout(1500);
    const files = await page.evaluate(async () => {
      const FS = window.Capacitor?.Plugins?.Filesystem;
      if (!FS) return null;
      const o = {};
      let root;
      try {
        root = await FS.readdir({ path: "PharosTestLogs", directory: "DOCUMENTS" });
      } catch {
        return o;
      }
      for (const d of root.files) {
        if (d.type !== "directory") continue;
        const sub = await FS.readdir({ path: `PharosTestLogs/${d.name}`, directory: "DOCUMENTS" });
        for (const f of sub.files) {
          if (f.type !== "file") continue;
          const r = await FS.readFile({
            path: `PharosTestLogs/${d.name}/${f.name}`, directory: "DOCUMENTS", encoding: "utf8",
          });
          o[`${d.name}/${f.name}`] = r.data;
        }
      }
      return o;
    });
    const sessDir = path.join(runs, out);
    fs.rmSync(sessDir, { recursive: true, force: true });
    for (const [k, v] of Object.entries(files ?? {})) {
      const p = path.join(sessDir, "PharosTestLogs", k);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, v);
    }
    log(`session files: ${Object.keys(files ?? {}).length} -> ${path.relative(process.cwd(), sessDir)}`);
    const chk = spawnSync("node", [path.join(here, "check_session.mjs"), sessDir, "--reason", "arrived", "--cues", resPath,
      ...["--marks", "--undone"].flatMap((k) => (opt(k.slice(2), null) != null ? [k, opt(k.slice(2), null)] : []))], {
      encoding: "utf8",
    });
    process.stdout.write(chk.stdout);
    ok = ok && chk.status === 0;
  }
  // Page errors are reported, not failed on: the comparison is the gate.
  // A clean walk has none. --stacks prints where each comes from.
  if (blocked.size) log(`blocked external requests: ${[...blocked].map(([h, n]) => `${h} x${n}`).join(", ")}`);
  if (pageErrors.length) {
    const byMsg = new Map();
    for (const e of pageErrors) byMsg.set(e, (byMsg.get(e) ?? 0) + 1);
    log(`page errors: ${pageErrors.length}`);
    for (const [m, n] of byMsg) console.log(`  ${n}x ${m.split("\n").slice(0, 3).join(" | ")}`);
  }
  code = ok ? 0 : 1;
} catch (e) {
  console.error(e);
  code = 1;
} finally {
  await browser?.close();
  vite.kill();
}
process.exit(code);
