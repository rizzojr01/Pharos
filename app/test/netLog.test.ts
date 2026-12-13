import { describe, expect, it } from "vitest";

import {
  dayStamp,
  describeRequestBody,
  isTextType,
  NET_DIR,
  NET_MARKER,
  NetCapture,
  netKind,
  planId,
  type NetRecord,
} from "../src/lib/netLog";
import { withNetTag } from "../src/lib/netTag";
import type { TestLogFs } from "../src/lib/testLog";

function memFs(): TestLogFs & { files: Record<string, string>; dirs: Set<string> } {
  const files: Record<string, string> = {};
  const dirs = new Set<string>();
  return {
    files,
    dirs,
    async exists(p) { return p in files || dirs.has(p); },
    async mkdir(p) { dirs.add(p); },
    async write(p, d) { files[p] = d; },
    async append(p, d) { files[p] = (files[p] ?? "") + d; },
  };
}

const T0 = new Date(2026, 11, 13, 9, 5, 7, 42).getTime(); // local time
const DAY = `${NET_DIR}/${dayStamp(new Date(T0))}.jsonl`;

function setup(fetchImpl: typeof fetch, opts: { appOrigin?: string } = {}) {
  const fs = memFs();
  let now = T0;
  const cap = new NetCapture({
    fs,
    now: () => (now += 10),
    sha256: async (b) => `sha-of-${b.byteLength}`,
    appOrigin: opts.appOrigin ?? "capacitor://localhost",
  });
  const target = { fetch: fetchImpl };
  cap.install(target);
  const lines = async () => {
    await cap.settled();
    await cap.flushed();
    return (fs.files[DAY] ?? "").split("\n").filter(Boolean).map((l) => JSON.parse(l) as NetRecord);
  };
  return { fs, cap, target, lines };
}

const json = (o: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(o), { status: 200, headers: { "content-type": "application/json" }, ...init });

describe("netLog pure helpers", () => {
  it("netKind names each server family", () => {
    expect(netKind("https://pharos-osrm.fly.dev/route/v1/foot/1,2;3,4")).toBe("route");
    expect(netKind("https://valhalla1.openstreetmap.de/route")).toBe("route");
    expect(netKind("https://routing.openstreetmap.de/routed-foot/route/v1/x")).toBe("route");
    expect(netKind("https://nominatim.openstreetmap.org/search?q=x")).toBe("geocode");
    expect(netKind("https://pharos-overpass.fly.dev/api/interpreter")).toBe("overpass");
    expect(netKind("https://overpass.kumi.systems/api/interpreter")).toBe("overpass");
    expect(netKind("https://pharos-nl.fly.dev/nl-route")).toBe("nl-route");
    expect(netKind("https://pharos-nl.fly.dev/log-route")).toBe("log-route");
    expect(netKind("https://huggingface.co/api/models/x/tree/main")).toBe("model");
    expect(netKind("not a url")).toBe("other");
  });

  it("isTextType keeps JSON/text/forms as text, binary as hash", () => {
    expect(isTextType("application/json; charset=utf-8")).toBe(true);
    expect(isTextType("text/plain")).toBe(true);
    expect(isTextType("application/x-www-form-urlencoded")).toBe(true);
    expect(isTextType(null)).toBe(true);
    expect(isTextType("application/octet-stream")).toBe(false);
    expect(isTextType("image/png")).toBe(false);
  });

  it("describeRequestBody handles strings, params, buffers", () => {
    expect(describeRequestBody(undefined)).toBeNull();
    expect(describeRequestBody("[out:json];")).toBe("[out:json];");
    expect(describeRequestBody(new URLSearchParams({ a: "1", b: "x y" }))).toBe("a=1&b=x+y");
    expect(describeRequestBody(new Uint8Array(7))).toEqual({ bytes: 7 });
  });

  it("planId and dayStamp use local time", () => {
    expect(dayStamp(new Date(T0))).toBe("2026-12-13");
    expect(planId(T0, "russ-robbie")).toBe("2026-12-13_090507-042_russ-robbie");
  });
});

