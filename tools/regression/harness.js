/**
 * In-page regression harness (runs inside the Pharos web app, `npm run dev`).
 *
 * Why: checkpoints need proof that, with the test flag OFF, navigation is
 * unchanged. This drives the real Navigate screen with a fixed GPS track and
 * records every spoken cue and the fix it was spoken on, so two runs can be
 * compared exactly (tools/regression/compare.mjs).
 *
 * Deterministic by construction:
 *  - the trip is a frozen snapshot (reference_trip.json), not re-planned;
 *  - fixes come from reference_track.json (seeded noise);
 *  - Date.now() is a virtual clock that advances exactly 1000 ms per fix, so
 *    every time-based rule (speech dedupe, staleness) sees the same times.
 *
 * Browser APIs replaced: navigator.geolocation (the web Capacitor plugin
 * calls it), navigator.permissions.query (geolocation -> granted), and
 * window.speechSynthesis (records instead of speaking).
 *
 * Usage (from a driver): eval this file, then
 *   await __ph.prepare(tripJson)   // stores the trip; caller reloads the page
 *   __ph.install()                 // after reload, before pressing Start
 *   ...press Start with a real click (AudioContext needs a user gesture)...
 *   const result = await __ph.run(track)
 */
(() => {
  const realNow = Date.now.bind(Date);
  const state = {
    cues: [],
    fixIdx: -1,
    vt0: 0,
    vt: 0,
    watchers: new Map(),
    nextId: 1,
    installed: false,
  };

  async function prepare(tripJson) {
    localStorage.setItem("pharos.trip.current", tripJson);
    await new Promise((resolve) => {
      const q = indexedDB.open("pharos");
      q.onsuccess = () => {
        const db = q.result;
        if (!db.objectStoreNames.contains("trips")) { db.close(); resolve(); return; }
        const tx = db.transaction("trips", "readwrite");
        tx.objectStore("trips").put(JSON.parse(tripJson), "current");
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => { db.close(); resolve(); };
      };
      q.onerror = () => resolve();
    });
    return "prepared";
  }

  function install() {
    if (state.installed) return "already installed";
    state.vt0 = realNow();
    state.vt = 0;
    Date.now = () => state.vt0 + state.vt;

    const geo = navigator.geolocation;
    geo.watchPosition = (ok) => {
      const id = state.nextId++;
      state.watchers.set(id, ok);
      return id;
    };
    geo.clearWatch = (id) => state.watchers.delete(Number(id));
    geo.getCurrentPosition = (ok) => {
      const f = state.lastFix;
      if (f) ok(f);
    };

    const origQuery = navigator.permissions.query.bind(navigator.permissions);
    navigator.permissions.query = async (d) =>
      d && d.name === "geolocation" ? { state: "granted", onchange: null } : origQuery(d);

    const fake = {
      speaking: false,
      pending: false,
      paused: false,
      speak(u) {
        state.cues.push({ fix: state.fixIdx, text: u.text });
        setTimeout(() => { try { u.onend && u.onend(new Event("end")); } catch { /* ok */ } }, 0);
      },
      cancel() {},
      pause() {},
      resume() {},
      getVoices() { return []; },
      addEventListener() {},
      removeEventListener() {},
      onvoiceschanged: null,
    };
    Object.defineProperty(window, "speechSynthesis", { value: fake, configurable: true });
    state.installed = true;
    return "installed";
  }

  function toPosition(f, t) {
    return {
      coords: {
        latitude: f.lat,
        longitude: f.lon,
        accuracy: f.accuracyM,
        altitude: null,
        altitudeAccuracy: null,
        heading: f.speedMps > 0 ? f.courseDeg : null,
        speed: f.speedMps,
      },
      timestamp: t,
    };
  }

  /** Feed the track. realGapMs = wall time between fixes (lets the app's
   *  async work settle); virtual time always advances 1000 ms per fix. */
  /** clicks: {fixIdx: ["Button label", ...]}: after that fix is fed, press
   *  the visible button whose text is exactly the label (logged in
   *  state.clicks; a missing button is logged with ok:false). */
  async function run(track, realGapMs = 40, clicks = {}) {
    if (!state.installed) throw new Error("install() first");
    if (state.watchers.size === 0) throw new Error("no geolocation watcher: press Start first");
    state.cues = [];
    state.clicks = [];
    for (let i = 0; i < track.length; i++) {
      state.fixIdx = i;
      // dtS (optional, sample walk): seconds since the previous fix, so a
      // track can carry a GPS dropout. Absent = 1 s, the regression default.
      state.vt += 1000 * (track[i].dtS ?? 1);
      const pos = toPosition(track[i], state.vt0 + state.vt);
      state.lastFix = pos;
      for (const cb of state.watchers.values()) cb(pos);
      await new Promise((r) => setTimeout(r, realGapMs));
      for (const label of clicks[i] ?? []) {
        // "select:<label text>=<value>": choose an option in the <select>
        // inside the <label> whose text starts with <label text>.
        const sm = /^select:(.+)=(.+)$/.exec(label);
        if (sm) {
          const lab = [...document.querySelectorAll("label")]
            .find((x) => x.textContent.trim().startsWith(sm[1]) && x.querySelector("select"));
          const sel = lab && lab.querySelector("select");
          if (sel) { sel.value = sm[2]; sel.dispatchEvent(new Event("change", { bubbles: true })); }
          state.clicks.push({ fix: i, label, ok: !!sel && sel.value === sm[2] });
          await new Promise((r) => setTimeout(r, realGapMs));
          continue;
        }
        const b = [...document.querySelectorAll("button")]
          .find((x) => x.textContent.trim() === label && !x.disabled);
        if (b) b.click();
        state.clicks.push({ fix: i, label, ok: !!b });
        await new Promise((r) => setTimeout(r, realGapMs));
      }
    }
    await new Promise((r) => setTimeout(r, 200));
    return {
      fixes: track.length,
      cues: state.cues,
      clicks: state.clicks,
      screen: document.body.innerText.slice(0, 2000),
    };
  }

  window.__ph = { prepare, install, run, state };
})();
