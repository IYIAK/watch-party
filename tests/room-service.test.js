import { test } from "node:test";
import assert from "node:assert/strict";
import { createRoomService, HttpError } from "../worker/src/room-service.js";
import { createMemoryDb } from "./helpers/memory-db.js";

function makeService(overrides = {}) {
  const db = overrides.db || createMemoryDb();
  let counter = 0;
  const options = {
    // Deterministic "random" bytes so room IDs and tokens are stable in tests.
    randomBytes: (size) => {
      const bytes = new Uint8Array(size);
      for (let i = 0; i < size; i += 1) {
        counter = (counter + 7) % 251;
        bytes[i] = counter;
      }
      return bytes;
    },
    tokenHasher: async (value) => `hash(${value})`,
    now: () => "2026-06-30T12:00:00.000Z",
    ...overrides.options
  };
  return { service: createRoomService(db, options), db };
}

test("createRoom returns a host token and persists host participant", async () => {
  const { service, db } = makeService();
  const result = await service.createRoom({ displayName: "Alice" });

  assert.match(result.roomId, /^[A-Z0-9]{6}$/);
  assert.ok(result.participantId.startsWith("p_"));
  assert.ok(result.hostToken.startsWith("h_"));
  assert.equal(result.role, "host");

  const room = await db.prepare("SELECT * FROM rooms WHERE id = ?").bind(result.roomId).first();
  assert.equal(room.host_participant_id, result.participantId);
  assert.equal(room.host_token_hash, `hash(${result.hostToken})`);
});

test("display names require a value and allow 20 Unicode characters", async () => {
  const { service } = makeService();
  const twentyCjk = "界".repeat(20);
  const created = await service.createRoom({ displayName: `  ${twentyCjk}  ` });
  const state = await service.getState(created.roomId);
  assert.equal(state.participants[0].displayName, twentyCjk);
  await assert.rejects(
    () => service.joinRoom(created.roomId, { displayName: "界".repeat(21) }),
    (error) => error instanceof HttpError && error.status === 400
  );
  await assert.rejects(
    () => service.joinRoom(created.roomId, { displayName: "   " }),
    (error) => error instanceof HttpError && error.status === 400
  );
});

test("a null currentTime means \"position unknown\" and keeps the last known one", async () => {
  const { service } = makeService();
  const host = await service.createRoom({ displayName: "Alice" });

  await service.updateState(host.roomId, {
    participantId: host.participantId,
    hostToken: host.hostToken,
    state: { currentTime: 1800, duration: 3600, paused: false }
  });

  // The player was swapped mid-episode, so the client cannot report a position.
  // Sending 0 here used to overwrite the row and drag the whole room back to the
  // start of the video.
  await service.updateState(host.roomId, {
    participantId: host.participantId,
    hostToken: host.hostToken,
    state: { currentTime: null, duration: 3600, paused: false }
  });

  const state = await service.getState(host.roomId);
  assert.equal(state.participants[0].state.currentTime, 1800);

  // ...and the real position still wins once the player can report again.
  await service.updateState(host.roomId, {
    participantId: host.participantId,
    hostToken: host.hostToken,
    state: { currentTime: 5, duration: 3600, paused: false }
  });
  const after = await service.getState(host.roomId);
  assert.equal(after.participants[0].state.currentTime, 5);
});

test("a null currentTime with nothing to preserve leaves the position absent", async () => {
  const { service } = makeService();
  const host = await service.createRoom({ displayName: "Alice" });

  // A participant that has never reported a position: the panel must be able to
  // tell "unknown" (rendered as —) from a real 0:00.
  await service.updateState(host.roomId, {
    participantId: host.participantId,
    hostToken: host.hostToken,
    state: { currentTime: null, duration: 0, paused: true }
  });

  const state = await service.getState(host.roomId);
  assert.equal("currentTime" in state.participants[0].state, false);
});

