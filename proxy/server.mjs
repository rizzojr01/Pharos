/**
 * pharos-nl: tiny Claude proxy for natural-language route parsing.
 *
 * Holds ANTHROPIC_API_KEY server-side (Fly secret) so the app bundle
 * never contains it. One endpoint:
 *
 *   POST /nl-route  {utterance: string, near: [lon, lat] | null}
 *     -> 200 {intent, model} | 400 | 429 | 502
 *   GET  /healthz   -> 200 "ok"   (also used by the app as a pre-warm ping)
 *
 * The system prompt is pinned here (prompt-injection boundary — the
 * utterance only ever appears in the user turn) and max_tokens is
 * server-fixed (cost hygiene). Plain node:http; no framework.
 */
import { createServer } from "node:http";
import { createReadStream } from "node:fs";
import { stat as fsStat } from "node:fs/promises";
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

// CORS matters only for browser dev (vite); the app's CapacitorHttp
// requests go through native URLSession and skip CORS entirely.
const ALLOWED_ORIGINS = new Set([
  "capacitor://localhost",
  "https://localhost",
  "http://localhost:5173",
]);

// In-memory token bucket per client IP. Single-machine app, so no shared
// store needed. 10 requests/min, burst 3.
const BUCKET_CAPACITY = 3;
const REFILL_PER_MS = 10 / 60_000;
const buckets = new Map();
function allowRequest(ip, now = Date.now()) {
  let b = buckets.get(ip);
  if (!b) {
    b = { tokens: BUCKET_CAPACITY, at: now };
    buckets.set(ip, b);
  }
  b.tokens = Math.min(BUCKET_CAPACITY, b.tokens + (now - b.at) * REFILL_PER_MS);
  b.at = now;
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  return true;
}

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
          content: JSON.stringify({ utterance, user_location: near }),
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
    if (req.method === "OPTIONS" && req.url === "/nl-route") {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    if (req.method !== "POST" || req.url !== "/nl-route") {
      send(res, 404, cors, { error: "not_found" });
      return;
    }

    const ip =
      req.headers["fly-client-ip"] ?? req.socket.remoteAddress ?? "unknown";
    if (!allowRequest(String(ip))) {
      send(res, 429, cors, { error: "rate_limited" });
      return;
    }

    let raw = "";
    req.setEncoding("utf8");
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 4096) {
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
    const { status, json } = await handleNlRoute(body, llm);
    send(res, status, cors, json);
  });
}

// Only listen when run directly (tests import the handler instead).
if (import.meta.url === `file://${process.argv[1]}`) {
  createProxyServer().listen(PORT, () => {
    console.log(`pharos-nl listening on :${PORT}`);
  });
}
