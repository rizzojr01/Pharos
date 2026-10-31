/**
 * pharos-nl: tiny Claude proxy for natural-language route parsing.
 *
 * Holds ANTHROPIC_API_KEY server-side (Fly secret) so the app bundle
 * never contains it. One endpoint:
 *
 *   POST /nl-route  {utterance: string, near: [lon, lat] | null}
 *     -> 200 {intent, model} | 400 | 429 | 502
 *   POST /log-route {trip payload from the app's "Log route" button}
 *     -> 200 {ok, id} | 400 | 429      (appended to ROUTE_LOG_DIR as JSONL)
 *   GET  /route-logs -> NDJSON of everything logged so far. If the
 *     ROUTE_LOG_TOKEN secret is set, requires ?token=<it> (or Bearer).
 *   GET  /healthz   -> 200 "ok"   (also used by the app as a pre-warm ping)
 *
 * The system prompt is pinned here (prompt-injection boundary — the
 * utterance only ever appears in the user turn) and max_tokens is
 * server-fixed (cost hygiene). Plain node:http; no framework.
 */
import { createServer } from "node:http";
import { createReadStream } from "node:fs";
import { appendFile, mkdir, stat as fsStat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Root of the static model tree baked into the image (see Dockerfile). */
const MODELS_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "models",
);

import Anthropic from "@anthropic-ai/sdk";

import { INTENT_SCHEMA, SYSTEM_PROMPT } from "./prompt.mjs";

const PORT = Number(process.env.PORT ?? 8080);
const MAX_UTTERANCE_CHARS = 500;
const MAX_PLACE_NAME_CHARS = 80;
const MAX_NEARBY_PLACES = 40;

// CORS matters only for browser dev (vite); the app's CapacitorHttp
// requests go through native URLSession and skip CORS entirely.
const ALLOWED_ORIGINS = new Set([
  "capacitor://localhost",
  "https://localhost",
  "http://localhost:5173",
]);

// In-memory token buckets per client IP. Single-machine app, so no shared
// store needed. /nl-route: 10 requests/min, burst 3. /log-route gets its
// own bucket so a burst of route logging never starves NL parsing.
function makeLimiter(capacity, perMinute) {
  const refillPerMs = perMinute / 60_000;
  const buckets = new Map();
  return function allow(ip, now = Date.now()) {
    let b = buckets.get(ip);
    if (!b) {
      b = { tokens: capacity, at: now };
      buckets.set(ip, b);
    }
    b.tokens = Math.min(capacity, b.tokens + (now - b.at) * refillPerMs);
    b.at = now;
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  };
}
const allowRequest = makeLimiter(3, 10);
const allowLogRequest = makeLimiter(5, 12);

const client = new Anthropic(); // ANTHROPIC_API_KEY from env (Fly secret)

/** Core handler, separated from HTTP plumbing so tests can stub `llm`. */
export async function handleNlRoute(body, llm = client) {
  const utterance = String(body?.utterance ?? "")
    .slice(0, MAX_UTTERANCE_CHARS)
    .trim();
  if (!utterance) {
    return { status: 400, json: { error: "bad_request", message: "utterance required" } };
  }
  const near =
    Array.isArray(body?.near) &&
    body.near.length === 2 &&
    body.near.every((v) => typeof v === "number" && Number.isFinite(v))
      ? body.near
      : null;
  // Grounding context from the app (best-effort, both optional): the park
  // the user is standing in and nearby mapped feature names. Lets the
  // model repair speech-to-text errors against real names and keep the
  // walk inside the park. Sanitized hard — it is client input.
  const current_park =
    typeof body?.current_park === "string" && body.current_park.trim()
      ? body.current_park.trim().slice(0, MAX_PLACE_NAME_CHARS)
      : null;
  const nearby_places = Array.isArray(body?.nearby_places)
    ? body.nearby_places
        .filter((v) => typeof v === "string" && v.trim())
        .map((v) => v.trim().slice(0, MAX_PLACE_NAME_CHARS))
        .slice(0, MAX_NEARBY_PLACES)
    : [];

  let msg;
  try {
    msg = await llm.messages.create({
      model: "claude-opus-4-8",
      max_tokens: 2000,
      thinking: { type: "adaptive" },
      output_config: {
        // Extraction task: low effort keeps parse latency ~1-2 s.
        effort: "low",
        format: { type: "json_schema", schema: INTENT_SCHEMA },
      },
      system: [{ type: "text", text: SYSTEM_PROMPT }],
      messages: [
        {
          role: "user",
          content: JSON.stringify({
            utterance,
            user_location: near,
            current_park,
            nearby_places,
          }),
        },
      ],
    });
  } catch (err) {
    return {
      status: 502,
      json: { error: "llm_failed", message: String(err?.message ?? err) },
    };
  }

  if (msg.stop_reason !== "end_turn") {
    // refusal / max_tokens — the text is not guaranteed schema-valid.
    return { status: 502, json: { error: "llm_failed", message: msg.stop_reason } };
  }
  const text = msg.content.find((b) => b.type === "text")?.text ?? "";
  try {
    return { status: 200, json: { intent: JSON.parse(text), model: msg.model } };
  } catch {
    return { status: 502, json: { error: "llm_failed", message: "unparseable output" } };
  }
}