describe("NetCapture", () => {
  it("logs request and full JSON response; the caller gets the same, readable response", async () => {
    let seenInit: RequestInit | undefined;
    const { cap, lines } = setup(async (_u, init) => {
      seenInit = init;
      return json({ routes: [1, 2] });
    });
    const init = { method: "POST", headers: { "Content-Type": "text/plain" }, body: "[out:json];" };
    const res = await withNetTag("overpass:crossings", () =>
      (cap as unknown as { installed: boolean }).installed
        ? fetchVia(cap, "https://pharos-overpass.fly.dev/api/interpreter", init)
        : Promise.reject(new Error("not installed")));
    expect(seenInit).toBe(init); // passed through untouched
    expect(await res.json()).toEqual({ routes: [1, 2] }); // caller can still read it
    const [r] = await lines();
    expect(r).toMatchObject({
      src: "js", kind: "overpass", tag: "overpass:crossings", method: "POST",
      url: "https://pharos-overpass.fly.dev/api/interpreter",
      reqHeaders: { "content-type": "text/plain" }, reqBody: "[out:json];",
      status: 200, ok: true, resBody: '{"routes":[1,2]}', resSha256: null, error: null,
    });
    expect(r.resBytes).toBe(16);
    expect(r.ms).toBeGreaterThan(0);
    expect(r.id).toMatch(/^[0-9a-z]+-1$/);
  });

  it("hashes binary bodies instead of storing them", async () => {
    const { target, lines } = setup(async () =>
      new Response(new Uint8Array(1000), { headers: { "content-type": "application/octet-stream" } }));
    await (await target.fetch("https://huggingface.co/m.bin")).arrayBuffer();
    const [r] = await lines();
    expect(r.resBody).toBeNull();
    expect(r.resSha256).toBe("sha-of-1000");
    expect(r.resBytes).toBe(1000);
    expect(r.kind).toBe("model");
  });

  it("logs failures (and the caller still sees the rejection)", async () => {
    const { target, lines } = setup(async () => { throw new TypeError("Load failed"); });
    await expect(target.fetch("https://pharos-osrm.fly.dev/route/v1/x")).rejects.toThrow("Load failed");
    const [r] = await lines();
    expect(r.error).toBe("Load failed");
    expect(r.status).toBeNull();
    expect(r.kind).toBe("route");
  });

  it("logs HTTP errors with their body", async () => {
    const { target, lines } = setup(async () => json({ error: "rate limited" }, { status: 429 }));
    await target.fetch("https://overpass-api.de/api/interpreter");
    const [r] = await lines();
    expect(r.status).toBe(429);
    expect(r.ok).toBe(false);
    expect(r.resBody).toContain("rate limited");
  });

  it("skips the app's own files", async () => {
    const { target, lines } = setup(async () => new Response("RIFF"));
    await target.fetch("sounds/beacons/a/low.wav");
    await target.fetch("capacitor://localhost/presets/routes.json");
    expect(await lines()).toEqual([]);
  });

  it("install writes the native marker; remove restores fetch and deletes it", async () => {
    const orig: typeof fetch = async () => new Response("x");
    const { fs, cap, target } = setup(orig);
    expect(target.fetch).not.toBe(orig);
    await cap.flushed();
    expect(fs.files[NET_MARKER]).toBeDefined();
    const removed: string[] = [];
    cap.remove(async (p) => { removed.push(p); });
    await cap.flushed();
    expect(target.fetch).toBe(orig);
    expect(removed).toEqual([NET_MARKER]);
    expect(cap.installed).toBe(false);
  });

  it("remove leaves a later wrapper in place", () => {
    const orig: typeof fetch = async () => new Response("x");
    const { cap, target } = setup(orig);
    const later: typeof fetch = async () => new Response("y");
    target.fetch = later;
    cap.remove();
    expect(target.fetch).toBe(later);
  });

  it("plan net: excludes the nearby watcher, splits at `until`, and resets", async () => {
    const { cap, target, lines } = setup(async () => json({}));
    await target.fetch("https://nominatim.openstreetmap.org/search?q=a");
    await withNetTag("overpass:nearby", () => target.fetch("https://pharos-overpass.fly.dev/api/interpreter"));
    await withNetTag("overpass:hazards", () => target.fetch("https://pharos-overpass.fly.dev/api/interpreter"));
    const all = await lines();
    expect(all.map((r) => r.tag)).toEqual([null, "overpass:nearby", "overpass:hazards"]);
    const firstOnly = cap.takePlanNet(all[0].t);
    expect(firstOnly.map((x) => x.kind)).toEqual(["geocode"]);
    const rest = cap.takePlanNet();
    expect(rest.map((x) => x.tag)).toEqual(["overpass:hazards"]);
    expect(rest[0]).toMatchObject({ host: "pharos-overpass.fly.dev", path: "/api/interpreter", status: 200 });
    expect(cap.takePlanNet()).toEqual([]);
  });

  it("settled waits for bodies still being read, but not forever", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { cap, target } = setup(async () => { await gate; return json({ ok: 1 }); });
    void target.fetch("https://pharos-osrm.fly.dev/route/v1/x");
    const t0 = Date.now();
    await cap.settled(50); // in flight: gives up after 50 ms
    expect(Date.now() - t0).toBeGreaterThanOrEqual(40);
    expect(cap.takePlanNet()).toEqual([]);
    release();
    await cap.settled();
    expect(cap.takePlanNet()).toHaveLength(1);
  });

  it("listeners see each record; a throwing listener does not break capture", async () => {
    const { cap, target, lines } = setup(async () => json({}));
    const seen: string[] = [];
    cap.onRecord(() => { throw new Error("boom"); });
    const off = cap.onRecord((r) => seen.push(r.kind));
    await target.fetch("https://nominatim.openstreetmap.org/search?q=a");
    await lines();
    off();
    await target.fetch("https://nominatim.openstreetmap.org/search?q=b");
    expect(await lines()).toHaveLength(2);
    expect(seen).toEqual(["geocode"]);
  });
});

/** Call through the wrapped fetch the way app code does (global-style). */
function fetchVia(cap: NetCapture, url: string, init: RequestInit): Promise<Response> {
  const t = (cap as unknown as { target: { fetch: typeof fetch } }).target;
  return t.fetch(url, init);
}

describe("shareExtras (T1.10)", () => {
  it("lists plan files and the net day files for each day walked", async () => {
    const { shareExtras } = await import("../src/lib/netLog");
    const start = new Date(2026, 11, 13, 23, 50).getTime();
    const end = new Date(2026, 11, 14, 0, 20).getTime(); // past midnight
    expect(shareExtras(["_plans/a.json", null, "_plans/a.json", "../evil", "_plans/b c.json"], start, end)).toEqual([
      "_plans/a.json",
      "_net/2026-12-13.jsonl", "_net/2026-12-13.native.jsonl",
      "_net/2026-12-14.jsonl", "_net/2026-12-14.native.jsonl",
    ]);
    expect(shareExtras([], start, start)).toEqual(["_net/2026-12-13.jsonl", "_net/2026-12-13.native.jsonl"]);
  });
});
