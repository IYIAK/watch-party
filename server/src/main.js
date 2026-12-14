// Entry point of the self-hosted backend.
//
// Runs the same API the Cloudflare Worker exposes, on a plain Node process:
//   POST /rooms                     create a room
//   POST /rooms/:id/join            join
//   POST /rooms/:id/resume          resume from a recovery token
//   POST /rooms/:id/state           report playback (heartbeat)
//   GET  /rooms/:id/state           read room state
//   POST /rooms/:id/leave           leave
//   POST /rooms/:id/transfer        hand the host role over
//   POST /rooms/:id/claim-host      take a host role nobody is using
//   GET  /health                    liveness probe
//
// It listens on loopback by default and expects a reverse proxy in front to
// terminate TLS. Binding to 0.0.0.0 works, but then the X-Forwarded-For header
// is attacker-controlled and the rate limiter below becomes decorative.

import http from "node:http";
import { fileURLToPath } from "node:url";
import { createApp } from "./app.js";
import { CORS_HEADERS } from "../../worker/src/routes.js";
import { openDatabase } from "./sqlite-db.js";

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || "127.0.0.1";
const DB_PATH = process.env.DB_PATH || fileURLToPath(new URL("../data/watch-party.sqlite", import.meta.url));

const MAX_BODY_BYTES = 128 * 1024;
const RATE_WINDOW_MS = 10 * 1000;
// A following member polls every 1.5s and the owner reports every 5s, so a
// two-person room is under 2 requests/second. 120 per 10s leaves room for a
// household sharing one IP while still stopping a script from filling the disk.
const RATE_MAX = 120;
const ROOM_TTL_MS = 24 * 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 10 * 60 * 1000;

const { d1, raw } = openDatabase(DB_PATH);
const app = createApp(d1);

const buckets = new Map();

function isRateLimited(ip, now) {
  const bucket = buckets.get(ip);
  if (!bucket || bucket.resetAt <= now) {
    buckets.set(ip, { count: 1, resetAt: now + RATE_WINDOW_MS });
    return false;
  }
  bucket.count += 1;
  return bucket.count > RATE_MAX;
}

function clientIp(req) {
  const cf = req.headers["cf-connecting-ip"];
  if (typeof cf === "string" && cf) return cf;
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded) return forwarded.split(",")[0].trim();
  return req.socket.remoteAddress || "unknown";
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;

    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) tooLarge = true;
      else chunks.push(chunk);
    });
    req.on("end", () => {
      if (tooLarge) {
        const error = new Error("Request body too large");
        error.status = 413;
        reject(error);
        return;
      }
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });
}

function send(res, { status, headers, body }) {
  if (res.writableEnded) return;
  res.writeHead(status, headers);
  res.end(body ?? undefined);
}

function errorResponse(status, message) {
  return {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({ error: message })
  };
}

// Rooms whose last write is older than ROOM_TTL_MS are dead: every participant
// is dropped from the roster after 5 minutes of silence, and the recovery window
// recreates a room on demand. Without this sweep the table would grow forever,
// which is exactly the kind of thing a free Cloudflare plan never made you
// think about.
function sweep() {
  const nowMs = Date.now();
  const rooms = raw
    .prepare("DELETE FROM rooms WHERE updated_at < ?")
    .run(new Date(nowMs - ROOM_TTL_MS).toISOString());
  const recoveries = raw
    .prepare("DELETE FROM room_recoveries WHERE expires_at < ?")
    .run(new Date(nowMs).toISOString());

  if (rooms.changes || recoveries.changes) {
    console.log(`sweep: removed ${rooms.changes} rooms, ${recoveries.changes} expired recoveries`);
  }
}

const server = http.createServer(async (req, res) => {
  const now = Date.now();
  try {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

    // Probes are exempt: an uptime checker behind the same IP must not be able
    // to rate-limit the health endpoint out of service.
    if (url.pathname !== "/health" && isRateLimited(clientIp(req), now)) {
      send(res, errorResponse(429, "Too many requests"));
      return;
    }

    const body = await readBody(req);
    // A held long-poll request is abandoned by the browser when the tab is
    // closed or the page navigates. Abort it so the room's waiter set cannot
    // grow forever — that is the one leak long polling is prone to.
    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) controller.abort();
    });

    const result = await app({
      method: req.method || "GET",
      pathname: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: req.headers,
      body,
      signal: controller.signal
    });
    // Null means the client went away while the request was held.
    if (!result) return;
    send(res, result);
  } catch (error) {
    if (error && error.status === 413) {
      send(res, errorResponse(413, "Request body too large"));
      return;
    }
    console.error(error);
    send(res, errorResponse(500, "Internal server error"));
  }
});

server.listen(PORT, HOST, () => {
  console.log(`watch-party api listening on http://${HOST}:${PORT} (db: ${DB_PATH})`);
});

setInterval(sweep, SWEEP_INTERVAL_MS).unref();
setInterval(() => {
  const now = Date.now();
  for (const [ip, bucket] of buckets) if (bucket.resetAt <= now) buckets.delete(ip);
}, 60 * 1000).unref();

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close(() => {
      raw.close();
      process.exit(0);
    });
    // A heartbeat write can keep the event loop alive; do not wait forever.
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