// ------------------------------------------------------------------------ //
// Route logging: the app's "Log route" button posts the full generated
// trip (NL utterance, route coords, beacons, tuning) so we can evaluate
// mapping accuracy offline. Appended as one JSON line per log to a file
// on the Fly volume (fly.toml [mounts] -> /data); falls back to a local
// ./route-logs dir when /data isn't writable (dev machines, tests).
// ------------------------------------------------------------------------ //
const ROUTE_LOG_DIR = process.env.ROUTE_LOG_DIR ?? "/data";
const ROUTE_LOG_FALLBACK = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "route-logs",
);
const ROUTE_LOG_FILE = "route-logs.jsonl";
const MAX_LOG_BODY_BYTES = 2 * 1024 * 1024;

let logDirPromise = null;
function routeLogDir() {
  logDirPromise ??= mkdir(ROUTE_LOG_DIR, { recursive: true })
    .then(() => ROUTE_LOG_DIR)
    .catch(() =>
      mkdir(ROUTE_LOG_FALLBACK, { recursive: true }).then(
        () => ROUTE_LOG_FALLBACK,
      ),
    );
  return logDirPromise;
}

let logSeq = 0;
export async function handleLogRoute(body) {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return {
      status: 400,
      json: { error: "bad_request", message: "JSON object required" },
    };
  }
  const coords = body?.route?.coords;
  if (!Array.isArray(coords) || coords.length < 2) {
    return {
      status: 400,
      json: { error: "bad_request", message: "route.coords required" },
    };
  }
  const id = `${Date.now().toString(36)}-${(logSeq++).toString(36)}`;
  const entry = { id, receivedAt: new Date().toISOString(), ...body };
  const dir = await routeLogDir();
  try {
    await appendFile(
      path.join(dir, ROUTE_LOG_FILE),
      JSON.stringify(entry) + "\n",
    );
  } catch (err) {
    return {
      status: 500,
      json: { error: "log_failed", message: String(err?.message ?? err) },
    };
  }
  return { status: 200, json: { ok: true, id } };
}

/** Reader auth for GET /route-logs: open when no token is configured
 *  (single-researcher dev setup), locked to the secret once one is set
 *  (fly secrets set ROUTE_LOG_TOKEN=... -a pharos-nl). */