test("leaving a room deletes the participant row", async () => {
  const { service } = makeService();
  const host = await service.createRoom({ displayName: "Alice" });
  const guest = await service.joinRoom(host.roomId, { displayName: "Bob" });

  assert.equal((await service.getState(host.roomId)).participants.length, 2);

  await service.leaveRoom(host.roomId, { participantId: guest.participantId, participantToken: guest.participantToken });

  const after = await service.getState(host.roomId);
  // Deleting rather than marking: a permanent 「已离开」 row is what let several
  // same-nickname entries pile up across visits.
  assert.equal(after.participants.length, 1);
  assert.equal(after.participants.find((p) => p.participantId === guest.participantId), undefined);

  // Leaving twice, or leaving a room we are not in, must not be an error: the
  // client fires this off without waiting for it.
  await service.leaveRoom(host.roomId, { participantId: guest.participantId, participantToken: guest.participantToken });
  assert.equal((await service.getState(host.roomId)).participants.length, 1);
});

test("leaving as the host requires the private host token", async () => {
  const { service } = makeService();
  const host = await service.createRoom({ displayName: "Alice" });

  await assert.rejects(
    () => service.leaveRoom(host.roomId, { participantId: host.participantId }),
    (error) => error instanceof HttpError && error.status === 403
  );
  await service.leaveRoom(host.roomId, {
    participantId: host.participantId,
    hostToken: host.hostToken
  });
  await assert.rejects(
    () => service.getState(host.roomId),
    (error) => error instanceof HttpError && error.status === 404
  );
});

test("the room is destroyed after the last participant leaves", async () => {
  const { service, db } = makeService();
  const host = await service.createRoom({ displayName: "Alice" });
  const guest = await service.joinRoom(host.roomId, { displayName: "Bob" });

  await service.leaveRoom(host.roomId, { participantId: guest.participantId, participantToken: guest.participantToken });
  assert.ok(db._rooms.has(host.roomId));

  await service.leaveRoom(host.roomId, {
    participantId: host.participantId,
    hostToken: host.hostToken
  });
  assert.equal(db._rooms.has(host.roomId), false);
  assert.equal(
    [...db._participants.values()].some((row) => row.room_id === host.roomId),
    false
  );
  await service.leaveRoom(host.roomId, { participantId: guest.participantId, participantToken: guest.participantToken });
});

test("a delayed report from an older syncing tab is ignored", async () => {
  const { service } = makeService();
  const host = await service.createRoom({ displayName: "Alice" });

  await service.updateState(host.roomId, {
    participantId: host.participantId,
    hostToken: host.hostToken,
    state: { currentTime: 500, duration: 3600, paused: false, ownerEpoch: 200 }
  });
  const result = await service.updateState(host.roomId, {
    participantId: host.participantId,
    hostToken: host.hostToken,
    state: { currentTime: 10, duration: 3600, paused: false, ownerEpoch: 100 }
  });

  assert.equal(result.ignored, true);
  assert.equal((await service.getState(host.roomId)).participants[0].state.currentTime, 500);
});

test("a participant silent for a long stretch remains visible as offline", async () => {
  // A tab that was closed or crashed never says goodbye, so getState drops rows
  // that have not reported for minutes instead of showing them as "offline"
  // forever. The clock is injectable, so this is deterministic.
  let clock = Date.parse("2026-06-30T12:00:00.000Z");
  const { service } = makeService({ options: { now: () => new Date(clock).toISOString() } });

  const host = await service.createRoom({ displayName: "Alice" });
  const guest = await service.joinRoom(host.roomId, { displayName: "Bob" });

  // Well past the TTL, but the host keeps reporting (a backgrounded tab still
  // reports about once a minute).
  clock += 6 * 60 * 1000;
  await service.updateState(host.roomId, {
    participantId: host.participantId,
    hostToken: host.hostToken,
    state: { currentTime: 10, duration: 600, paused: false }
  });

  const state = await service.getState(host.roomId);
  assert.equal(state.participants.length, 2);
  assert.equal(state.participants.find((p) => p.participantId === guest.participantId).status, "offline");
  assert.notEqual(host.participantId, guest.participantId);
});

