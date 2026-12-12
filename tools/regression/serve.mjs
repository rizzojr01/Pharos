/**
 * Local helper for the regression walk: lets the page running in the browser
 * fetch the harness files and post its results back to disk.
 *   GET  http://127.0.0.1:5199/get?f=harness.js   -> tools/regression/<f>
 *   POST http://127.0.0.1:5199/put?f=run.json     -> tools/regression/runs/<f>
 * Binds to 127.0.0.1 only. Usage: node tools/regression/serve.mjs
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const runs = path.join(here, "runs");
fs.mkdirSync(runs, { recursive: true });

http.createServer((req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "*");
  if (req.method === "OPTIONS") { res.end(); return; }
  const url = new URL(req.url, "http://localhost");
  const name = path.basename(url.searchParams.get("f") || "");
  if (!name) { res.statusCode = 400; res.end("need ?f="); return; }
  if (req.method === "GET") {
    const p = path.join(here, name);
    if (!fs.existsSync(p)) { res.statusCode = 404; res.end("not found"); return; }
    res.end(fs.readFileSync(p));
    return;
  }
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    fs.writeFileSync(path.join(runs, name), body);
    res.end(`ok ${body.length}`);
  });
}).listen(5199, "127.0.0.1", () => console.log("regression helper on 127.0.0.1:5199"));
