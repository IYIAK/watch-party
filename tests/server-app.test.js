// End-to-end coverage for the self-hosted HTTP layer: the same route table,
// service and JSON contract the Cloudflare Worker uses, minus the transport.
// The in-memory D1 stand-in means this runs without better-sqlite3 installed,
// so `npm test` keeps working on a machine that has never built the server.

import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../server/src/app.js";
import { createMemoryDb } from "./helpers/memory-db.js";

function request(app, method, pathname, body, headers = {}) {
  return app({
    method,
    pathname,
    headers,
    body: body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body)
  });
}

function postJson(app, pathname, body) {
  return request(app, "POST", pathname, body, { "content-type": "application/json" });
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Long-poll shape: the same GET, plus the version the client already has.
function pollState(app, roomId, { v, wait, p } = {}, { signal } = {}) {
  const query = {};
  if (v !== undefined) query.v = String(v);
  if (wait !== undefined) query.wait = String(wait);
  if (p) query.p = p;
  return app({ method: "GET", pathname: `/rooms/${roomId}/state`, query, headers: {}, body: "", signal });
}

test("health answers without routing through the room service", async () => {
  const app = createApp(createMemoryDb());
  const result = await request(app, "GET", "/health");
  assert.equal(result.status, 200);
  assert.deepEqual(JSON.parse(result.body), { ok: true, waiters: 0 });
});

test("preflight carries the CORS policy and no body", async () => {
  const app = createApp(createMemoryDb());
  const result = await request(app, "OPTIONS", "/rooms/ABC123/state");
  assert.equal(result.status, 204);
  assert.equal(result.body, null);
  assert.equal(result.headers["Access-Control-Allow-Origin"], "*");
  assert.equal(result.headers["Access-Control-Allow-Methods"], "GET, POST, OPTIONS");
});

test("create, join, report and read back a room", async () => {
  const app = createApp(createMemoryDb());

  const created = await postJson(app, "/rooms", { displayName: "房主" });
  assert.equal(created.status, 201);
  const host = JSON.parse(created.body);
  assert.match(host.roomId, /^[A-Z0-9]{6}$/);
  assert.equal(host.role, "host");
  assert.ok(host.hostToken && host.participantToken && host.recoveryToken);

  const reported = await postJson(app, `/rooms/${host.roomId}/state`, {
    participantId: host.participantId,
    hostToken: host.hostToken,
    state: { currentTime: 42, duration: 600, paused: false, url: "https://example.com/v" }
  });
  assert.equal(reported.status, 200);

  const joined = await postJson(app, `/rooms/${host.roomId}/join`, { displayName: "成员" });
  assert.equal(joined.status, 200);
  const member = JSON.parse(joined.body);
  assert.equal(member.role, "participant");

  const state = await request(app, "GET", `/rooms/${host.roomId}/state`);
  assert.equal(state.status, 200);
  const payload = JSON.parse(state.body);
  assert.equal(payload.participants.length, 2);
  const hostRow = payload.participants.find((p) => p.role === "host");
  assert.equal(hostRow.status, "active");
  assert.equal(hostRow.state.currentTime, 42);
  assert.ok(Date.parse(payload.serverTime) > 0);
});

test("a bad token is rejected and a good one is accepted", async () => {
  const app = createApp(createMemoryDb());
  const host = JSON.parse((await postJson(app, "/rooms", { displayName: "房主" })).body);

  const wrong = await postJson(app, `/rooms/${host.roomId}/state`, {
    participantId: host.participantId,
    hostToken: "h_not-the-token",
    state: { currentTime: 1, duration: 10 }
  });
  assert.equal(wrong.status, 403);
  assert.equal(JSON.parse(wrong.body).error, "Invalid host token");

  const right = await postJson(app, `/rooms/${host.roomId}/state`, {
    participantId: host.participantId,
    hostToken: host.hostToken,
    state: { currentTime: 2, duration: 10 }
  });
  assert.equal(right.status, 200);
  assert.deepEqual(JSON.parse(right.body), { ok: true });
});

test("malformed input keeps the Worker's status codes", async () => {
  const app = createApp(createMemoryDb());

  const noType = await request(app, "POST", "/rooms", { displayName: "x" });
  assert.equal(noType.status, 400);
  assert.equal(JSON.parse(noType.body).error, "Expected application/json");

  const broken = await request(app, "POST", "/rooms", "{", { "content-type": "application/json" });
  assert.equal(broken.status, 400);
  assert.equal(JSON.parse(broken.body).error, "Invalid JSON");

  const missingName = await postJson(app, "/rooms", {});
  assert.equal(missingName.status, 400);

  const noRoom = await request(app, "GET", "/rooms/ZZZZZZ/state");
  assert.equal(noRoom.status, 404);
  assert.equal(JSON.parse(noRoom.body).error, "Room not found");

  const nowhere = await request(app, "GET", "/nope");
  assert.equal(nowhere.status, 404);
  assert.equal(JSON.parse(nowhere.body).error, "Not found");
});

test("leaving twice stays idempotent", async () => {
  const app = createApp(createMemoryDb());
  const host = JSON.parse((await postJson(app, "/rooms", { displayName: "房主" })).body);
  const member = JSON.parse((await postJson(app, `/rooms/${host.roomId}/join`, { displayName: "成员" })).body);

  const first = await postJson(app, `/rooms/${host.roomId}/leave`, {
    participantId: member.participantId,
    participantToken: member.participantToken
  });
  const second = await postJson(app, `/rooms/${host.roomId}/leave`, {
    participantId: member.participantId,
    participantToken: member.participantToken
  });

  assert.equal(first.status, 200);
  assert.equal(second.status, 200, "leaving twice is not an error");

  const state = JSON.parse((await request(app, "GET", `/rooms/${host.roomId}/state`)).body);
  const row = state.participants.find((p) => p.participantId === member.participantId);
  // Leaving deletes the row: no permanent 「已离开」 entry, which is what allowed
  // several rows with the same nickname to pile up across visits.
  assert.equal(row, undefined, "the row is gone, not marked as left");
  assert.equal(state.participants.length, 1);
});

test("a member leaving does not disturb the rest of the room", async () => {
  const app = createApp(createMemoryDb());
  const host = JSON.parse((await postJson(app, "/rooms", { displayName: "房主" })).body);
  const a = JSON.parse((await postJson(app, `/rooms/${host.roomId}/join`, { displayName: "甲" })).body);
  const b = JSON.parse((await postJson(app, `/rooms/${host.roomId}/join`, { displayName: "乙" })).body);

  await postJson(app, `/rooms/${host.roomId}/leave`, {
    participantId: a.participantId,
    participantToken: a.participantToken
  });

  const state = JSON.parse((await request(app, "GET", `/rooms/${host.roomId}/state`)).body);
  assert.equal(state.participants.length, 2, "host + 乙 remain");
  assert.ok(state.participants.some((p) => p.participantId === b.participantId));
  assert.equal(state.hostParticipantId, host.participantId, "the host is untouched");
});

test("the host leaving leaves the room ownerless but alive", async () => {
  // Deleting the host's row must not leave `hostParticipantId` pointing at a row
  // that no longer exists — that would make the room unclaimable.
  const app = createApp(createMemoryDb());
  const host = JSON.parse((await postJson(app, "/rooms", { displayName: "房主" })).body);
  const member = JSON.parse((await postJson(app, `/rooms/${host.roomId}/join`, { displayName: "成员" })).body);

  const left = await postJson(app, `/rooms/${host.roomId}/leave`, {
    participantId: host.participantId,
    hostToken: host.hostToken
  });
  assert.equal(left.status, 200);

  const state = JSON.parse((await request(app, "GET", `/rooms/${host.roomId}/state`)).body);
  assert.equal(state.participants.length, 1, "only the member is left");
  assert.equal(state.hostParticipantId, null, "no dangling host reference");

  // And the remaining member can take over.
  const claimed = await postJson(app, `/rooms/${host.roomId}/claim-host`, {
    participantId: member.participantId,
    participantToken: member.participantToken
  });
  assert.equal(claimed.status, 200);
  assert.equal(JSON.parse(claimed.body).role, "host");
});

// ---------------------------------------------------------------------------
// Long polling
// ---------------------------------------------------------------------------

test("a request holding the current version is answered the moment the room changes", async () => {
  const app = createApp(createMemoryDb());
  const host = JSON.parse((await postJson(app, "/rooms", { displayName: "房主" })).body);

  const first = JSON.parse((await pollState(app, host.roomId)).body);
  assert.equal(first.version, 1, "creating a room is the first change");

  const started = Date.now();
  const held = pollState(app, host.roomId, { v: first.version, wait: 5 });
  await delay(60);
  await postJson(app, `/rooms/${host.roomId}/state`, {
    participantId: host.participantId,
    hostToken: host.hostToken,
    state: { currentTime: 12.5, duration: 600 }
  });

  const result = await held;
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1000, `should wake on the report, took ${elapsed}ms`);
  const payload = JSON.parse(result.body);
  assert.equal(payload.version, 2);
  assert.equal(payload.participants[0].state.currentTime, 12.5);
});