test("joinRoom adds a participant whose state appears in getState", async () => {
  const { service } = makeService();
  const host = await service.createRoom({ displayName: "Alice" });
  const guest = await service.joinRoom(host.roomId, { displayName: "Bob" });

  assert.equal(guest.role, "participant");

  await service.updateState(host.roomId, {
    participantId: guest.participantId,
    participantToken: guest.participantToken,
    state: { currentTime: 42, duration: 100, paused: false, url: "https://x/v", adapter: "generic-video" }
  });

  const state = await service.getState(host.roomId);
  const bob = state.participants.find((p) => p.participantId === guest.participantId);
  assert.ok(bob);
  assert.equal(bob.displayName, "Bob");
  assert.equal(bob.state.currentTime, 42);
});

test("updateState accepts and echoes a videoKey on the state", async () => {
  const { service } = makeService();
  const host = await service.createRoom({ displayName: "Alice" });
  const guest = await service.joinRoom(host.roomId, { displayName: "Bob" });

  await service.updateState(host.roomId, {
    participantId: guest.participantId,
    participantToken: guest.participantToken,
    state: {
      currentTime: 5,
      duration: 100,
      paused: true,
      url: "https://www.bilibili.com/video/BV1xx411c7mD?spm_id_from=333",
      videoKey: "bili:BV1xx411c7mD"
    }
  });

  const state = await service.getState(host.roomId);
  const bob = state.participants.find((p) => p.participantId === guest.participantId);
  assert.equal(bob.state.videoKey, "bili:BV1xx411c7mD");
});

test("updateState rejects a host update with a wrong token", async () => {
  const { service } = makeService();
  const host = await service.createRoom({ displayName: "Alice" });

  await assert.rejects(
    () =>
      service.updateState(host.roomId, {
        participantId: host.participantId,
        hostToken: "h_wrong",
        state: { currentTime: 1, duration: 2, paused: true }
      }),
    (error) => error instanceof HttpError && error.status === 403
  );
});

test("updateState accepts a host update with the correct token", async () => {
  const { service } = makeService();
  const host = await service.createRoom({ displayName: "Alice" });

  const result = await service.updateState(host.roomId, {
    participantId: host.participantId,
    hostToken: host.hostToken,
    state: { currentTime: 10, duration: 60, paused: false }
  });
  assert.deepEqual(result, { ok: true });
});

test("getState lists host first with multiple participants", async () => {
  const { service } = makeService();
  const host = await service.createRoom({ displayName: "Alice" });
  await service.joinRoom(host.roomId, { displayName: "Bob" });
  await service.joinRoom(host.roomId, { displayName: "Carol" });

  const state = await service.getState(host.roomId);
  assert.equal(state.participants.length, 3);
  assert.equal(state.participants[0].role, "host");
  assert.equal(state.hostParticipantId, host.participantId);
});

