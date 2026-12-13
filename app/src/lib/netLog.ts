/**
 * Test-mode network capture (plan.md T1.9): a local copy of every exchange
 * the app has with any server.
 *
 * Why: the app plans and re-plans walks with servers only Ari can read
 * (pharos-osrm, pharos-overpass, pharos-nl on his Fly account) plus public
 * ones (Nominatim, OSRM / Valhalla mirrors, Overpass mirrors). Using them is
 * fine, but anything we learn from them must also be on our own devices, so
 * no question about a walk ever needs Ari. While test mode is on, every
 * request and its response are appended to
 *
 *   Documents/PharosTestLogs/_net/<YYYY-MM-DD>.jsonl         (JS, this file)
 *   Documents/PharosTestLogs/_net/<YYYY-MM-DD>.native.jsonl  (Swift URLSession)
 *
 * one JSON object per line: id, t (start, ms epoch), ms (duration), kind
 * (from the URL: route, geocode, overpass, nl-route, log-route, ...), tag
 * (the caller's own label where it gives one, e.g. overpass:nearby),
 * method, url, request headers and body, status, response headers and body.
 * Text bodies (JSON, XML, text, forms) are kept in full up to
 * MAX_TEXT_BODY_BYTES; binary or bigger bodies as size + sha256. Failed
 * attempts are logged too (`error`), so fallback chains are visible.
 *
 * How: install() wraps `fetch` (on iOS that is the CapacitorHttp-patched
 * fetch, so this sees what goes through native URLSession too); remove()
 * puts the original back. App.svelte calls them as the test flag changes,
 * so with the flag off the app runs the original fetch and nothing here
 * executes (ground rule 1). The response is handed to the caller at once;
 * a clone is read and written in the background, and a capture failure
 * never reaches the caller. Requests to the app's own origin (bundled
 * sounds, presets) are not logged.
 *
 * The Swift side logs only while the marker file `_net/.on` exists, which
 * install() writes and remove() deletes; the two writers use separate
 * files so lines never interleave.
 *
 * Plans (T1.9): buildTrip (lib/planTrip.ts) asks takePlanNet() for the
 * exchanges since the previous plan (minus the mid-walk nearby watcher) and
 * writes them, with the inputs and the built trip, to
 * `_plans/<planId>.json`; the trip's `planRef` names that file.
 *
 * Filesystem, clock and hashing are injected, so capture is unit-tested
 * (app/test/netLog.test.ts) without Capacitor.
 */

import { Directory, Filesystem } from "@capacitor/filesystem";

import { currentNetTag } from "./netTag";
import { capacitorFs, type TestLogFs } from "./testLog";

/** Folder (under Documents) for the day files and the native marker. */
export const NET_DIR = "PharosTestLogs/_net";
/** Folder (under Documents) for per-plan files. */
export const PLANS_DIR = "PharosTestLogs/_plans";
/** While this file exists the Swift side logs its own requests. */
export const NET_MARKER = `${NET_DIR}/.on`;
/** Text bodies up to this size are kept whole; above it, size + sha256. */
export const MAX_TEXT_BODY_BYTES = 20 * 1024 * 1024;
/** Exchanges remembered for the next plan file. */
export const PLAN_NET_MAX = 500;
/** A plan file waits at most this long for exchanges still being read. */
export const PLAN_SETTLE_MS = 30_000;
/** Caller tags that are not part of planning (excluded from plan files). */
export const NON_PLAN_TAGS: readonly string[] = ["overpass:nearby"];

// Tags live in lib/netTag.ts (no imports: Node tools load overpass.ts).
export { withNetTag } from "./netTag";

// ---------------------------------------------------------------- pure helpers

/** What a URL is, for reading the log at a glance. */
export function netKind(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return "other";
  }
  const h = u.hostname;
  const p = u.pathname;
  if (h.includes("nominatim")) return "geocode";
  if (h.includes("overpass") || p.includes("/interpreter")) return "overpass";
  if (h.includes("valhalla")) return "route";
  if (h.includes("osrm") || h.startsWith("routing.") || p.startsWith("/route/")) return "route";
  if (p.startsWith("/nl-route")) return "nl-route";
  if (p.startsWith("/log-route")) return "log-route";
  if (p.startsWith("/healthz")) return "health";
  if (h.includes("huggingface") || p.startsWith("/models/")) return "model";
  return "other";
}