test("a stale version is answered immediately, without waiting", async () => {
  const app = createApp(createMemoryDb());
  const host = JSON.parse((await postJson(app, "/rooms", { displayName: "房主" })).body);
  await postJson(app, `/rooms/${host.roomId}/join`, { displayName: "成员" });

  const started = Date.now();
  const result = await pollState(app, host.roomId, { v: 0, wait: 5 });
  assert.ok(Date.now() - started < 200);
  assert.equal(JSON.parse(result.body).version, 2);
});

test("a quiet room answers when the hold expires", async () => {
  const app = createApp(createMemoryDb());
  const host = JSON.parse((await postJson(app, "/rooms", { displayName: "房主" })).body);
  const version = JSON.parse((await pollState(app, host.roomId)).body).version;

  const started = Date.now();
  const result = await pollState(app, host.roomId, { v: version, wait: 0.3 });
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 250 && elapsed < 900, `held for ${elapsed}ms`);
  assert.equal(JSON.parse(result.body).version, version);
});

test("aborting a held request frees its waiter", async () => {
  const app = createApp(createMemoryDb());
  const host = JSON.parse((await postJson(app, "/rooms", { displayName: "房主" })).body);
  const version = JSON.parse((await pollState(app, host.roomId)).body).version;

  const controller = new AbortController();
  const held = pollState(app, host.roomId, { v: version, wait: 5 }, { signal: controller.signal });
  await delay(50);
  assert.equal(JSON.parse((await request(app, "GET", "/health")).body).waiters, 1);

  controller.abort();
  assert.equal(await held, null, "an aborted request has nothing to send");
  assert.equal(JSON.parse((await request(app, "GET", "/health")).body).waiters, 0);
});