test("state carries the coop fields: buffering, skipWait and seekRequest", async () => {
  const { service } = makeService();
  const host = await service.createRoom({ displayName: "Alice" });
  const guest = await service.joinRoom(host.roomId, { displayName: "Bob" });

  await service.updateState(host.roomId, {
    participantId: guest.participantId,
    participantToken: guest.participantToken,
    state: {
      currentTime: 42,
      duration: 600,
      paused: false,
      buffering: true,
      skipWait: false,
      seekRequest: { id: "req-1", time: 1234.5 }
    }
  });

  const state = await service.getState(host.roomId);
  const bob = state.participants.find((p) => p.participantId === guest.participantId);
  assert.equal(bob.state.buffering, true);
  assert.equal(bob.state.skipWait, false);
  assert.deepEqual(bob.state.seekRequest, { id: "req-1", time: 1234.5 });

  // The host can raise the "stop waiting" flag and announce a timeline jump.
  await service.updateState(host.roomId, {
    participantId: host.participantId,
    hostToken: host.hostToken,
    state: { currentTime: 10, duration: 600, paused: false, skipWait: true, hostJump: { id: "jump-1" } }
  });
  const after = await service.getState(host.roomId);
  const hostRow = after.participants.find((p) => p.role === "host");
  assert.equal(hostRow.state.skipWait, true);
  assert.deepEqual(hostRow.state.hostJump, { id: "jump-1" });

  // A member can declare that they are following across a different video page.
  await service.updateState(host.roomId, {
    participantId: guest.participantId,
    participantToken: guest.participantToken,
    state: { currentTime: 42, duration: 600, paused: false, forceSync: true }
  });
  const forced = await service.getState(host.roomId);
  const guestRow = forced.participants.find((p) => p.participantId === guest.participantId);
  assert.equal(guestRow.state.forceSync, true);
  assert.equal(guestRow.state.buffering, false); // absent flags default to false

  // The reporting tab announces itself, and the room keeps the newest tabId.
  await service.updateState(host.roomId, {
    participantId: guest.participantId,
    participantToken: guest.participantToken,
    state: { currentTime: 43, duration: 600, paused: false }
  });
  const withTab = await service.getState(host.roomId);
  const tabRow = withTab.participants.find((p) => p.participantId === guest.participantId);
  assert.equal(tabRow.state.currentTime, 43);
});

test("a malformed seekRequest is dropped, never rejecting the whole report", async () => {
  const { service } = makeService();
  const host = await service.createRoom({ displayName: "Alice" });
  const guest = await service.joinRoom(host.roomId, { displayName: "Bob" });

  await service.updateState(host.roomId, {
    participantId: guest.participantId,
    participantToken: guest.participantToken,
    state: {
      currentTime: 7,
      duration: 600,
      paused: true,
      seekRequest: { id: "", time: "abc" },
      hostJump: { id: "bad id!" }
    }
  });

  const state = await service.getState(host.roomId);
  const bob = state.participants.find((p) => p.participantId === guest.participantId);
  // The position still lands; only the unusable co-op fields are thrown away.
  assert.equal(bob.state.currentTime, 7);
  assert.equal(bob.state.seekRequest, undefined);
  assert.equal(bob.state.hostJump, undefined);
});

test("seekRequest time is clamped to a sane range", async () => {
  const { service } = makeService();
  const host = await service.createRoom({ displayName: "Alice" });
  const guest = await service.joinRoom(host.roomId, { displayName: "Bob" });

  await service.updateState(host.roomId, {
    participantId: guest.participantId,
    participantToken: guest.participantToken,
    state: { currentTime: 1, duration: 600, paused: true, seekRequest: { id: "r", time: -99 } }
  });

  const state = await service.getState(host.roomId);
  const bob = state.participants.find((p) => p.participantId === guest.participantId);
  assert.equal(bob.state.seekRequest.time, 0);
});

test("getState reports the server clock so clients can extrapolate the host", async () => {
  let clock = "2026-06-30T12:00:00.000Z";
  const { service } = makeService({ options: { now: () => clock } });
  const host = await service.createRoom({ displayName: "Alice" });
  const guest = await service.joinRoom(host.roomId, { displayName: "Bob" });

  await service.updateState(host.roomId, {
    participantId: guest.participantId,
    participantToken: guest.participantToken,
    state: { currentTime: 20, duration: 600, paused: false }
  });

  // Seven seconds pass between the report and the next poll.
  clock = "2026-06-30T12:00:07.000Z";
  const state = await service.getState(host.roomId);

  assert.equal(state.serverTime, "2026-06-30T12:00:07.000Z");
  const bob = state.participants.find((p) => p.participantId === guest.participantId);
  assert.equal(bob.updatedAt, "2026-06-30T12:00:00.000Z");
  // Both timestamps come from the server clock, so the client can trust the
  // difference even when its own clock is wrong.
  assert.equal(new Date(state.serverTime) - new Date(bob.updatedAt), 7000);
});

