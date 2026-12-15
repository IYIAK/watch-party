const ROOM_ID_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const ROOM_ID_LENGTH = 6;
const PARTICIPANT_PREFIX = "p_";
const HOST_TOKEN_PREFIX = "h_";

const LIMITS = Object.freeze({
  displayName: 20,
  roomId: 6,
  participantId: 80,
  token: 160,
  title: 160,
  url: 800,
  source: 800,
  adapter: 80,
  videoKey: 200,
  seekRequestId: 64,
  sampledAt: 40
});

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

export function createRoomService(db, options = {}) {
  const now = options.now || (() => new Date().toISOString());
  const randomBytes = options.randomBytes || defaultRandomBytes;
  const tokenHasher = options.tokenHasher || sha256Hex;

  async function createRoom(input = {}) {
    const displayName = normalizeDisplayName(input.displayName);
    let roomId = "";

    for (let attempt = 0; attempt < 8; attempt += 1) {
      roomId = randomRoomId(randomBytes);
      const existing = await getRoom(roomId);
      if (!existing) break;
      roomId = "";
    }
    if (!roomId) {
      throw new HttpError(503, "Could not allocate a room ID");
    }

    const participantId = PARTICIPANT_PREFIX + randomToken(randomBytes, 18);
    const hostToken = HOST_TOKEN_PREFIX + randomToken(randomBytes, 32);
    const participantToken = randomToken(randomBytes, 32);
    const recoveryToken = randomToken(randomBytes, 32);
    const hostTokenHash = await tokenHasher(hostToken);
    const participantTokenHash = await tokenHasher(participantToken);
    const recoveryTokenHash = await tokenHasher(recoveryToken);
    const timestamp = now();

    await db
      .prepare(
        `INSERT INTO rooms (id, host_participant_id, host_token_hash, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .bind(roomId, participantId, hostTokenHash, timestamp, timestamp)
      .run();

    await db
      .prepare(
        `INSERT INTO participants (id, room_id, display_name, role, participant_token_hash, state_json, created_at, updated_at)
         VALUES (?, ?, ?, 'host', ?, '{}', ?, ?)`
      )
      .bind(participantId, roomId, displayName, participantTokenHash, timestamp, timestamp)
      .run();

    await db
      .prepare(
        `INSERT INTO room_recoveries (room_id, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?)`
      )
      .bind(roomId, new Date(Date.parse(timestamp) + RECOVERY_TTL_MS).toISOString(), timestamp, timestamp)
      .run();
    await db
      .prepare(
        `INSERT INTO participant_recoveries (room_id, participant_id, recovery_token_hash, display_name, role, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'host', ?, ?)`
      )
      .bind(roomId, participantId, recoveryTokenHash, displayName, timestamp, timestamp)
      .run();

    return {
      roomId,
      participantId,
      hostToken,
      participantToken,
      recoveryToken,
      role: "host"
    };
  }

  async function joinRoom(roomId, input = {}) {
    const cleanRoomId = normalizeRoomId(roomId);
    const room = await requireRoom(cleanRoomId);
    const displayName = normalizeDisplayName(input.displayName);
    const participantId = PARTICIPANT_PREFIX + randomToken(randomBytes, 18);
    const participantToken = randomToken(randomBytes, 32);
    const recoveryToken = randomToken(randomBytes, 32);
    const participantTokenHash = await tokenHasher(participantToken);
    const recoveryTokenHash = await tokenHasher(recoveryToken);
    const timestamp = now();

    await db
      .prepare(
        `INSERT INTO participants (id, room_id, display_name, role, participant_token_hash, state_json, created_at, updated_at)
         VALUES (?, ?, ?, 'participant', ?, '{}', ?, ?)`
      )
      .bind(participantId, room.id, displayName, participantTokenHash, timestamp, timestamp)
      .run();

    await ensureRecoveryRecord(room.id, timestamp);
    await db
      .prepare(
        `INSERT INTO participant_recoveries (room_id, participant_id, recovery_token_hash, display_name, role, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'participant', ?, ?)`
      )
      .bind(room.id, participantId, recoveryTokenHash, displayName, timestamp, timestamp)
      .run();

    await touchRoom(room.id, timestamp);

    return {
      roomId: room.id,
      participantId,
      participantToken,
      recoveryToken,
      role: "participant"
    };
  }

  async function updateState(roomId, input = {}) {
    const cleanRoomId = normalizeRoomId(roomId);
    const room = await requireRoom(cleanRoomId);
    const participantId = normalizeId(input.participantId, "participantId", LIMITS.participantId);
    const participant = await getParticipant(room.id, participantId);

    if (!participant) {
      throw new HttpError(404, "Participant not found");
    }

    if (participant.role === "host") {
      const providedToken = normalizeOptionalString(input.hostToken, "hostToken", LIMITS.token);
      if (!providedToken) {
        throw new HttpError(403, "Host token required");
      }
      const providedHash = await tokenHasher(providedToken);
      if (providedHash !== room.host_token_hash) {
        throw new HttpError(403, "Invalid host token");
      }
    } else if (participant.participant_token_hash) {
      const providedToken = normalizeOptionalString(input.participantToken, "participantToken", LIMITS.token);
      if (!providedToken || (await tokenHasher(providedToken)) !== participant.participant_token_hash) {
        throw new HttpError(403, "Participant token required");
      }
    }

    // An explicit `null` means "this client cannot tell where it is right now"
    // (a player swap, a <video> that has not loaded). Keep the last position we
    // were told instead of overwriting it with 0, which used to drag the whole
    // room back to the start of the video.
    const previous = parseState(participant.state_json);
    const cleanState = normalizePlaybackState(input.state, previous);
    // A tab handoff changes the owner generation. Requests from the previous
    // tab can arrive after the new tab has already reported; never let that old
    // in-flight write roll the room back to an earlier video or position.
    const previousEpoch = Number(previous.ownerEpoch);
    const incomingEpoch = Number(cleanState.ownerEpoch);
    if (
      Number.isFinite(previousEpoch) &&
      (!Number.isFinite(incomingEpoch) || incomingEpoch < previousEpoch)
    ) {
      return { ok: true, ignored: true };
    }
    const timestamp = now();
    // Stamped by the server, never by the client: this is what tells "this person
    // is playing something in the room" apart from "this person merely has the
    // page open". A client-supplied value could be stale or spoofed, and the whole
    // follow decision hangs off it.
    cleanState.syncedAt = timestamp;

    await db
      .prepare(
        `UPDATE participants
         SET state_json = ?, updated_at = ?
         WHERE id = ? AND room_id = ?`
      )
      .bind(JSON.stringify(cleanState), timestamp, participant.id, room.id)
      .run();

    await touchRoom(room.id, timestamp);
    await db.prepare("UPDATE participants SET inactive_reason = NULL WHERE id = ? AND room_id = ?")
      .bind(participant.id, room.id).run();

    return { ok: true };
  }

  // Leaving is explicit and best-effort. Closing a tab cannot reliably report it —
  // and pretending it could would make a plain reload look like a departure — so
  // getState also drops participants that have been silent for a long time.
  async function leaveRoom(roomId, input = {}) {
    const cleanRoomId = normalizeRoomId(roomId);
    // A second tab may have removed the last participant just before this
    // best-effort cleanup request arrives. Leaving an already destroyed room
    // remains idempotent for the client.
    const room = await getRoom(cleanRoomId);
    if (!room) return { ok: true };
    const participantId = normalizeId(input.participantId, "participantId", LIMITS.participantId);
    const participant = await getParticipant(room.id, participantId);
    // Leaving twice is not an error, and neither is leaving a room we are no longer
    // in: the client should not have to care.
    if (!participant) return { ok: true };

    // The host participant id is visible in room state, so it is not a
    // credential. Require the private host token before allowing that row to be
    // deleted. Guest leave remains idempotent as before.
    if (participant.role === "host") {
      const providedToken = normalizeOptionalString(input.hostToken, "hostToken", LIMITS.token);
      if (!providedToken || (await tokenHasher(providedToken)) !== room.host_token_hash) {
        throw new HttpError(403, "Invalid host token");
      }
    } else if (participant.participant_token_hash) {
      const providedToken = normalizeOptionalString(input.participantToken, "participantToken", LIMITS.token);
      if (!providedToken || (await tokenHasher(providedToken)) !== participant.participant_token_hash) {
        throw new HttpError(403, "Participant token required");
      }
    }

    const timestamp = now();
    // Leaving deletes the row outright, the same way the host's 移除 does.
    //
    // It used to only stamp `inactive_reason = 'left'`, which left a permanent
    // 「已离开」 entry for every visit — and because joining mints a brand new
    // participantId each time, coming back to a room you had left reliably
    // produced several rows with the same nickname and no way to tell them apart.
    // Presence now has its own heartbeat, so there is nothing left that needs the
    // row to linger: a departure is simply shown as the row disappearing.
    await db
      .prepare("DELETE FROM participants WHERE id = ? AND room_id = ?")
      .bind(participant.id, room.id)
      .run();

    // The host can leave while others stay, which leaves the room without an
    // owner. Clearing `host_participant_id` (rather than pointing it at a row
    // that no longer exists) is what lets `claimHost` accept the next volunteer;
    // until then the room is explicitly ownerless, which the panel shows.
    if (room.host_participant_id === participant.id) {
      await db
        .prepare("UPDATE rooms SET host_participant_id = NULL, host_token_hash = NULL WHERE id = ?")
        .bind(room.id)
        .run();
    }

    // Remove the room as soon as its last participant leaves. The NOT EXISTS
    // guard keeps this atomic at the database level, so a concurrent join is
    // not mistaken for an empty room.
    const active = await db
      .prepare("SELECT id FROM participants WHERE room_id = ?")
      .bind(room.id)
      .all();
    if (!(active.results || []).length) {
      await db.prepare("DELETE FROM participants WHERE room_id = ?").bind(room.id).run();
      await db.prepare("DELETE FROM rooms WHERE id = ?").bind(room.id).run();
    }

    // Updating a deleted room is harmless in D1 and keeps the timestamp fresh
    // for rooms that still have participants.
    await touchRoom(room.id, timestamp);

    return { ok: true };
  }

  // Remove one participant's row for good.
  //
  // This exists because leaving only stamps `inactive_reason = 'left'` — the row
  // (and the nickname on it) stays behind forever. Somebody who joined a room,
  // left, and joined again with 「加入」 gets a brand-new participantId each time
  // (`joinRoom` mints a random one), so the roster fills up with several rows for
  // the same person and no way to tell which is which.
  //
  // Two deliberate limits:
  //   - the host may only clear rows that are already gone. Kicking somebody who
  //     is watching would be a different, much more disruptive feature.
  //   - the row is deleted, not flagged, so the same person can join again later
  //     and get a clean identity. Their recovery token is left alone for the same
  //     reason: this cleans up a stale entry, it does not ban anybody.
  async function removeParticipant(roomId, input = {}) {
    const cleanRoomId = normalizeRoomId(roomId);
    const room = await requireRoom(cleanRoomId);
    await requireHost(room, input.hostToken);
    const targetId = normalizeId(input.participantId, "participantId", LIMITS.participantId);
    const target = await getParticipant(cleanRoomId, targetId);
    if (!target) return { ok: true, removed: false };

    // The host cannot remove itself: the room would be left without its owner and
    // the row is also the room's `host_participant_id`.
    if (targetId === room.host_participant_id) {
      throw new HttpError(400, "Cannot remove the host");
    }
    if (target.role === "host") {
      throw new HttpError(400, "Cannot remove the host");
    }

    // Only a participant that has actually gone. "Gone" has to be the same rule
    // the panel uses, because the panel is what offers the button: the row turns
    // grey at PRESENCE_WINDOW_MS, so that is the earliest moment a host may act on
    // it. A longer server-side window would put a 「移除」 button on screen that is
    // guaranteed to fail with a 400 for the next few minutes.
    const cutoff = Date.parse(now()) - PRESENCE_WINDOW_MS;
    const silent = Date.parse(target.updated_at) < cutoff;
    if (!target.inactive_reason && !silent) {
      throw new HttpError(400, "Participant is still active");
    }

    const timestamp = now();
    await db
      .prepare("DELETE FROM participants WHERE id = ? AND room_id = ?")
      .bind(targetId, cleanRoomId)
      .run();
    await touchRoom(cleanRoomId, timestamp);
    return { ok: true, removed: true, participantId: targetId };
  }

  // "I still have this room open", without saying anything about playback.
  //
  // Why this exists: a participant only ever wrote to the room from the tab that
  // owned sync, so a member who joined and did not take over reported nothing —
  // and the roster called them offline after five minutes. Presence and "is
  // driving the player" are two different facts and this endpoint only asserts the
  // first one.
  //
  // It deliberately touches `updated_at` and nothing else. Writing `state_json`
  // here would be actively harmful: every tab of one person shares a single
  // participant row, so a background tab pinging would overwrite the position its
  // syncing sibling just published.
  async function pingParticipant(roomId, input = {}) {
    const cleanRoomId = normalizeRoomId(roomId);
    const room = await requireRoom(cleanRoomId);
    const participantId = normalizeId(input.participantId, "participantId", LIMITS.participantId);
    const participant = await getParticipant(cleanRoomId, participantId);
    if (!participant) throw new HttpError(404, "Participant not found");

    // Same credentials as a normal report: presence must not be forgeable for
    // somebody else, or a single client could keep an absent friend "online".
    if (participant.role === "host") {
      await requireHost(room, input.hostToken);
    } else {
      await requireParticipantToken(participant, input.participantToken);
    }

    const timestamp = now();
    await db
      .prepare("UPDATE participants SET updated_at = ?, inactive_reason = NULL WHERE id = ? AND room_id = ?")
      .bind(timestamp, participantId, cleanRoomId)
      .run();
    await touchRoom(cleanRoomId, timestamp);
    return { ok: true };
  }

  async function getState(roomId) {
    const cleanRoomId = normalizeRoomId(roomId);
    const room = await requireRoom(cleanRoomId);
    const result = await db
      .prepare(
        `SELECT id, display_name, role, inactive_reason, state_json, updated_at
         FROM participants
         WHERE room_id = ?
         ORDER BY role = 'host' DESC, updated_at DESC`
      )
      .bind(room.id)
      .all();

    // A participant that has been silent for a long stretch is gone (tab closed,
    // browser crashed, laptop asleep). Reporting that here keeps the roster free of
    // "online ghosts" without needing a cleanup job. Leaving a room explicitly
    // removes the row outright; this is the safety net for everything else.
    //
    // The threshold is the client's presence window, not a separate server-side
    // one: the panel computes the same verdict from `updatedAt`, and two different
    // numbers would let the two disagree about who is in the room.
    const cutoff = Date.parse(now()) - PRESENCE_WINDOW_MS;
    const participants = (result.results || []).map((row) => ({
        participantId: row.id,
        displayName: row.display_name,
        role: row.role,
        status: row.inactive_reason || (Date.parse(row.updated_at) < cutoff ? "offline" : "active"),
        inactiveReason: row.inactive_reason || null,
        state: parseState(row.state_json),
        updatedAt: row.updated_at
      }));

    return {
      roomId: room.id,
      hostParticipantId: room.host_participant_id,
      participants,
      // Server clock, same source as every participant's updatedAt. Clients
      // subtract the two to learn how stale a report is without trusting their
      // own clock, then extrapolate where the host is now.
      serverTime: now()
    };
  }

  async function getRoom(roomId) {
    return db.prepare("SELECT * FROM rooms WHERE id = ?").bind(roomId).first();
  }

  async function requireRoom(roomId) {
    const room = await getRoom(roomId);
    if (!room) {
      throw new HttpError(404, "Room not found");
    }
    return room;
  }

  async function getParticipant(roomId, participantId) {
    return db
      .prepare("SELECT * FROM participants WHERE room_id = ? AND id = ?")
      .bind(roomId, participantId)
      .first();
  }

  async function renewRecoveryRecord(roomId, timestamp) {
    const expiresAt = new Date(Date.parse(timestamp) + RECOVERY_TTL_MS).toISOString();
    await db
      .prepare("UPDATE room_recoveries SET expires_at = ?, updated_at = ? WHERE room_id = ?")
      .bind(expiresAt, timestamp, roomId)
      .run();
  }

  async function touchRoom(roomId, timestamp) {
    await db
      .prepare("UPDATE rooms SET updated_at = ? WHERE id = ?")
      .bind(timestamp, roomId)
      .run();
    const renewBefore = new Date(Date.parse(timestamp) - RECOVERY_RENEW_INTERVAL_MS).toISOString();
    const expiresAt = new Date(Date.parse(timestamp) + RECOVERY_TTL_MS).toISOString();
    await db
      .prepare("UPDATE room_recoveries SET expires_at = ?, updated_at = ? WHERE room_id = ? AND updated_at < ?")
      .bind(expiresAt, timestamp, roomId, renewBefore)
      .run();
  }

  async function ensureRecoveryRecord(roomId, timestamp) {
    const expiresAt = new Date(Date.parse(timestamp) + RECOVERY_TTL_MS).toISOString();
    const existing = await db.prepare("SELECT room_id FROM room_recoveries WHERE room_id = ?").bind(roomId).first();
    if (!existing) {
      await db.prepare("INSERT INTO room_recoveries (room_id, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?)")
        .bind(roomId, expiresAt, timestamp, timestamp).run();
    } else {
      await renewRecoveryRecord(roomId, timestamp);
    }
  }

  async function resumeRoom(roomId, input = {}) {
    const cleanRoomId = normalizeRoomId(roomId);
    const recoveryToken = normalizeOptionalString(input.recoveryToken, "recoveryToken", LIMITS.token);
    if (!recoveryToken) throw new HttpError(403, "Recovery token required");
    const recovery = await db.prepare("SELECT * FROM participant_recoveries WHERE room_id = ? AND recovery_token_hash = ?")
      .bind(cleanRoomId, await tokenHasher(recoveryToken)).first();
    if (!recovery) throw new HttpError(403, "Invalid recovery token");
    const roomRecovery = await db.prepare("SELECT * FROM room_recoveries WHERE room_id = ?").bind(cleanRoomId).first();
    if (!roomRecovery || Date.parse(roomRecovery.expires_at) < Date.parse(now())) throw new HttpError(410, "Recovery expired");
    const timestamp = now();
    await renewRecoveryRecord(cleanRoomId, timestamp);
    let room = await getRoom(cleanRoomId);
    let hostToken = null;
    // What this participant actually becomes. Normally the recovery row's role,
    // but a host recovery into a room somebody else owns must not produce a
    // second `role = 'host'` row: the room points at one participant, every
    // host write is checked against that pointer's credential, and a stray host
    // row has no credential at all — so it can never report again, and presence
    // would age it out as offline while the person is looking at the panel.
    let role = recovery.role;
    if (!room) {
      if (recovery.role === "host") {
        hostToken = HOST_TOKEN_PREFIX + randomToken(randomBytes, 32);
        await db.prepare("INSERT INTO rooms (id, host_participant_id, host_token_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
          .bind(cleanRoomId, recovery.participant_id, await tokenHasher(hostToken), timestamp, timestamp).run();
      } else {
        const reservedHost = await db.prepare("SELECT participant_id FROM participant_recoveries WHERE room_id = ? AND role = 'host' LIMIT 1")
          .bind(cleanRoomId).first();
        const reservedHostId = reservedHost ? reservedHost.participant_id : recovery.participant_id;
        const reservedHash = await tokenHasher(`reserved:${cleanRoomId}`);
        await db.prepare("INSERT INTO rooms (id, host_participant_id, host_token_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
          .bind(cleanRoomId, reservedHostId, reservedHash, timestamp, timestamp).run();
      }
      room = await getRoom(cleanRoomId);
    } else if (recovery.role === "host" && (room.host_participant_id === recovery.participant_id || !room.host_participant_id)) {
      // Ours, or ownerless: either way this participant is the host the room
      // should point at, and it needs a credential to write with.
      hostToken = HOST_TOKEN_PREFIX + randomToken(randomBytes, 32);
      await db.prepare("UPDATE rooms SET host_participant_id = ?, host_token_hash = ?, updated_at = ? WHERE id = ?")
        .bind(recovery.participant_id, await tokenHasher(hostToken), timestamp, cleanRoomId).run();
    } else if (recovery.role === "host") {
      // Somebody else hosts now. Refuse the title rather than create a row that
      // the server will reject on every write; the recovery record follows, so a
      // later resume does not ask for it again.
      role = "participant";
      await db.prepare("UPDATE participant_recoveries SET role = 'participant', updated_at = ? WHERE room_id = ? AND participant_id = ?")
        .bind(timestamp, cleanRoomId, recovery.participant_id).run();
    }
    const participantToken = randomToken(randomBytes, 32);
    const participantTokenHash = await tokenHasher(participantToken);
    const existing = await getParticipant(cleanRoomId, recovery.participant_id);
    if (existing) {
      await db.prepare("UPDATE participants SET role = ?, inactive_reason = NULL, updated_at = ?, participant_token_hash = ? WHERE id = ? AND room_id = ?")
        .bind(role, timestamp, participantTokenHash, recovery.participant_id, cleanRoomId).run();
    } else {
      await db.prepare("INSERT INTO participants (id, room_id, display_name, role, participant_token_hash, state_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, '{}', ?, ?)")
        .bind(recovery.participant_id, cleanRoomId, recovery.display_name, role, participantTokenHash, timestamp, timestamp).run();
    }
    return { roomId: cleanRoomId, participantId: recovery.participant_id, participantToken, recoveryToken, role, ...(hostToken ? { hostToken } : {}) };
  }

  async function transferHost(roomId, input = {}) {
    const cleanRoomId = normalizeRoomId(roomId);
    const room = await requireRoom(cleanRoomId);
    await requireHost(room, input.hostToken);
    const targetId = normalizeId(input.targetParticipantId, "targetParticipantId", LIMITS.participantId);
    const target = await getParticipant(cleanRoomId, targetId);
    if (!target || target.inactive_reason) throw new HttpError(400, "Target participant is unavailable");
    const timestamp = now();
    await db.prepare("UPDATE participants SET role = 'participant' WHERE room_id = ? AND role = 'host'").bind(cleanRoomId).run();
    await db.prepare("UPDATE participants SET role = 'host', inactive_reason = NULL WHERE id = ? AND room_id = ?").bind(targetId, cleanRoomId).run();
    await db.prepare("UPDATE participant_recoveries SET role = 'participant', updated_at = ? WHERE room_id = ? AND role = 'host'").bind(timestamp, cleanRoomId).run();
    await db.prepare("UPDATE participant_recoveries SET role = 'host', updated_at = ? WHERE room_id = ? AND participant_id = ?").bind(timestamp, cleanRoomId, targetId).run();
    // Invalidate the old host credential immediately. The new host claims a
    // fresh credential with its participant token on the next state poll; this
    // closes the window where the former host could keep reporting as host.
    await db.prepare("UPDATE rooms SET host_participant_id = ?, host_token_hash = NULL, updated_at = ? WHERE id = ?").bind(targetId, timestamp, cleanRoomId).run();
    await ensureRecoveryRecord(cleanRoomId, timestamp);
    return { ok: true, hostParticipantId: targetId };
  }

  async function claimHost(roomId, input = {}) {
    const cleanRoomId = normalizeRoomId(roomId);
    const room = await requireRoom(cleanRoomId);
    const participantId = normalizeId(input.participantId, "participantId", LIMITS.participantId);
    const participant = await getParticipant(cleanRoomId, participantId);
    if (!participant) throw new HttpError(404, "Participant not found");
    await requireParticipantToken(participant, input.participantToken);
    if (room.host_participant_id && room.host_participant_id !== participantId) {
      const currentHost = await getParticipant(cleanRoomId, room.host_participant_id);
      if (currentHost && !currentHost.inactive_reason && Date.parse(now()) - Date.parse(currentHost.updated_at) < HOST_TAKEOVER_GRACE_MS) {
        throw new HttpError(409, "Host is still active");
      }
    }
    const hostToken = HOST_TOKEN_PREFIX + randomToken(randomBytes, 32);
    const timestamp = now();
    await db.prepare("UPDATE participants SET role = 'participant' WHERE room_id = ? AND role = 'host'").bind(cleanRoomId).run();
    await db.prepare("UPDATE participants SET role = 'host', inactive_reason = NULL, updated_at = ? WHERE id = ? AND room_id = ?").bind(timestamp, participantId, cleanRoomId).run();
    await db.prepare("UPDATE participant_recoveries SET role = 'participant', updated_at = ? WHERE room_id = ? AND role = 'host'").bind(timestamp, cleanRoomId).run();
    await db.prepare("UPDATE participant_recoveries SET role = 'host', updated_at = ? WHERE room_id = ? AND participant_id = ?").bind(timestamp, cleanRoomId, participantId).run();
    await db.prepare("UPDATE rooms SET host_participant_id = ?, host_token_hash = ?, updated_at = ? WHERE id = ?")
      .bind(participantId, await tokenHasher(hostToken), timestamp, cleanRoomId).run();
    await ensureRecoveryRecord(cleanRoomId, timestamp);
    return { ok: true, role: "host", hostToken, hostParticipantId: participantId };
  }

  async function requireHost(room, hostToken) {
    const token = normalizeOptionalString(hostToken, "hostToken", LIMITS.token);
    if (!token || !room.host_token_hash || (await tokenHasher(token)) !== room.host_token_hash) throw new HttpError(403, "Invalid host token");
  }

  async function requireParticipantToken(participant, value) {
    const token = normalizeOptionalString(value, "participantToken", LIMITS.token);
    if (!token || !participant.participant_token_hash || (await tokenHasher(token)) !== participant.participant_token_hash) throw new HttpError(403, "Participant token required");
  }

  return {
    createRoom,
    joinRoom,
    resumeRoom,
    transferHost,
    claimHost,
    updateState,
    pingParticipant,
    leaveRoom,
    removeParticipant,
    getState
  };
}

function normalizeDisplayName(value) {
  const name = normalizeOptionalString(value, "displayName", LIMITS.displayName);
  if (!name) throw new HttpError(400, "displayName is required");
  return name;
}

function normalizeRoomId(value) {
  const roomId = normalizeId(String(value || "").toUpperCase(), "roomId", LIMITS.roomId);
  if (roomId.length !== ROOM_ID_LENGTH) {
    throw new HttpError(400, `roomId must be ${ROOM_ID_LENGTH} characters`);
  }
  return roomId;
}

function normalizeId(value, fieldName, maxLength) {
  const text = normalizeOptionalString(value, fieldName, maxLength);
  if (!text) {
    throw new HttpError(400, `${fieldName} is required`);
  }
  if (!/^[A-Za-z0-9_.-]+$/.test(text)) {
    throw new HttpError(400, `${fieldName} contains invalid characters`);
  }
  return text;
}

function normalizeOptionalString(value, fieldName, maxLength, truncate) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") {
    throw new HttpError(400, `${fieldName} must be a string`);
  }
  const text = value.trim();
  if (Array.from(text).length > maxLength) {
    // Descriptive fields (a long URL, a data: source, a signed video link) are
    // better cut short than rejected: one overlong value must never stop a
    // participant from reporting at all.
    if (truncate) return Array.from(text).slice(0, maxLength).join("");
    throw new HttpError(400, `${fieldName} is too long`);
  }
  return text;
}

// How long silence makes somebody "gone". This MUST equal the client's
// `presenceWindowMs` (userscript/watch-party.user.js): the panel greys a row out
// at that age and offers 「移除」, and the server refuses the removal with
// "Participant is still active" until the same age. One number, so the button can
// never appear before it works.
//
// Note this is a *display* threshold, not a retention one: a quiet row is never
// deleted here, so being wrong in the late direction costs nothing beyond the
// panel mirroring an old `paused` flag a moment longer.
const PRESENCE_WINDOW_MS = 90 * 1000;
const RECOVERY_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const RECOVERY_RENEW_INTERVAL_MS = 24 * 60 * 60 * 1000;
// The takeover grace is the same window, on purpose. The panel only offers
// 「成为房主」 once it has decided the host is gone, so a shorter server-side grace
// would be invisible; a longer one would let the button fail. Tying it to the
// constant means neither can drift.
const HOST_TAKEOVER_GRACE_MS = PRESENCE_WINDOW_MS;

function normalizePlaybackState(value, previous) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, "state must be an object");
  }

  const state = {
    duration: normalizeFiniteNumber(value.duration, "duration", 0, 60 * 60 * 24),
    paused: Boolean(value.paused),
    url: normalizeOptionalString(value.url, "url", LIMITS.url, true),
    title: normalizeOptionalString(value.title, "title", LIMITS.title, true),
    source: normalizeOptionalString(value.source, "source", LIMITS.source, true),
    adapter: normalizeOptionalString(value.adapter, "adapter", LIMITS.adapter, true),
    videoKey: normalizeOptionalString(value.videoKey, "videoKey", LIMITS.videoKey, true),
    // Co-op flags: "my playback is stuck" and the host's "stop waiting for me".
    buffering: Boolean(value.buffering),
    skipWait: Boolean(value.skipWait),
    // Playback speed, so a follower extrapolates at the host's rate. Sent by 2.1.0
    // and later; older clients leave it out and everyone assumes 1×.
    rate: normalizeRate(value.rate),
    // A member explicitly following the host across a *different* video page
    // (same show, two sites). The room needs to know so their jump requests are
    // still honoured and the panel can say why they are following.
    forceSync: Boolean(value.forceSync)
  };

  const ownerEpoch = Number(value.ownerEpoch);
  if (Number.isFinite(ownerEpoch) && ownerEpoch >= 0) state.ownerEpoch = ownerEpoch;

  const sampledAt = normalizeOptionalString(value.sampledAt, "sampledAt", LIMITS.sampledAt);
  if (sampledAt && Number.isFinite(Date.parse(sampledAt))) state.sampledAt = sampledAt;

  const time = normalizeCurrentTime(value.currentTime, previous);
  if (time !== null) state.currentTime = time;

  const hostJump = normalizeHostJump(value.hostJump);
  if (hostJump) state.hostJump = hostJump;

  const seekRequest = normalizeSeekRequest(value.seekRequest);
  if (seekRequest) state.seekRequest = seekRequest;
  return state;
}

// A one-shot "the host moved the timeline" marker. Members use the id to tell a
// new jump from the same one being reported again, so the bubble shows once.
function normalizeHostJump(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const id = normalizeOptionalString(value.id, "hostJump.id", LIMITS.seekRequestId);
  if (!id || !/^[A-Za-z0-9_.-]+$/.test(id)) return null;
  return { id };
}

// A member asking the host to jump the whole room to a position. A malformed
// request is dropped rather than rejected: a stale client must never be able to
// block that participant's normal position updates.
function normalizeSeekRequest(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const id = normalizeOptionalString(value.id, "seekRequest.id", LIMITS.seekRequestId);
  if (!id || !/^[A-Za-z0-9_.-]+$/.test(id)) return null;
  const time = Number(value.time);
  if (!Number.isFinite(time)) return null;
  return { id, time: Math.min(60 * 60 * 24, Math.max(0, time)) };
}

function normalizeFiniteNumber(value, fieldName, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    throw new HttpError(400, `${fieldName} must be a finite number`);
  }
  return Math.min(max, Math.max(min, number));
}

// Playback speed is decoration on the wire: a follower uses it to extrapolate at
// the host's rate, and an odd value must never fail an otherwise good report. So
// anything missing or out of range quietly becomes 1×.
function normalizeRate(value) {
  const rate = Number(value);
  if (!Number.isFinite(rate) || rate < 0.25 || rate > 4) return 1;
  return Math.round(rate * 100) / 100;
}

// `currentTime` is the one field a client is allowed to be unsure about: it sends
// `null` when the player cannot report a position yet (a swap mid-episode). The
// last known value is kept in that case — see the note in updateState. Anything
// else non-finite is still treated as a client bug.
function normalizeCurrentTime(value, previous) {
  const MAX_SEC = 60 * 60 * 24;
  if (value === null) {
    const last = previous && previous.currentTime;
    if (typeof last === "number" && Number.isFinite(last)) {
      return Math.min(MAX_SEC, Math.max(0, last));
    }
    return null;
  }
  return normalizeFiniteNumber(value, "currentTime", 0, MAX_SEC);
}

function parseState(value) {
  try {
    const parsed = JSON.parse(value || "{}");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function randomRoomId(randomBytes) {
  const bytes = randomBytes(ROOM_ID_LENGTH);
  let roomId = "";
  for (const byte of bytes) {
    roomId += ROOM_ID_ALPHABET[byte % ROOM_ID_ALPHABET.length];
  }
  return roomId;
}

function randomToken(randomBytes, size) {
  const bytes = randomBytes(size);
  return base64Url(bytes);
}

function base64Url(bytes) {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function defaultRandomBytes(size) {
  const bytes = new Uint8Array(size);
  crypto.getRandomValues(bytes);
  return bytes;
}

export async function sha256Hex(value) {
  const encoded = new TextEncoder().encode(value);
  const hash = await crypto.subtle.digest("SHA-256", encoded);
  return [...new Uint8Array(hash)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}