function logReadAllowed(req) {
  const want = process.env.ROUTE_LOG_TOKEN;
  if (!want) return true;
  const url = new URL(req.url, "http://x");
  const got =
    url.searchParams.get("token") ??
    (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
  return got === want;
}

function corsHeaders(req) {
  const origin = req.headers.origin;
  if (!origin || !ALLOWED_ORIGINS.has(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    Vary: "Origin",
  };
}

function send(res, status, headers, body) {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

export function createProxyServer(llm = client) {
  return createServer(async (req, res) => {
    // One access-log line per request (method, path, status, ms). Fly
    // captures stdout, so `fly logs -a pharos-nl` shows what the app asked
    // for and how it fared -- the machine lifecycle lines alone cannot
    // tell a served request from one that never arrived.
    const t0 = Date.now();
    res.on("finish", () => {
      console.log(`${req.method} ${req.url} ${res.statusCode} ${Date.now() - t0}ms`);
    });
    const cors = corsHeaders(req);
    if (req.method === "GET" && req.url === "/healthz") {
      res.writeHead(200, { "Content-Type": "text/plain", ...cors });
      res.end("ok");
      return;
    }
    // Universal-link support for the Meta glasses registration callback.
    // The Wearables Developer Center requires an https universal link;
    // ours is https://pharos-nl.fly.dev/glasses. iOS fetches the AASA
    // file to verify the domain belongs to the app (Team ID + bundle ID
    // are public by design here).
    if (
      req.method === "GET" &&
      (req.url === "/.well-known/apple-app-site-association" ||
        req.url === "/apple-app-site-association")
    ) {
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "public, max-age=3600",
      });
      res.end(
        JSON.stringify({
          applinks: {
            apps: [],
            details: [
              {
                appIDs: ["JG5P9U7ZNQ.org.pharos.app"],
                appID: "JG5P9U7ZNQ.org.pharos.app",
                components: [{ "/": "/glasses*" }],
                paths: ["/glasses*"],
              },
            ],
          },
        }),
      );
      return;
    }
    if (req.method === "GET" && req.url?.startsWith("/glasses")) {
      // Fallback when the link opens in a browser instead of the app.
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        "<!doctype html><title>Pharos</title><p>Return to the Pharos app to finish connecting your glasses.</p>",
      );
      return;
    }
    // Static on-demand model files (depth .mlpackage trees + manifest).
    // Served from here because the app repo is private (raw.github 404s)
    // and this Fly app is infrastructure we already run. GETs are cheap;
    // no rate limit (the app size-verifies and resumes).
    if (req.method === "GET" && req.url?.startsWith("/models/")) {
      const rel = decodeURIComponent(req.url.slice("/models/".length));
      const file = path.join(MODELS_DIR, rel);
      // Path-traversal guard: the resolved path must stay inside MODELS_DIR.
      if (!file.startsWith(MODELS_DIR + path.sep)) {
        send(res, 404, cors, { error: "not_found" });
        return;
      }
      let stat;
      try {
        stat = await fsStat(file);
      } catch {
        send(res, 404, cors, { error: "not_found" });
        return;
      }
      if (!stat.isFile()) {
        send(res, 404, cors, { error: "not_found" });
        return;
      }
      // Model payload files are content-addressed-ish (new variants get
      // new paths) and safe to cache; manifest.json is a mutable index
      // and must not be.
      const cacheControl = rel.endsWith("manifest.json")
        ? "no-cache"
        : "public, max-age=86400";
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(stat.size),
        "Cache-Control": cacheControl,
        ...cors,
      });
      createReadStream(file).pipe(res);
      return;
    }
    if (req.method === "GET" && req.url?.startsWith("/route-logs")) {
      if (!logReadAllowed(req)) {
        send(res, 403, cors, { error: "forbidden" });
        return;
      }
      const file = path.join(await routeLogDir(), ROUTE_LOG_FILE);
      let stat;
      try {
        stat = await fsStat(file);
      } catch {
        res.writeHead(200, { "Content-Type": "application/x-ndjson", ...cors });
        res.end("");
        return;
      }
      res.writeHead(200, {
        "Content-Type": "application/x-ndjson",
        "Content-Length": String(stat.size),
        ...cors,
      });
      createReadStream(file).pipe(res);
      return;
    }
    if (
      req.method === "OPTIONS" &&
      (req.url === "/nl-route" || req.url === "/log-route")
    ) {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    const isNlRoute = req.method === "POST" && req.url === "/nl-route";
    const isLogRoute = req.method === "POST" && req.url === "/log-route";
    if (!isNlRoute && !isLogRoute) {
      send(res, 404, cors, { error: "not_found" });
      return;
    }

    const ip =
      req.headers["fly-client-ip"] ?? req.socket.remoteAddress ?? "unknown";
    const allow = isLogRoute ? allowLogRequest : allowRequest;
    if (!allow(String(ip))) {
      send(res, 429, cors, { error: "rate_limited" });
      return;
    }

    // Trip payloads carry a full route polyline + beacons, so /log-route
    // gets a much larger body ceiling than the one-utterance /nl-route.
    const maxBody = isLogRoute ? MAX_LOG_BODY_BYTES : 4096;
    let raw = "";
    req.setEncoding("utf8");
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > maxBody) {
        send(res, 400, cors, { error: "bad_request", message: "body too large" });
        req.destroy();
        return;
      }
    }
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      send(res, 400, cors, { error: "bad_request", message: "invalid JSON" });
      return;
    }
    const { status, json } = isLogRoute
      ? await handleLogRoute(body)
      : await handleNlRoute(body, llm);
    send(res, status, cors, json);
  });
}

// Only listen when run directly (tests import the handler instead).
if (import.meta.url === `file://${process.argv[1]}`) {
  createProxyServer().listen(PORT, () => {
    console.log(`pharos-nl listening on :${PORT}`);
  });
}