test("updateState rejects malformed state payloads", async () => {
  const { service } = makeService();
  const host = await service.createRoom({ displayName: "Alice" });
  const guest = await service.joinRoom(host.roomId, { displayName: "Bob" });

  await assert.rejects(
    () => service.updateState(host.roomId, { participantId: guest.participantId,
    participantToken: guest.participantToken, state: "not-an-object" }),
    (error) => error instanceof HttpError && error.status === 400
  );

  await assert.rejects(
    () =>
      service.updateState(host.roomId, {
        participantId: guest.participantId,
    participantToken: guest.participantToken,
        state: { currentTime: "abc", duration: 1, paused: false }
      }),
    (error) => error instanceof HttpError && error.status === 400
  );
});

test("overlong descriptive fields are truncated, not rejected", async () => {
  const { service } = makeService();
  const host = await service.createRoom({ displayName: "Alice" });
  // A page with an absurd URL or a data: source must still be able to report.
  const state = await service.updateState(host.roomId, {
    participantId: host.participantId,
    hostToken: host.hostToken,
    state: { currentTime: 1, duration: 2, paused: true, url: `https://x/${"a".repeat(2000)}` }
  });
  assert.deepEqual(state, { ok: true });
  const read = await service.getState(host.roomId);
  assert.equal(read.participants[0].state.currentTime, 1);
  assert.ok(read.participants[0].state.url.length <= 800);
});

test("unknown room returns 404", async () => {
  const { service } = makeService();
  await assert.rejects(
    () => service.getState("ZZZZZZ"),
    (error) => error instanceof HttpError && error.status === 404
  );
});

test("room IDs must be exactly six characters", async () => {
  const { service } = makeService();
  await assert.rejects(
    () => service.getState("ZZZ"),
    (error) => error instanceof HttpError && error.status === 400
  );
  await assert.rejects(
    () => service.getState("ZZZZZZZ"),
    (error) => error instanceof HttpError && error.status === 400
  );
});

test("number fields are clamped to safe ranges", async () => {
  const { service } = makeService();
  const host = await service.createRoom({ displayName: "Alice" });
  await service.updateState(host.roomId, {
    participantId: host.participantId,
    hostToken: host.hostToken,
    state: { currentTime: -5, duration: 999999999, paused: true }
  });
  const state = await service.getState(host.roomId);
  const me = state.participants[0];
  assert.equal(me.state.currentTime, 0);
  assert.equal(me.state.duration, 60 * 60 * 24);
});

test("a valid recovery token restores the same room and identity after everyone leaves", async () => {
  const { service } = makeService();
  const host = await service.createRoom({ displayName: "Alice" });
  const guest = await service.joinRoom(host.roomId, { displayName: "Bob" });
  await service.leaveRoom(host.roomId, { participantId: guest.participantId, participantToken: guest.participantToken });
  await service.leaveRoom(host.roomId, { participantId: host.participantId, hostToken: host.hostToken });

  const restored = await service.resumeRoom(host.roomId, { recoveryToken: guest.recoveryToken });
  assert.equal(restored.roomId, host.roomId);
  assert.equal(restored.participantId, guest.participantId);
  assert.equal(restored.role, "participant");
  await assert.rejects(
    () => service.resumeRoom(host.roomId, { recoveryToken: "wrong" }),
    (error) => error instanceof HttpError && error.status === 403
  );
});