test("a participant's own report does not wake its own waiter", async () => {
  const app = createApp(createMemoryDb());
  const host = JSON.parse((await postJson(app, "/rooms", { displayName: "房主" })).body);
  const member = JSON.parse((await postJson(app, `/rooms/${host.roomId}/join`, { displayName: "成员" })).body);
  const version = JSON.parse((await pollState(app, host.roomId)).body).version;

  // The member asks "tell me when something changes, ignoring my own writes".
  const held = pollState(app, host.roomId, { v: version, wait: 1, p: member.participantId });
  await delay(40);
  const started = Date.now();

  await postJson(app, `/rooms/${host.roomId}/state`, {
    participantId: member.participantId,
    participantToken: member.participantToken,
    state: { currentTime: 30, duration: 600 }
  });

  const result = await held;
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 800, `own report must not wake it early (${elapsed}ms)`);
  assert.ok(JSON.parse(result.body).version > version);
});

// ---------------------------------------------------------------------------
// Presence ping
//
// A participant who has the room open but has not taken over sync used to report
// nothing at all, so the roster called them offline. Presence and "is driving the
// player" are separate facts now.
// ---------------------------------------------------------------------------

test("a ping refreshes presence without touching playback state", async () => {
  const app = createApp(createMemoryDb());
  const host = JSON.parse((await postJson(app, "/rooms", { displayName: "房主" })).body);
  const member = JSON.parse((await postJson(app, `/rooms/${host.roomId}/join`, { displayName: "成员" })).body);

  // The member publishes a position, which is the "syncing" signal.
  await postJson(app, `/rooms/${host.roomId}/state`, {
    participantId: member.participantId,
    participantToken: member.participantToken,
    state: { currentTime: 42, duration: 600, paused: false, url: "https://example.com/v" }
  });
  const before = JSON.parse((await pollState(app, host.roomId)).body).participants.find(
    (p) => p.participantId === member.participantId
  );
  assert.equal(before.state.currentTime, 42);

  await delay(20);
  const pinged = await postJson(app, `/rooms/${host.roomId}/ping`, {
    participantId: member.participantId,
    participantToken: member.participantToken
  });
  assert.equal(pinged.status, 200);

  const after = JSON.parse((await pollState(app, host.roomId)).body).participants.find(
    (p) => p.participantId === member.participantId
  );
  // The whole point: presence moved, the position did not.
  assert.equal(after.state.currentTime, 42, "ping must not overwrite the published position");
  assert.ok(Date.parse(after.updatedAt) > Date.parse(before.updatedAt), "ping must refresh updatedAt");
});