/** Local calendar day, YYYY-MM-DD (the day-file name). */
export function dayStamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Content types whose bodies are kept as text. */
export function isTextType(contentType: string | null | undefined): boolean {
  if (!contentType) return true; // unlabeled: try text (most APIs here are JSON)
  return /json|text|xml|javascript|x-www-form-urlencoded|graphql/i.test(contentType);
}

/** Headers as a plain object (names lower-cased). */
export function headersObject(h: HeadersInit | Headers | undefined | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!h) return out;
  if (typeof (h as Headers).forEach === "function" && !(Array.isArray(h))) {
    (h as Headers).forEach((v, k) => { out[k.toLowerCase()] = v; });
    return out;
  }
  if (Array.isArray(h)) {
    for (const [k, v] of h) out[k.toLowerCase()] = v;
    return out;
  }
  for (const [k, v] of Object.entries(h as Record<string, string>)) out[k.toLowerCase()] = v;
  return out;
}

/** A request body as something JSON can hold. */
export function describeRequestBody(body: unknown): unknown {
  if (body == null) return null;
  if (typeof body === "string") return body;
  if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) return body.toString();
  if (typeof FormData !== "undefined" && body instanceof FormData) {
    const o: Record<string, unknown> = {};
    body.forEach((v, k) => { o[k] = typeof v === "string" ? v : { file: (v as File).name ?? "blob", bytes: (v as Blob).size }; });
    return { formData: o };
  }
  if (typeof Blob !== "undefined" && body instanceof Blob) return { blobBytes: body.size, type: body.type };
  if (body instanceof ArrayBuffer) return { bytes: body.byteLength };
  if (ArrayBuffer.isView(body)) return { bytes: body.byteLength };
  return { unknownBody: Object.prototype.toString.call(body) };
}

/** One exchange, as written to the day file. */
export interface NetRecord {
  id: string;
  t: number;
  ms: number | null;
  src: "js";
  kind: string;
  tag: string | null;
  method: string;
  url: string;
  reqHeaders: Record<string, string>;
  reqBody: unknown;
  status: number | null;
  ok: boolean | null;
  resHeaders: Record<string, string> | null;
  resBytes: number | null;
  /** Full text body (text types up to MAX_TEXT_BODY_BYTES). */
  resBody: string | null;
  /** sha256 hex of the body when it is not kept as text. */
  resSha256: string | null;
  error: string | null;
}

/** The short form other logs point with (session `net` events, plans). */
export function netSummary(r: NetRecord): Record<string, unknown> {
  let host = "";
  let path = "";
  try {
    const u = new URL(r.url);
    host = u.hostname;
    path = u.pathname;
  } catch { /* leave blank */ }
  return {
    netId: r.id, kind: r.kind, tag: r.tag, method: r.method, host, path,
    status: r.status, ms: r.ms, resBytes: r.resBytes, error: r.error,
  };
}

// ---------------------------------------------------------------- capture

export interface NetCaptureOptions {
  fs: TestLogFs;
  now?: () => number;
  /** sha256 hex of bytes; null when hashing is unavailable. */
  sha256?: (bytes: ArrayBuffer) => Promise<string | null>;
  /** The app's own origin: requests to it are not logged. */
  appOrigin?: string | null;
}

type FetchFn = typeof fetch;
type Listener = (r: NetRecord) => void;