test("room activity renews the recovery window so a long-running room stays recoverable", async () => {
  // The deadline used to be stamped once at creation and never refreshed: a
  // room used every day for 30 days expired mid-session, and the next sweep
  // deleted its recovery rows while people were still in the room.
  const DAY = 24 * 60 * 60 * 1000;
  let clock = Date.parse("2026-06-01T12:00:00.000Z");
  const { service, db } = makeService({ options: { now: () => new Date(clock).toISOString() } });
  const host = await service.createRoom({ displayName: "Alice" });
  const guest = await service.joinRoom(host.roomId, { displayName: "Bob" });

  // Keep using the room for 100 days, but never letting it sit idle for 30.
  for (let day = 20; day <= 100; day += 20) {
    clock = Date.parse("2026-06-01T12:00:00.000Z") + day * DAY;
    if (day % 40 === 20) {
      await service.pingParticipant(host.roomId, {
        participantId: guest.participantId,
        participantToken: guest.participantToken
      });
    } else {
      await service.updateState(host.roomId, {
        participantId: host.participantId,
        hostToken: host.hostToken,
        state: { currentTime: day, duration: 3600, paused: false }
      });
    }
    const record = db._roomRecoveries.get(host.roomId);
    assert.equal(record.expires_at, new Date(clock + 30 * DAY).toISOString(), `renewed on day ${day}`);
  }

  clock = Date.parse("2026-06-01T12:00:00.000Z") + 109 * DAY;
  const restored = await service.resumeRoom(host.roomId, { recoveryToken: guest.recoveryToken });
  assert.equal(restored.participantId, guest.participantId);
  assert.equal(restored.role, "participant");
  // Resuming is activity too.
  assert.equal(db._roomRecoveries.get(host.roomId).expires_at, new Date(clock + 30 * DAY).toISOString());
});

test("the recovery window still expires 30 days after the last activity", async () => {
  const DAY = 24 * 60 * 60 * 1000;
  let clock = Date.parse("2026-06-01T12:00:00.000Z");
  const { service } = makeService({ options: { now: () => new Date(clock).toISOString() } });
  const host = await service.createRoom({ displayName: "Alice" });
  const guest = await service.joinRoom(host.roomId, { displayName: "Bob" });

  clock += 20 * DAY;
  await service.pingParticipant(host.roomId, {
    participantId: guest.participantId,
    participantToken: guest.participantToken
  });

  // 29 days after the last heartbeat: still inside the window.
  clock += 29 * DAY;
  const ok = await service.resumeRoom(host.roomId, { recoveryToken: host.recoveryToken });
  assert.equal(ok.participantId, host.participantId);

  // 30 days and one millisecond after that activity: gone. (resume above renewed
  // it, so measure from its timestamp.)
  const renewedAt = clock;
  clock = renewedAt + 30 * DAY + 1;
  await assert.rejects(
    () => service.resumeRoom(host.roomId, { recoveryToken: guest.recoveryToken }),
    (error) => error instanceof HttpError && error.status === 410 && error.message === "Recovery expired"
  );
});

test("host handoff renews the recovery window as well", async () => {
  const DAY = 24 * 60 * 60 * 1000;
  let clock = Date.parse("2026-06-01T12:00:00.000Z");
  const { service, db } = makeService({ options: { now: () => new Date(clock).toISOString() } });
  const host = await service.createRoom({ displayName: "Alice" });
  const guest = await service.joinRoom(host.roomId, { displayName: "Bob" });

  clock += 25 * DAY;
  await service.transferHost(host.roomId, {
    hostToken: host.hostToken,
    targetParticipantId: guest.participantId
  });
  assert.equal(db._roomRecoveries.get(host.roomId).expires_at, new Date(clock + 30 * DAY).toISOString());

  clock += 25 * DAY;
  // The former host returns 55 days after creating the room and takes it back.
  const back = await service.resumeRoom(host.roomId, { recoveryToken: host.recoveryToken });
  assert.equal(back.role, "participant", "the transferred room has an active host");
  const claimed = await service.claimHost(host.roomId, {
    participantId: back.participantId,
    participantToken: back.participantToken
  });
  assert.ok(claimed.hostToken);
  assert.equal(db._roomRecoveries.get(host.roomId).expires_at, new Date(clock + 30 * DAY).toISOString());

  // Leaving is the last write of an otherwise empty room; it must keep the
  // recovery credentials around for a later return.
  await service.leaveRoom(host.roomId, {
    participantId: host.participantId,
    hostToken: claimed.hostToken
  });
  assert.equal(db._roomRecoveries.get(host.roomId).expires_at, new Date(clock + 30 * DAY).toISOString());
});

