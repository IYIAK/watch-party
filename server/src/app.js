// Request handling for the self-hosted backend.
//
// This is the same pipeline the Cloudflare Worker runs — same route table
// (worker/src/routes.js), same service (worker/src/room-service.js), same
// JSON/CORS contract — with the transport swapped out. The Worker entry stays
// on the Web `Request`/`Response` pair; here a plain object goes in and a plain
// object comes out, so the whole thing can be unit-tested without a socket.
//
// One thing this backend does that the Worker could not: `GET /rooms/:id/state`
// supports long polling. With `?wait=20&v=<version>` the request is held until
// the room changes, then answered immediately — that is what turns "wait for the
// next polling tick" into "learn about the pause in one round trip". See
// room-hub.js for why a Worker cannot do this without Durable Objects.

import { createRoomService, HttpError } from "../../worker/src/room-service.js";
import { CORS_HEADERS, matchRoute } from "../../worker/src/routes.js";
import { createRoomHub } from "./room-hub.js";

// Upper bound on how long a request may be held. Kept below Node's request
// timeout and below typical NAT idle timeouts (~30s), so a held request ends
// with a real response instead of a dropped connection.
const MAX_LONG_POLL_SECONDS = 25;

export function createApp(db) {
  const service = createRoomService(db);
  const hub = createRoomHub();

  async function getState(roomIdParam, key, query, signal) {
    const waitSeconds = clamp(Number(query.wait), 0, MAX_LONG_POLL_SECONDS);
    const clientVersion = query.v === undefined || query.v === "" ? null : Number(query.v);

    // Waiting is skipped when the caller has no version yet (the first request
    // after a page loads) — that one must return the current state at once.
    if (waitSeconds > 0 && Number.isFinite(clientVersion) && clientVersion === hub.version(key)) {
      // No `await` between reading the version and registering the waiter, so a
      // change cannot slip through the gap (single-threaded event loop).
      await hub.wait(key, waitSeconds * 1000, { ownerId: query.p || null, signal });
      // The client hung up while we were waiting: nothing left to send.
      if (signal && signal.aborted) return null;
    }

    const state = await service.getState(roomIdParam);
    return jsonResult({ ...state, version: hub.version(key) });
  }

  return async function handle({ method, pathname, query = {}, headers = {}, body = "", signal = null }) {
    if (method === "OPTIONS") {
      return { status: 204, headers: { ...CORS_HEADERS }, body: null };
    }

    // Liveness probe for the process manager and any uptime checker. It never
    // touches the database on purpose: a probe that reads SQLite would report
    // the disk as unhealthy whenever a write briefly holds the lock. The waiter
    // count is included because a leak there would otherwise be invisible.
    if (method === "GET" && pathname === "/health") {
      return jsonResult({ ok: true, waiters: hub.waiting() });
    }

    const route = matchRoute(method, pathname);
    const roomKey = route.roomId ? String(route.roomId).toUpperCase() : null;

    try {
      switch (route.name) {
        case "createRoom": {
          const created = await service.createRoom(readJson(headers, body));
          hub.notify(String(created.roomId).toUpperCase());
          return jsonResult(created, 201);
        }
        case "joinRoom": {
          const input = readJson(headers, body);
          const joined = await service.joinRoom(route.roomId, input);
          hub.notify(String(joined.roomId).toUpperCase(), joined.participantId);
          return jsonResult(joined);
        }
        case "resumeRoom": {
          const input = readJson(headers, body);
          const resumed = await service.resumeRoom(route.roomId, input);
          hub.notify(String(resumed.roomId).toUpperCase(), resumed.participantId);
          return jsonResult(resumed);
        }
        case "transferHost": {
          const input = readJson(headers, body);
          const result = await service.transferHost(route.roomId, input);
          hub.notify(roomKey, input.participantId);
          return jsonResult(result);
        }
        case "claimHost": {
          const input = readJson(headers, body);
          const result = await service.claimHost(route.roomId, input);
          hub.notify(roomKey, input.participantId);
          return jsonResult(result);
        }
        case "updateState": {
          const input = readJson(headers, body);
          const result = await service.updateState(route.roomId, input);
          // `ignored` means the write was rejected as stale (an in-flight report
          // from a tab that lost the handoff). Nothing changed, so nobody waiting
          // on this room should be woken — but it is worth a line, because a
          // client that keeps hitting this looks exactly like "the room stopped
          // updating".
          if (result.ignored) {
            console.warn(`updateState ${roomKey}: dropped as stale (epoch behind)`);
          } else {
            hub.notify(roomKey, input.participantId);
          }
          return jsonResult(result);
        }
        case "pingParticipant": {
          const input = readJson(headers, body);
          const result = await service.pingParticipant(route.roomId, input);
          // Presence does not change the roster, so nobody needs waking: a
          // long-poll waiter would only be told "still here". Leaving `notify`
          // out is deliberate — waking the room on every ping would turn a 10s
          // heartbeat into a 10s storm of long-poll restarts.
          return jsonResult(result);
        }
        case "leaveRoom": {
          const input = readJson(headers, body);
          const result = await service.leaveRoom(route.roomId, input);
          hub.notify(roomKey, input.participantId);
          return jsonResult(result);
        }
        case "removeParticipant": {
          const input = readJson(headers, body);
          const result = await service.removeParticipant(route.roomId, {
            ...input,
            participantId: route.participantId
          });
          // The id comes from the path, so there is no reporting participant to
          // skip: every waiter in the room should see the roster change.
          if (result.removed) hub.notify(roomKey);
          return jsonResult(result);
        }
        case "getState":
          return await getState(route.roomId, roomKey, query, signal);
        default:
          return jsonResult({ error: "Not found" }, 404);
      }
    } catch (error) {
      if (error instanceof HttpError) {
        // 403 on a write means the client's credential is out of date; it retries
        // on its own, but if it keeps happening the room looks frozen to users and
        // there would otherwise be no trace of it.
        if (error.status === 403) {
          console.warn(`${route.name} ${roomKey || ""}: 403 ${error.message}`);
        }
        return jsonResult({ error: error.message }, error.status);
      }
      console.error(error);
      return jsonResult({ error: "Internal server error" }, 500);
    }
  };
}

function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function readJson(headers, body) {
  const contentType = String(headers["content-type"] || "");
  if (!contentType.includes("application/json")) {
    throw new HttpError(400, "Expected application/json");
  }

  try {
    return JSON.parse(body);
  } catch {
    throw new HttpError(400, "Invalid JSON");
  }
}

function jsonResult(payload, status = 200) {
  return {
    status,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json; charset=utf-8"
    },
    body: JSON.stringify(payload)
  };
}