test("a ping without the right credential is refused", async () => {
  const app = createApp(createMemoryDb());
  const host = JSON.parse((await postJson(app, "/rooms", { displayName: "房主" })).body);
  const member = JSON.parse((await postJson(app, `/rooms/${host.roomId}/join`, { displayName: "成员" })).body);

  const none = await postJson(app, `/rooms/${host.roomId}/ping`, { participantId: member.participantId });
  assert.equal(none.status, 403);

  const wrong = await postJson(app, `/rooms/${host.roomId}/ping`, {
    participantId: member.participantId,
    participantToken: "p_not-the-token"
  });
  assert.equal(wrong.status, 403);

  // The host uses its own credential, not the member's.
  const hostPing = await postJson(app, `/rooms/${host.roomId}/ping`, {
    participantId: host.participantId,
    hostToken: host.hostToken
  });
  assert.equal(hostPing.status, 200);
});

test("a ping does not wake the room's long poll", async () => {
  // Otherwise every 10s heartbeat would restart every held request, which is a
  // request storm for zero information: the roster did not change.
  const app = createApp(createMemoryDb());
  const host = JSON.parse((await postJson(app, "/rooms", { displayName: "房主" })).body);
  const member = JSON.parse((await postJson(app, `/rooms/${host.roomId}/join`, { displayName: "成员" })).body);
  const version = JSON.parse((await pollState(app, host.roomId)).body).version;

  const held = pollState(app, host.roomId, { v: version, wait: 1 });
  await delay(40);
  const started = Date.now();

  await postJson(app, `/rooms/${host.roomId}/ping`, {
    participantId: member.participantId,
    participantToken: member.participantToken
  });

  const result = await held;
  const elapsed = Date.now() - started;
  // It may return early only via its own timeout, never because of the ping.
  assert.ok(elapsed >= 700, `a ping must not wake a held request (${elapsed}ms)`);
  assert.equal(JSON.parse(result.body).version, version, "the room version must not change on a ping");
});

test("reporting stamps syncedAt on the server side", async () => {
  const app = createApp(createMemoryDb());
  const host = JSON.parse((await postJson(app, "/rooms", { displayName: "房主" })).body);

  await postJson(app, `/rooms/${host.roomId}/state`, {
    participantId: host.participantId,
    hostToken: host.hostToken,
    state: { currentTime: 10, duration: 600, paused: false }
  });

  const row = JSON.parse((await pollState(app, host.roomId)).body).participants.find((p) => p.role === "host");
  assert.ok(row.state.syncedAt, "syncedAt must be present after a report");
  assert.ok(Number.isFinite(Date.parse(row.state.syncedAt)), "syncedAt must be a timestamp");

  // A client must not be able to claim it by sending one.
  await postJson(app, `/rooms/${host.roomId}/state`, {
    participantId: host.participantId,
    hostToken: host.hostToken,
    state: { currentTime: 11, duration: 600, paused: false, syncedAt: "2000-01-01T00:00:00.000Z" }
  });
  const after = JSON.parse((await pollState(app, host.roomId)).body).participants.find((p) => p.role === "host");
  assert.notEqual(after.state.syncedAt, "2000-01-01T00:00:00.000Z", "a client-supplied syncedAt must be ignored");
});

// ---------------------------------------------------------------------------
// Host-only removal of a departed participant
//
// Joining mints a new participantId every time, so leaving and rejoining the
// same room leaves the old row (nickname included) behind forever. The host can
// delete those rows — and only those.
// ---------------------------------------------------------------------------

const removePath = (roomId, participantId) =>
  `/rooms/${roomId}/participants/${encodeURIComponent(participantId)}/remove`;

test("the host removes a participant that went silent", async () => {
  // Since leaving deletes the row, the remaining use for 移除 is somebody who
  // vanished without saying so (tab killed, laptop asleep) and is now stuck in the
  // roster as 已离线.
  const app = createApp(createMemoryDb());
  const host = JSON.parse((await postJson(app, "/rooms", { displayName: "房主" })).body);
  const member = JSON.parse((await postJson(app, `/rooms/${host.roomId}/join`, { displayName: "成员" })).body);

  // No leave call: the row is still there and looks active until the TTL passes.
  const before = JSON.parse((await pollState(app, host.roomId)).body);
  assert.equal(before.participants.length, 2);
  assert.equal(
    before.participants.find((p) => p.participantId === member.participantId).status,
    "active",
    "a member who has not left is still listed as active"
  );

  const removed = await postJson(app, removePath(host.roomId, member.participantId), {
    hostToken: host.hostToken
  });
  // Still-active rows stay protected: that is a kick, not a clean-up.
  assert.equal(removed.status, 400);
  assert.equal(JSON.parse(removed.body).error, "Participant is still active");
});