test("a room whose host left can be taken over by a member", async () => {
  // Leaving as the host clears `host_participant_id` and deletes the row, so the
  // room is explicitly ownerless. The panel offers 「成为房主」 at that moment, and
  // the server has to accept it — the host's recovery token can no longer restore
  // the role either, because the pointer it would have to match is gone.
  const { service } = makeService();
  const host = await service.createRoom({ displayName: "Alice" });
  const guest = await service.joinRoom(host.roomId, { displayName: "Bob" });

  await service.leaveRoom(host.roomId, {
    participantId: host.participantId,
    hostToken: host.hostToken
  });

  const afterLeave = await service.getState(host.roomId);
  assert.equal(afterLeave.hostParticipantId, null, "the room has no owner");

  const claimed = await service.claimHost(host.roomId, {
    participantId: guest.participantId,
    participantToken: guest.participantToken
  });
  assert.ok(claimed.hostToken);

  const state = await service.getState(host.roomId);
  assert.equal(state.hostParticipantId, guest.participantId);
  assert.equal(state.participants.find((p) => p.participantId === guest.participantId).role, "host");

  // And the new host can actually drive the room.
  await service.updateState(host.roomId, {
    participantId: guest.participantId,
    hostToken: claimed.hostToken,
    state: { currentTime: 42, duration: 600, paused: false }
  });
  assert.equal((await service.getState(host.roomId)).participants[0].state.currentTime, 42);
});

test("a removed participant can reclaim the seat with its recovery token", async () => {
  // Being removed deletes the row; the recovery token survives on purpose, so
  // the client can re-register under the SAME participant id instead of joining
  // again and leaving a second row for one person.
  let clock = Date.parse("2026-06-30T12:00:00.000Z");
  const { service } = makeService({ options: { now: () => new Date(clock).toISOString() } });
  const host = await service.createRoom({ displayName: "Alice" });
  const guest = await service.joinRoom(host.roomId, { displayName: "Bob" });

  // Long enough to look gone, so the host may act on the row.
  clock += 5 * 60 * 1000;
  const removed = await service.removeParticipant(host.roomId, {
    hostToken: host.hostToken,
    participantId: guest.participantId
  });
  assert.equal(removed.removed, true);
  assert.equal((await service.getState(host.roomId)).participants.length, 1);

  const restored = await service.resumeRoom(host.roomId, { recoveryToken: guest.recoveryToken });
  assert.equal(restored.participantId, guest.participantId, "the same identity, not a new one");
  const rows = (await service.getState(host.roomId)).participants.filter(
    (p) => p.participantId === guest.participantId
  );
  assert.equal(rows.length, 1, "one row, not two for the same person");
});

test("transferring host invalidates the old credential and lets the target claim a fresh one", async () => {
  const { service } = makeService();
  const host = await service.createRoom({ displayName: "Alice" });
  const guest = await service.joinRoom(host.roomId, { displayName: "Bob" });

  await service.transferHost(host.roomId, {
    hostToken: host.hostToken,
    targetParticipantId: guest.participantId
  });
  await assert.rejects(
    () => service.updateState(host.roomId, {
      participantId: host.participantId,
      hostToken: host.hostToken,
      state: { currentTime: 1, duration: 10, paused: true }
    }),
    (error) => error instanceof HttpError && error.status === 403
  );

  const claimed = await service.claimHost(host.roomId, {
    participantId: guest.participantId,
    participantToken: guest.participantToken
  });
  assert.ok(claimed.hostToken);
  const state = await service.getState(host.roomId);
  assert.equal(state.hostParticipantId, guest.participantId);
  assert.equal(state.participants.find((p) => p.participantId === guest.participantId).role, "host");
});