async function webSha256(bytes: ArrayBuffer): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  const d = await subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export class NetCapture {
  private readonly fs: TestLogFs;
  private readonly now: () => number;
  private readonly sha256: (b: ArrayBuffer) => Promise<string | null>;
  private readonly appOrigin: string | null;
  private chain: Promise<void> = Promise.resolve();
  private counter = 0;
  private listeners = new Set<Listener>();
  private planNet: { t: number; s: Record<string, unknown> }[] = [];
  private inflight = new Set<Promise<void>>();
  private target: { fetch: FetchFn } | null = null;
  private original: FetchFn | null = null;
  private wrapped: FetchFn | null = null;
  /** Writes that failed (kept for the summary / debugging). */
  writeErrors = 0;

  constructor(opts: NetCaptureOptions) {
    this.fs = opts.fs;
    this.now = opts.now ?? Date.now;
    this.sha256 = opts.sha256 ?? webSha256;
    this.appOrigin = opts.appOrigin ?? null;
  }

  get installed(): boolean {
    return this.wrapped != null;
  }

  /** Wrap `target.fetch` and turn the native marker on. Idempotent. */
  install(target: { fetch: FetchFn } = globalThis as unknown as { fetch: FetchFn }): void {
    if (this.wrapped) return;
    const original = target.fetch;
    const self = this;
    const wrapped = function (this: unknown, input: RequestInfo | URL, init?: RequestInit) {
      return self.capture(original, this, input, init);
    } as FetchFn;
    this.target = target;
    this.original = original;
    this.wrapped = wrapped;
    target.fetch = wrapped;
    this.enqueue(async () => {
      await this.fs.mkdir(NET_DIR);
      await this.fs.write(NET_MARKER, String(this.now()));
    });
  }

  /** Put the original fetch back (only if nobody re-wrapped it since) and
   *  turn the native marker off. */
  remove(removeMarker: (path: string) => Promise<void> = async () => {}): void {
    if (!this.wrapped || !this.target || !this.original) return;
    if (this.target.fetch === this.wrapped) this.target.fetch = this.original;
    this.wrapped = null;
    this.target = null;
    this.original = null;
    this.enqueue(() => removeMarker(NET_MARKER));
  }

  /** Called with each record once it is complete (session `net` events). */
  onRecord(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Exchanges that started at or before `until` (planning only, oldest
   *  first), removed from the list: the next plan file starts after them. */
  takePlanNet(until = Infinity): Record<string, unknown>[] {
    const out = this.planNet.filter((x) => x.t <= until).sort((a, b) => a.t - b.t);
    this.planNet = this.planNet.filter((x) => x.t > until);
    return out.map((x) => x.s);
  }

  /** Resolves once every exchange in flight now has been recorded, or
   *  after `maxMs` (a request its caller gave up on can hang for minutes). */
  async settled(maxMs = PLAN_SETTLE_MS): Promise<void> {
    const now = [...this.inflight];
    if (!now.length) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled(now),
      new Promise<void>((r) => { timer = setTimeout(r, maxMs); }),
    ]);
    clearTimeout(timer);
  }

  /** Resolves when every queued write has finished (tests, plan files). */
  flushed(): Promise<void> {
    return this.chain;
  }

  /** Write any file through the same queue (plan files). */
  writeFile(path: string, dir: string, data: string): Promise<void> {
    return this.enqueue(async () => {
      await this.fs.mkdir(dir);
      await this.fs.write(path, data);
    });
  }

  private enqueue(job: () => Promise<void>): Promise<void> {
    const p = this.chain.then(job).catch(() => { this.writeErrors++; });
    this.chain = p;
    return p;
  }

  private isOwnOrigin(url: string): boolean {
    if (!this.appOrigin) return false;
    try {
      // Compare scheme + host, not URL.origin: for capacitor://localhost
      // (the iOS app's own origin) URL.origin is the string "null".
      const a = new URL(this.appOrigin);
      const u = new URL(url, a);
      return u.protocol === a.protocol && u.host === a.host;
    } catch {
      return false;
    }
  }

  private capture(
    original: FetchFn,
    thisArg: unknown,
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    const isReq = typeof Request !== "undefined" && input instanceof Request;
    const url = isReq ? (input as Request).url : String(input instanceof URL ? input.href : input);
    const p = original.call(thisArg, input as RequestInfo, init);
    if (this.isOwnOrigin(url)) return p;
    const t = this.now();
    const tag = currentNetTag();
    const rec: NetRecord = {
      id: `${t.toString(36)}-${++this.counter}`,
      t,
      ms: null,
      src: "js",
      kind: netKind(url),
      tag,
      method: (init?.method ?? (isReq ? (input as Request).method : "GET")).toUpperCase(),
      url,
      reqHeaders: headersObject(init?.headers ?? (isReq ? (input as Request).headers : null)),
      reqBody: describeRequestBody(init?.body),
      status: null,
      ok: null,
      resHeaders: null,
      resBytes: null,
      resBody: null,
      resSha256: null,
      error: null,
    };
    // Read a clone in the background; the caller gets `p` untouched.
    const done: Promise<void> = p.then(
      (res) => {
        let clone: Response | null = null;
        try { clone = res.clone(); } catch { /* body already used */ }
        return this.finish(rec, res, clone);
      },
      (e) => {
        rec.ms = this.now() - t;
        rec.error = e instanceof Error ? e.message : String(e);
        this.emit(rec);
      },
    ).catch(() => { /* capture must never throw */ })
      .finally(() => { this.inflight.delete(done); });
    this.inflight.add(done);
    return p;
  }

  private async finish(rec: NetRecord, res: Response, clone: Response | null): Promise<void> {
    rec.status = res.status;
    rec.ok = res.ok;
    rec.resHeaders = headersObject(res.headers);
    try {
      if (clone) {
        const bytes = await clone.arrayBuffer();
        rec.resBytes = bytes.byteLength;
        if (isTextType(rec.resHeaders["content-type"]) && bytes.byteLength <= MAX_TEXT_BODY_BYTES) {
          rec.resBody = new TextDecoder().decode(bytes);
        } else {
          rec.resSha256 = await this.sha256(bytes);
        }
      }
    } catch (e) {
      rec.error = `body not captured: ${e instanceof Error ? e.message : String(e)}`;
    }
    rec.ms = this.now() - rec.t;
    this.emit(rec);
  }

  private emit(rec: NetRecord): void {
    const line = JSON.stringify(rec) + "\n";
    const path = `${NET_DIR}/${dayStamp(new Date(rec.t))}.jsonl`;
    this.enqueue(async () => {
      await this.fs.mkdir(NET_DIR);
      await this.fs.append(path, line);
    });
    if (!rec.tag || !NON_PLAN_TAGS.includes(rec.tag)) {
      this.planNet.push({ t: rec.t, s: netSummary(rec) });
      if (this.planNet.length > PLAN_NET_MAX) this.planNet.shift();
    }
    for (const fn of this.listeners) {
      try { fn(rec); } catch { /* a listener must not break capture */ }
    }
  }
}

