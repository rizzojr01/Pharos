/**
 * CP4 checker (plan.md): navigation stays safe with every GPS strategy
 * driving it.
 *
 * Why: CP4 is the first time a strategy other than today's snap blend steers
 * the audio and the turn cues. The safety rule (plan ground rule 5) is that
 * off-route and backtrack detection keep running on raw GPS, so under EVERY
 * strategy they must fire, and off-route on the same fix as under `raw`.
 *
 * Reads the test-mode sessions of runs named <prefix>_<track>_<strategy>
 * (made by browser_walk.mjs --strategy or sim_walk.sh --pre strategy?id=)
 * and checks, per strategy:
 *   reference   arrived; turn_now events logged (timing compared across
 *               strategies: the dropdown must change something)
 *   detour      off_route fires, and the first one on the same fix (raw
 *               position) as under `raw`; back_on_route follows
 *   doubleback  backtrack ("Returning to beacon") fires. Arrival is only
 *               reported here: the track's walker stops ~20 ft short of
 *               the end, just outside beacon 20's confirm zone, so raw GPS
 *               arrives only on noise spikes and smoothing methods can't
 *               (found at CP4; not a CP4 criterion)
 * A switch run (--switch <run>) is checked for: a strategy_change per switch,
 * the navigation position jumping no more than the distance between the two
 * strategies at that fix (+1 ft), and no beacon repeated or skipped (spoken
 * "Beacon N of M" numbers never go back or jump by more than the arrival
 * fast-forward allows, i.e. confirmed beacons strictly increase).
 *
 * Usage: node tools/regression/check_cp4.mjs --prefix bw4 [--switch runs/<name>]
 * Exits 1 on a failure.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
const prefix = opt("--prefix") ?? "bw4";
const switchRun = opt("--switch");
const STRATS = ["raw", "snap-blend", "snap-hard", "avg-n", "wavg", "kalman-cv", "along-1d"];
const fails = [];
const fail = (m) => fails.push(m);
const jsonl = (p) => fs.readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

function session(run) {
  const root = path.join(run, "PharosTestLogs");
  if (!fs.existsSync(root)) return null;
  const sid = fs.readdirSync(root).find((d) => !d.startsWith("_"));
  return sid ? jsonl(path.join(root, sid, "analysis.jsonl")) : null;
}
const R = 20_902_231, rad = Math.PI / 180;
const hav = (a, b) => {
  const dl = (b[1] - a[1]) * rad, dn = (b[0] - a[0]) * rad;
  const h = Math.sin(dl / 2) ** 2 + Math.cos(a[1] * rad) * Math.cos(b[1] * rad) * Math.sin(dn / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};
const runDir = (track, s) => path.join(here, "runs", `${prefix}_${track}_${s}`);

const table = [];
let rawFirstOff = null;
for (const s of STRATS) {
  const row = { s };
  const ref = session(runDir("reference", s));
  const det = session(runDir("detour", s));
  const dbl = session(runDir("doubleback", s));
  if (!ref || !det || !dbl) { fail(`${s}: missing run(s)`); table.push(row); continue; }
  for (const [name, an] of [["reference", ref], ["detour", det], ["doubleback", dbl]]) {
    const end = an.at(-1);
    const arrived = end?.k === "end" && end.reason === "arrived";
    if (name === "doubleback") row.dblArrived = arrived;
    else if (!arrived) fail(`${s} ${name}: did not arrive (end ${end?.reason})`);
    const sel = new Set(an.filter((r) => r.k === "fix" && r.strategies).map((r) => r.selected));
    if (sel.size !== 1 || !sel.has(s)) fail(`${s} ${name}: selected ${[...sel]} (expected ${s})`);
  }
  const turns = ref.filter((r) => r.type === "turn_now");
  row.turnNow = turns.length;
  row.turnAheadFt = turns.length ? turns.reduce((a, r) => a + (r.aheadFt ?? 0), 0) / turns.length : null;
  row.turnSig = turns.map((r) => `${r.confirmedIdx}@${Math.round(r.t / 1000)}`).join(",");
  const offs = det.filter((r) => r.type === "off_route");
  row.offRoute = offs.length;
  row.backOn = det.filter((r) => r.type === "back_on_route").length;
  if (!offs.length) fail(`${s} detour: off_route never fired (SAFETY)`);
  if (!row.backOn) fail(`${s} detour: back_on_route never fired`);
  row.firstOffRaw = offs[0]?.raw ?? null;
  row.firstOffFt = offs[0]?.offRouteFt ?? null;
  if (s === "raw") rawFirstOff = row.firstOffRaw;
  row.backtrack = dbl.filter((r) => r.type === "backtrack").length;
  if (!row.backtrack) fail(`${s} doubleback: backtrack never fired`);
  table.push(row);
}
// Off-route on the same fix as raw (safety runs on the raw position).
for (const row of table) {
  if (!rawFirstOff || !row.firstOffRaw) continue;
  const d = hav(rawFirstOff, row.firstOffRaw);
  row.offVsRawFt = d;
  if (d > 1) fail(`${row.s} detour: first off_route ${d.toFixed(1)} ft from raw's (not the same fix)`);
}
const sigs = new Set(table.map((r) => r.turnSig).filter(Boolean));
if (sigs.size < 2) fail("turn timing is identical under every strategy (the dropdown changes nothing)");

console.log("strategy     turn_now  meanAhead  off_route  back_on  offVsRaw  backtrack  dbl-arrived");
for (const r of table) {
  console.log(`${r.s.padEnd(12)} ${String(r.turnNow ?? "-").padStart(8)} ${(r.turnAheadFt?.toFixed(1) ?? "-").padStart(10)} ` +
    `${String(r.offRoute ?? "-").padStart(10)} ${String(r.backOn ?? "-").padStart(8)} ${(r.offVsRawFt?.toFixed(1) ?? "-").padStart(9)} ` +
    `${String(r.backtrack ?? "-").padStart(10)}  ${r.dblArrived ? "yes" : "no"}`);
}
console.log(`distinct turn-timing patterns across strategies: ${sigs.size}`);

if (switchRun) {
  const an = session(switchRun);
  if (!an) fail(`switch run ${switchRun}: no session`);
  else {
    const changes = an.filter((r) => r.type === "strategy_change");
    if (changes.length < 2) fail(`switch run: ${changes.length} strategy_change events (expected 2)`);
    const fixes = an.filter((r) => r.k === "fix" && r.selectedPos);
    for (const c of changes) {
      const before = [...fixes].reverse().find((f) => f.t <= c.t);
      const after = fixes.find((f) => f.t > c.t);
      if (!before || !after) { fail(`switch ${c.from}->${c.to}: no fixes around it`); continue; }
      // At the first fix after the switch: |nav jump| vs the two strategies' gap there.
      const jump = hav(before.selectedPos, after.selectedPos);
      const a = after.strategies?.[c.from], b = after.strategies?.[c.to];
      const gap = a && b ? hav([a.lon, a.lat], [b.lon, b.lat]) : null;
      const moved = hav(before.strategies?.[c.from] ? [before.strategies[c.from].lon, before.strategies[c.from].lat] : before.selectedPos,
        a ? [a.lon, a.lat] : after.selectedPos); // how far the old strategy itself moved in that second
      const allowed = gap != null ? gap + moved + 1 : null;
      console.log(`switch ${c.from} -> ${c.to} (warm ${c.warm}): nav jump ${jump.toFixed(1)} ft; gap between them ${gap?.toFixed(1)} ft; ` +
        `walker step ${moved.toFixed(1)} ft`);
      if (allowed == null) fail(`switch ${c.from}->${c.to}: both strategies not logged at the switch fix (shadow off?)`);
      else if (jump > allowed) fail(`switch ${c.from}->${c.to}: nav jumped ${jump.toFixed(1)} ft > gap + step ${allowed.toFixed(1)} ft`);
    }
    const conf = an.filter((r) => r.type === "beacon_confirmed").map((r) => r.beaconIdx);
    for (let i = 1; i < conf.length; i++) if (conf[i] <= conf[i - 1]) fail(`switch run: beacon ${conf[i]} confirmed again after ${conf[i - 1]}`);
    const spoken = an.filter((r) => r.type === "speech").map((r) => /Beacon (\d+) of/.exec(r.text)?.[1]).filter(Boolean).map(Number);
    for (let i = 1; i < spoken.length; i++) if (spoken[i] <= spoken[i - 1]) fail(`switch run: "Beacon ${spoken[i]}" spoken after "Beacon ${spoken[i - 1]}"`);
    console.log(`switch run: ${changes.length} strategy_change, beacons confirmed ${conf.join(",")}`);
  }
}
for (const f of fails) console.log(`FAIL ${f}`);
console.log(fails.length ? `CP4 check: ${fails.length} failure(s)` : "CP4 check: PASS");
process.exit(fails.length ? 1 : 0);
