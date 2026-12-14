<script lang="ts">
  /**
   * Test logs screen (plan.md T3.3): the walks recorded in test mode.
   *
   * Why: a walk's session folder (lib/testLog.ts) answers "where did the
   * tracking go wrong?" only if it can be looked at. This screen lists
   * Documents/PharosTestLogs/<sid>/ folders and opens one: the full map
   * with every layer (raw fixes by accuracy, each GPS strategy's track,
   * turn / confirm / shadow pins, corner taps), a time slider that moves a
   * cursor through the fixes and shows that fix's values, the per-beacon
   * table (how early or late each "turn now" fired, for the selected
   * method and every shadow method, and the offset to the corner tap), the
   * per-method error at the corner taps, and the recording's quality.
   * The numbers come from lib/testLogStats.ts (pure, tested).
   *
   * Shown only while test mode is on (App.svelte). Delete asks first in an
   * in-app dialog (not window.confirm, so the Simulator driver can press
   * it and screenshot it) and removes only that walk's folder; the plan and
   * network files it shares with other walks stay.
   */
  import { onDestroy } from "svelte";
  import { Directory, Encoding, Filesystem } from "@capacitor/filesystem";

  import RouteMap from "./RouteMap.svelte";
  import { announce } from "./lib/a11y";
  import { safeShareSession } from "./lib/backgroundLocation";
  import type { LonLat } from "./lib/beacon";
  import { shareExtras } from "./lib/netLog";
  import { writeSessionExports } from "./lib/testLogExportFiles";
  import { TEST_LOG_ROOT } from "./lib/testLog";
  import {
    beaconStats,
    parseSession,
    recordingQuality,
    sessionLayers,
    truthErrors,
    type BeaconRow,
    type ErrorStats,
    type MapLayers,
    type ParsedSession,
    type RecordingQuality,
  } from "./lib/testLogStats";

  interface Row {
    sid: string;
    when: string;
    route: string;
    durationMs: number | null;
    fixCount: number | null;
    longestGapMs: number | null;
    bytes: number;
    startT: number | null;
    endT: number | null;
  }

  let rows = $state<Row[] | null>(null);
  let listError = $state<string | null>(null);
  let busy = $state<string | null>(null);

  // Session view.
  let open = $state.raw<{
    sid: string;
    s: ParsedSession;
    layers: MapLayers;
    beacons: BeaconRow[];
    errors: Record<string, ErrorStats>;
    quality: RecordingQuality;
    openMs: number;
  } | null>(null);
  let cursorIdx = $state(0);
  let mapRef = $state<{ setLayer(id: string, on: boolean): void; layerState(): Record<string, boolean> } | null>(null);

  // Delete confirmation (in-app dialog).
  let confirmSid = $state<string | null>(null);

  const fmtDur = (ms: number | null) => {
    if (ms == null) return "–";
    const m = Math.floor(ms / 60000), s = Math.round((ms % 60000) / 1000);
    return `${m} min ${s} s`;
  };
  const fmtSize = (b: number) => (b > 1e6 ? `${(b / 1e6).toFixed(1)} MB` : `${Math.round(b / 1e3)} KB`);
  const f1 = (x: number | null | undefined) => (x == null || !Number.isFinite(x) ? "–" : x.toFixed(1));
  const early = (ft: number | null | undefined) =>
    ft == null ? "–" : `${Math.round(Math.abs(ft))} ft ${ft >= 0 ? "early" : "late"}`;

  async function readText(path: string): Promise<string> {
    const r = await Filesystem.readFile({ path, directory: Directory.Documents, encoding: Encoding.UTF8 });
    return typeof r.data === "string" ? r.data : await r.data.text();
  }

  export async function refresh(): Promise<void> {
    listError = null;
    try {
      const root = await Filesystem.readdir({ path: TEST_LOG_ROOT, directory: Directory.Documents });
      const out: Row[] = [];
      for (const d of root.files) {
        if (d.type !== "directory" || d.name.startsWith("_")) continue;
        const sub = await Filesystem.readdir({ path: `${TEST_LOG_ROOT}/${d.name}`, directory: Directory.Documents });
        const bytes = sub.files.reduce((a, f) => a + (f.size ?? 0), 0);
        let sum: Record<string, number> | null = null;
        try { sum = JSON.parse(await readText(`${TEST_LOG_ROOT}/${d.name}/summary.json`)); } catch { /* still open */ }
        const m = /^(\d{4}-\d{2}-\d{2})_(\d{2})(\d{2})_(.*)$/.exec(d.name);
        out.push({
          sid: d.name,
          when: m ? `${m[1]} ${m[2]}:${m[3]}` : d.name,
          route: m ? m[4].replace(/-/g, " ") : "",
          durationMs: sum?.durationMs ?? null,
          fixCount: sum?.fixCount ?? null,
          longestGapMs: sum?.longestGapMs ?? null,
          bytes,
          startT: sum?.startT ?? null,
          endT: sum?.endT ?? null,
        });
      }
      rows = out.sort((a, b) => (a.sid < b.sid ? 1 : -1)); // newest first
    } catch {
      rows = [];
      listError = "No test logs yet. Walk with test mode on to record one.";
    }
  }
  void refresh();

  export async function openSession(sid: string): Promise<number> {
    busy = sid;
    const t0 = performance.now();
    try {
      const [gps, an] = await Promise.all([
        readText(`${TEST_LOG_ROOT}/${sid}/gps.jsonl`).catch(() => ""),
        readText(`${TEST_LOG_ROOT}/${sid}/analysis.jsonl`),
      ]);
      const s = parseSession(gps, an);
      const view = {
        sid, s,
        layers: sessionLayers(s),
        beacons: beaconStats(s),
        errors: truthErrors(s),
        quality: recordingQuality(s),
        openMs: 0,
      };
      view.openMs = Math.round(performance.now() - t0);
      open = view;
      cursorIdx = 0;
      announce(`Opened the ${sid} walk.`, { dedupeMs: 500 });
      return view.openMs;
    } finally {
      busy = null;
    }
  }

  export function closeSession(): void {
    open = null;
  }

  async function share(row: Row): Promise<void> {
    busy = row.sid;
    try {
      const an = await readText(`${TEST_LOG_ROOT}/${row.sid}/analysis.jsonl`).catch(() => "");
      const refs = [...an.matchAll(/"planRef":"(_plans\/[A-Za-z0-9._-]+)"/g)].map((m) => m[1]);
      const now = Date.now();
      await writeSessionExports(row.sid); // GeoJSON + GPX into the zip (T4.1)
      const r = await safeShareSession(row.sid, shareExtras(refs, row.startT ?? now, row.endT ?? now));
      if (!r) announce("Could not share the test log. Sharing needs the iPhone app.", { interrupt: true });
    } finally {
      busy = null;
    }
  }

  export function askDelete(sid: string): boolean {
    if (!rows?.some((r) => r.sid === sid)) return false;
    confirmSid = sid;
    return true;
  }

  export async function confirmDelete(): Promise<boolean> {
    const sid = confirmSid;
    if (!sid) return false;
    confirmSid = null;
    await Filesystem.rmdir({ path: `${TEST_LOG_ROOT}/${sid}`, directory: Directory.Documents, recursive: true });
    if (open?.sid === sid) open = null;
    announce("Walk deleted.", { interrupt: true });
    await refresh();
    return true;
  }

  export function cancelDelete(): boolean {
    const had = confirmSid != null;
    confirmSid = null;
    return had;
  }

  /** t <= 1: a fraction of the walk; otherwise a time (ms epoch). */
  export function scrub(t: number): number {
    const fx = open?.s.fixes ?? [];
    if (!fx.length) return -1;
    if (t <= 1) cursorIdx = Math.round(Math.max(0, t) * (fx.length - 1));
    else {
      let best = 0;
      fx.forEach((f, i) => { if (Math.abs(f.t - t) < Math.abs(fx[best].t - t)) best = i; });
      cursorIdx = best;
    }
    return cursorIdx;
  }

  export function setLayer(id: string, on: boolean): boolean {
    if (!mapRef) return false;
    mapRef.setLayer(id, on);
    return true;
  }

  export function logsState(): Record<string, unknown> {
    return {
      view: open ? "session" : "list",
      sessions: rows?.length ?? null,
      sids: rows?.map((r) => r.sid) ?? [],
      sid: open?.sid ?? null,
      openMs: open?.openMs ?? null,
      fixes: open?.s.fixes.length ?? null,
      cursorIdx: open ? cursorIdx : null,
      cursorT: open?.s.fixes[cursorIdx]?.t ?? null,
      layers: mapRef?.layerState() ?? null,
      confirmSid,
      beaconRows: open?.beacons.length ?? null,
    };
  }

  // Simulator driver (VITE_SIMTEST=1 builds only).
  if (__SIMTEST__) {
    let unregister: (() => void) | null = null;
    let destroyed = false;
    void import("./lib/simTest").then((m) => {
      if (destroyed) return;
      unregister = m.registerSimHooks({
        openSession: (sid) => openSession(sid),
        layer: (id, on) => setLayer(id, on),
        scrub: (t) => scrub(t),
        deleteSession: (sid) => askDelete(sid),
        confirm: () => confirmDelete(),
        cancel: () => cancelDelete(),
        logsState: () => logsState(),
      });
    });
    onDestroy(() => { destroyed = true; unregister?.(); });
  }

  const cur = $derived(open?.s.fixes[cursorIdx] ?? null);
  const cursorPos = $derived<LonLat | null>(
    cur ? ((cur.selectedPos ?? cur.nav ?? [cur.lon, cur.lat]) as LonLat) : null,
  );
  const trip = $derived(open?.s.meta?.trip ?? null);
  // Navigation's method over the walk, in order ("snap-blend → along-1d"
  // when it was switched mid-walk).
  const selectedMethods = $derived.by(() => {
    const seq: string[] = [];
    for (const f of open?.s.fixes ?? []) {
      if (f.selected && seq[seq.length - 1] !== f.selected) seq.push(f.selected);
    }
    return seq.length ? seq.join(" → ") : (open?.layers.selectedTrack ?? "");
  });
  const multiLeg = $derived(!!open && open.beacons.some((b) => b.leg > 0));
  const shadowIds = $derived(
    open ? [...new Set(open.beacons.flatMap((b) => Object.keys(b.shadow)))].sort() : [],
  );