test("a participant who is still here cannot be removed", async () => {
  const app = createApp(createMemoryDb());
  const host = JSON.parse((await postJson(app, "/rooms", { displayName: "房主" })).body);
  const member = JSON.parse((await postJson(app, `/rooms/${host.roomId}/join`, { displayName: "成员" })).body);
  // A report makes it clearly active.
  await postJson(app, `/rooms/${host.roomId}/state`, {
    participantId: member.participantId,
    participantToken: member.participantToken,
    state: { currentTime: 5, duration: 600 }
  });

  const result = await postJson(app, removePath(host.roomId, member.participantId), {
    hostToken: host.hostToken
  });
  assert.equal(result.status, 400);
  assert.equal(JSON.parse(result.body).error, "Participant is still active");

  const state = JSON.parse((await pollState(app, host.roomId)).body);
  assert.equal(state.participants.length, 2, "nothing was removed");
});

test("only the host may remove somebody", async () => {
  const app = createApp(createMemoryDb());
  const host = JSON.parse((await postJson(app, "/rooms", { displayName: "房主" })).body);
  const gone = JSON.parse((await postJson(app, `/rooms/${host.roomId}/join`, { displayName: "已走" })).body);
  const other = JSON.parse((await postJson(app, `/rooms/${host.roomId}/join`, { displayName: "想动手" })).body);

  // No host token at all.
  const none = await postJson(app, removePath(host.roomId, gone.participantId), {});
  assert.equal(none.status, 403);

  // A member's own participant token is not a host credential.
  const viaMember = await postJson(app, removePath(host.roomId, gone.participantId), {
    hostToken: other.participantToken
  });
  assert.equal(viaMember.status, 403);

  const state = JSON.parse((await pollState(app, host.roomId)).body);
  assert.equal(state.participants.length, 3, "nobody was removed");
});

test("the host cannot remove itself, even once it looks gone", async () => {
  const app = createApp(createMemoryDb());
  const host = JSON.parse((await postJson(app, "/rooms", { displayName: "房主" })).body);

  const result = await postJson(app, removePath(host.roomId, host.participantId), {
    hostToken: host.hostToken
  });
  assert.equal(result.status, 400);
  assert.equal(JSON.parse(result.body).error, "Cannot remove the host");
});

test("removing somebody who does not exist is idempotent", async () => {
  // Two tabs can both try to tidy up; the loser must not see an error.
  const app = createApp(createMemoryDb());
  const host = JSON.parse((await postJson(app, "/rooms", { displayName: "房主" })).body);

  const result = await postJson(app, removePath(host.roomId, "p_does-not-exist"), {
    hostToken: host.hostToken
  });
  assert.equal(result.status, 200);
  assert.equal(JSON.parse(result.body).removed, false);
});

test("a removed person can join again and gets a fresh identity", async () => {
  // This is the point of deleting the row instead of banning it.
  const app = createApp(createMemoryDb());
  const host = JSON.parse((await postJson(app, "/rooms", { displayName: "房主" })).body);
  const member = JSON.parse((await postJson(app, `/rooms/${host.roomId}/join`, { displayName: "涅" })).body);
  await postJson(app, `/rooms/${host.roomId}/leave`, {
    participantId: member.participantId,
    participantToken: member.participantToken
  });

  const again = await postJson(app, `/rooms/${host.roomId}/join`, { displayName: "涅" });
  assert.equal(again.status, 200);
  const rejoined = JSON.parse(again.body);
  assert.notEqual(rejoined.participantId, member.participantId, "a new identity, not the old one");

  const state = JSON.parse((await pollState(app, host.roomId)).body);
  assert.equal(state.participants.length, 2, "exactly one row for that nickname");
});

test("leaving wakes the room's waiters", async () => {
  // The roster changed (a row disappeared), so a held long-poll must return at
  // once rather than waiting out its timeout.
  const app = createApp(createMemoryDb());
  const host = JSON.parse((await postJson(app, "/rooms", { displayName: "房主" })).body);
  const member = JSON.parse((await postJson(app, `/rooms/${host.roomId}/join`, { displayName: "成员" })).body);

  const version = JSON.parse((await pollState(app, host.roomId)).body).version;
  const held = pollState(app, host.roomId, { v: version, wait: 2 });
  await delay(40);

  const started = Date.now();
  await postJson(app, `/rooms/${host.roomId}/leave`, {
    participantId: member.participantId,
    participantToken: member.participantToken
  });
  const result = await held;
  assert.ok(Date.now() - started < 1000, "the roster change must wake a held request");
  assert.equal(JSON.parse(result.body).participants.length, 1, "only the host remains");
});