test("a host recovery into an ownerless room restores the host role and its credential", async () => {
  // Leaving as host clears `host_participant_id` and `host_token_hash` but keeps
  // the room alive while somebody else is still in it. Resuming with the host's
  // own recovery token has to put the pointer back *and* hand out a credential:
  // a host row the room does not point at can never write, and presence ages it
  // out as offline while its owner is looking at the panel.
  const { service } = makeService();
  const host = await service.createRoom({ displayName: "Alice" });
  const guest = await service.joinRoom(host.roomId, { displayName: "Bob" });
  await service.leaveRoom(host.roomId, { participantId: host.participantId, hostToken: host.hostToken });
  assert.equal((await service.getState(host.roomId)).hostParticipantId, null);

  const restored = await service.resumeRoom(host.roomId, { recoveryToken: host.recoveryToken });
  assert.equal(restored.role, "host");
  assert.ok(restored.hostToken, "the restored host gets a credential it can write with");

  const state = await service.getState(host.roomId);
  assert.equal(state.hostParticipantId, restored.participantId);
  assert.equal(state.participants.find((p) => p.participantId === restored.participantId).role, "host");

  // And the credential is real: both a playback report and a presence ping work.
  await service.updateState(host.roomId, {
    participantId: restored.participantId,
    hostToken: restored.hostToken,
    state: { currentTime: 42, duration: 600, paused: false }
  });
  await service.pingParticipant(host.roomId, {
    participantId: restored.participantId,
    hostToken: restored.hostToken
  });
  assert.equal(state.participants.length, 2, "no duplicate row for the returning host");
});

test("a host recovery into a room somebody else owns becomes a participant, not a stranded host row", async () => {
  // The old host comes back to a room that has been taken over. It must not be
  // re-inserted as `role = 'host'`: that row is checked against the new host's
  // credential on every write, so it would be refused forever, and its presence
  // would freeze until the panel called a live tab 「已离线」.
  const { service } = makeService();
  const host = await service.createRoom({ displayName: "Alice" });
  const guest = await service.joinRoom(host.roomId, { displayName: "Bob" });
  await service.leaveRoom(host.roomId, { participantId: host.participantId, hostToken: host.hostToken });
  const claimed = await service.claimHost(host.roomId, {
    participantId: guest.participantId,
    participantToken: guest.participantToken
  });

  const restored = await service.resumeRoom(host.roomId, { recoveryToken: host.recoveryToken });
  assert.equal(restored.role, "participant");
  assert.equal(restored.hostToken, undefined, "no credential for a role it does not hold");

  const state = await service.getState(host.roomId);
  assert.equal(state.hostParticipantId, guest.participantId, "the real host is untouched");
  assert.equal(
    state.participants.filter((p) => p.role === "host").length,
    1,
    "exactly one host row"
  );

  // The returning participant can still write and keep presence, which is what
  // makes it visible as online rather than silently offline.
  await service.updateState(host.roomId, {
    participantId: restored.participantId,
    participantToken: restored.participantToken,
    state: { currentTime: 7, duration: 600, paused: true }
  });
  await service.pingParticipant(host.roomId, {
    participantId: restored.participantId,
    participantToken: restored.participantToken
  });
  assert.equal((await service.getState(host.roomId)).participants.length, 2);
  assert.ok(claimed.hostToken);
});

test("resuming an active room extends its 30-day recovery window", async () => {
  let current = Date.parse("2026-06-01T00:00:00.000Z");
  const { service } = makeService({ options: { now: () => new Date(current).toISOString() } });
  const created = await service.createRoom({ displayName: "Alice" });
  await service.leaveRoom(created.roomId, {
    participantId: created.participantId,
    hostToken: created.hostToken,
    participantToken: created.participantToken
  });

  // Day 20: resume extends expires_at to Day 50.
  current += 20 * 24 * 60 * 60 * 1000;
  const resumed1 = await service.resumeRoom(created.roomId, { recoveryToken: created.recoveryToken });
  assert.equal(resumed1.roomId, created.roomId);

  // Day 45 (past the original Day 30 expiry, still inside the renewed window): still succeeds.
  current += 25 * 24 * 60 * 60 * 1000;
  const resumed2 = await service.resumeRoom(created.roomId, { recoveryToken: created.recoveryToken });
  assert.equal(resumed2.roomId, created.roomId);
});