</script>

<section class="logs" aria-labelledby="logs-h">
  {#if !open}
    <h2 id="logs-h">Test logs</h2>
    {#if rows == null}
      <p class="muted">Reading test logs…</p>
    {:else if listError || rows.length === 0}
      <p class="muted">{listError ?? "No test logs yet."}</p>
    {:else}
      <ul class="sessions">
        {#each rows as r (r.sid)}
          <li>
            <div class="row-head">
              <strong>{r.when}</strong> <span>{r.route}</span>
            </div>
            <div class="row-meta muted small">
              {fmtDur(r.durationMs)} · {r.fixCount ?? "–"} fixes ·
              longest gap {r.longestGapMs != null ? `${(r.longestGapMs / 1000).toFixed(1)} s` : "–"} ·
              {fmtSize(r.bytes)}
            </div>
            <div class="row-actions">
              <button type="button" onclick={() => void openSession(r.sid)} disabled={busy != null}>
                {busy === r.sid ? "Opening…" : "Open"}
              </button>
              <button type="button" onclick={() => void share(r)} disabled={busy != null}>Share</button>
              <button type="button" class="danger" onclick={() => askDelete(r.sid)} disabled={busy != null}>
                Delete
              </button>
            </div>
          </li>
        {/each}
      </ul>
    {/if}
  {:else}
    <div class="session-head">
      <button type="button" onclick={closeSession}>Back to the list</button>
      <h2 id="logs-h">{open.sid}</h2>
      <p class="muted small">Opened in {open.openMs} ms · {open.s.fixes.length} fixes
        {open.s.badLines ? ` · ${open.s.badLines} unreadable lines` : ""}</p>
    </div>

    {#if trip}
      <!-- Keyed on the walk: RouteMap draws the route once, at mount. -->
      {#key open.sid}
      <RouteMap
        bind:this={mapRef}
        tall
        routeCoords={trip.route.coords}
        beacons={trip.tune.result.beacons}
        beaconKinds={trip.beaconKinds ?? []}
        nextBeaconIdx={-1}
        userPos={null}
        accuracyM={null}
        arrivalRadiusFt={0}
        rawFixes={open.layers.rawFixes}
        tracks={open.layers.tracks}
        selectedTrack={open.layers.selectedTrack}
        events={open.layers.events}
        truthMarks={open.layers.truthMarks}
        cursor={cursorPos}
      />
      {/key}
    {/if}

    <label class="scrub">
      Time
      <input type="range" min="0" max={Math.max(0, open.s.fixes.length - 1)} step="1"
             bind:value={cursorIdx} aria-valuetext={cur ? new Date(cur.t).toLocaleTimeString() : ""} />
    </label>
    {#if cur}
      <dl class="fix">
        <dt>Time</dt><dd>{new Date(cur.t).toLocaleTimeString()} (fix {cursorIdx + 1})</dd>
        <dt>Accuracy</dt><dd>{f1(cur.acc)} m</dd>
        <dt>Method</dt><dd>{cur.selected ?? "–"}</dd>
        <dt>Target beacon</dt><dd>{cur.beaconIdx ?? "–"}</dd>
        <dt>Distance / ahead</dt><dd>{f1(cur.distFt)} ft / {f1(cur.aheadFt)} ft</dd>
        <dt>Off route (raw)</dt><dd>{f1(cur.safetyProj?.offRouteFt ?? cur.rawProj?.offRouteFt)} ft</dd>
        <dt>Heading</dt><dd>{cur.heading?.deg != null ? `${Math.round(cur.heading.deg)}° (${cur.heading.source})` : "–"}</dd>
        <dt>Time per fix</dt><dd>{cur.procMs ?? "–"} ms</dd>
      </dl>
    {/if}

    <h3>Turn beacons</h3>
    {#if open.beacons.length === 0}
      <p class="muted small">No turn beacons on this route.</p>
    {:else}
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th scope="col">Beacon</th>
              <th scope="col">Turn now ({selectedMethods})</th>
              {#each shadowIds as id (id)}<th scope="col">{id}</th>{/each}
              <th scope="col">vs corner tap</th>
            </tr>
          </thead>
          <tbody>
            {#each open.beacons as b (`${b.leg}:${b.beaconIdx}`)}
              <tr>
                <!-- after a re-route the beacons are the new route's: "route 2 · 5" -->
                <th scope="row">{multiLeg ? `route ${b.leg + 1} · ` : ""}{b.beaconIdx} ({b.kind})</th>
                <td>{early(b.turnNow?.earlyFt)}</td>
                {#each shadowIds as id (id)}<td>{early(b.shadow[id]?.earlyFt)}</td>{/each}
                <td>{b.truthOffsetS == null ? "–" : `${Math.abs(b.truthOffsetS).toFixed(1)} s ${b.truthOffsetS >= 0 ? "after" : "before"}`}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}

    <h3>Error at corner taps</h3>
    {#if Object.keys(open.errors).length === 0}
      <p class="muted small">No Mark corner taps in this walk.</p>
    {:else}
      <div class="table-wrap">
        <table>
          <thead><tr><th scope="col">Method</th><th scope="col">Taps</th><th scope="col">Mean</th><th scope="col">Median</th><th scope="col">p90</th></tr></thead>
          <tbody>
            {#each Object.entries(open.errors) as [id, e] (id)}
              <tr><th scope="row">{id === "nav" ? "navigation" : id}</th><td>{e.n}</td><td>{f1(e.meanFt)} ft</td><td>{f1(e.medianFt)} ft</td><td>{f1(e.p90Ft)} ft</td></tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}

    <h3>Recording</h3>
    <dl class="fix">
      <dt>Fixes</dt><dd>{open.quality.fixCount}</dd>
      <dt>Mean interval</dt><dd>{open.quality.meanIntervalMs != null ? `${(open.quality.meanIntervalMs / 1000).toFixed(2)} s` : "–"}</dd>
      <dt>Longest gap</dt><dd>{(open.quality.longestGapMs / 1000).toFixed(1)} s</dd>
      <dt>GPS gaps (&gt; 5 s)</dt><dd>{open.quality.gpsGapEvents}</dd>
      <dt>Batched deliveries</dt><dd>{open.quality.batchedDeliveries}</dd>
      <dt>Duration</dt><dd>{fmtDur(open.quality.durationMs)}</dd>
    </dl>
  {/if}

  {#if confirmSid}
    <div class="backdrop">
      <div class="dialog" role="alertdialog" aria-modal="true" aria-labelledby="del-h" aria-describedby="del-d">
        <h3 id="del-h">Delete this walk?</h3>
        <p id="del-d">{confirmSid} will be removed from this phone. This cannot be undone.</p>
        <div class="row-actions">
          <button type="button" onclick={cancelDelete}>Cancel</button>
          <button type="button" class="danger" onclick={() => void confirmDelete()}>Delete</button>
        </div>
      </div>
    </div>
  {/if}
</section>

<style>
  .logs { padding: 0.75rem; display: flex; flex-direction: column; gap: 0.6rem; }
  .sessions { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 0.6rem; }
  .sessions li { border: 1px solid var(--border); border-radius: var(--radius-m); padding: 0.6rem; }
  .row-actions { display: flex; gap: 0.5rem; margin-top: 0.4rem; }
  .row-actions button { flex: 1; min-height: 2.75rem; }
  .session-head h2 { font-size: 1rem; word-break: break-all; margin: 0.4rem 0 0; }
  .scrub { display: flex; align-items: center; gap: 0.6rem; }
  .scrub input { flex: 1; min-height: 2.75rem; }
  .fix { display: grid; grid-template-columns: max-content 1fr; gap: 0.15rem 0.8rem; margin: 0; font-size: 0.9rem; }
  .fix dt { color: var(--text-muted); }
  .fix dd { margin: 0; }
  .table-wrap { overflow-x: auto; }
  table { border-collapse: collapse; font-size: 0.85rem; }
  th, td { border-bottom: 1px solid var(--border); padding: 0.25rem 0.5rem; text-align: left; white-space: nowrap; }
  .small { font-size: 0.85rem; }
  .muted { color: var(--text-muted); }
  .backdrop {
    position: fixed; inset: 0; background: rgb(0 0 0 / 0.45); z-index: 2000;
    display: flex; align-items: center; justify-content: center; padding: 1rem;
  }
  .dialog { background: var(--bg); border-radius: var(--radius-m); padding: 1rem; max-width: 26rem; width: 100%; }
  .dialog h3 { margin-top: 0; }
  .danger { color: #fff; background: #b91c1c; border-color: #b91c1c; }
</style>