// ---------------------------------------------------------------- app wiring

let active: NetCapture | null = null;

/** The running capture (null with the flag off). */
export function activeNetCapture(): NetCapture | null {
  return active;
}

/** Turn capture on (flag on) or off (flag off). Called by App.svelte.
 *  Synchronous, so a quick on/off/on can never leave the wrong state. */
export function setNetCapture(on: boolean): void {
  if (on === (active != null)) return;
  if (on) {
    const c = new NetCapture({
      fs: capacitorFs,
      appOrigin: typeof location !== "undefined" ? location.origin : null,
    });
    c.install();
    active = c;
  } else {
    const c = active;
    active = null;
    c?.remove(async (path) => {
      try { await Filesystem.deleteFile({ path, directory: Directory.Documents }); } catch { /* gone */ }
    });
  }
}

/** Plan file id: local time to the second + ms, and the route slug. */
export function planId(savedAt: number, slug: string): string {
  const d = new Date(savedAt);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${dayStamp(d)}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}` +
    `-${p(d.getMilliseconds(), 3)}_${slug}`;
}

/**
 * Files outside a session folder that its share zip (T1.10) must carry,
 * as paths under PharosTestLogs: the plan files it references and the
 * network day files (JS and native) for every local day the walk touched.
 * Missing files are skipped by the native exporter.
 */
export function shareExtras(
  planRefs: readonly (string | null | undefined)[],
  startMs: number,
  endMs: number,
): string[] {
  const out = new Set<string>();
  for (const p of planRefs) if (p && /^_plans\/[A-Za-z0-9._-]+$/.test(p)) out.add(p);
  const d = new Date(startMs);
  d.setHours(0, 0, 0, 0);
  for (let i = 0; i < 31 && d.getTime() <= endMs; i++) {
    const day = dayStamp(d);
    out.add(`_net/${day}.jsonl`);
    out.add(`_net/${day}.native.jsonl`);
    d.setDate(d.getDate() + 1);
  }
  return [...out];
}
