// Minimal in-memory stand-in for the Cloudflare D1 prepared-statement API.
// It does NOT implement general SQL; it pattern-matches only the specific
// statements that room-service.js issues, which keeps the tests honest about
// the real query surface without pulling in a SQLite dependency.

export function createMemoryDb() {
  const rooms = new Map();
  const participants = new Map();
  const roomRecoveries = new Map();
  const participantRecoveries = new Map();

  function prepare(sql) {
    const text = sql.replace(/\s+/g, " ").trim();
    return new Statement(text, { rooms, participants, roomRecoveries, participantRecoveries });
  }

  return { prepare, _rooms: rooms, _participants: participants, _roomRecoveries: roomRecoveries, _participantRecoveries: participantRecoveries };
}

class Statement {
  constructor(sql, tables) {
    this.sql = sql;
    this.tables = tables;
    this.params = [];
  }

  bind(...params) {
    this.params = params;
    return this;
  }

  async run() {
    return this._exec();
  }

  async first() {
    const rows = this._select();
    return rows.length ? rows[0] : null;
  }

  async all() {
    return { results: this._select() };
  }

  _exec() {
    const { rooms, participants } = this.tables;
    const sql = this.sql;
    const p = this.params;

    if (sql.startsWith("INSERT INTO rooms")) {
      const [id, host_participant_id, host_token_hash, created_at, updated_at] = p;
      rooms.set(id, { id, host_participant_id, host_token_hash, created_at, updated_at });
      return { success: true };
    }

    if (sql.startsWith("INSERT INTO participants")) {
      // VALUES (?, ?, ?, 'host'|'participant', '{}', ?, ?) — or a bound role,
      // which `resumeRoom` uses because the role it recovers with may have to be
      // corrected (a host returning to a room somebody else now owns).
      const literalRole = sql.includes("'host'") ? "host" : sql.includes("'participant'") ? "participant" : null;
      const role = literalRole || p[3];
      const [id, room_id, display_name, participant_token_hash, created_at, updated_at] = literalRole
        ? p
        : [p[0], p[1], p[2], p[4], p[5], p[6]];
      participants.set(id, {
        id,
        room_id,
        display_name,
        role,
        participant_token_hash,
        inactive_reason: null,
        state_json: "{}",
        created_at,
        updated_at
      });
      return { success: true };
    }

    if (sql.startsWith("INSERT INTO room_recoveries")) {
      const [room_id, expires_at, created_at, updated_at] = p;
      this.tables.roomRecoveries.set(room_id, { room_id, expires_at, created_at, updated_at });
      return { success: true };
    }

    if (sql.startsWith("INSERT INTO participant_recoveries")) {
      const [room_id, participant_id, recovery_token_hash, display_name, created_at, updated_at] = p;
      this.tables.participantRecoveries.set(`${room_id}:${participant_id}`, { room_id, participant_id, recovery_token_hash, display_name, role: sql.includes("'host'") ? "host" : "participant", created_at, updated_at });
      return { success: true };
    }

    if (sql.startsWith("UPDATE participants SET state_json")) {
      const [state_json, updated_at, id, room_id] = p;
      const row = participants.get(id);
      if (row && row.room_id === room_id) {
        row.state_json = state_json;
        row.updated_at = updated_at;
      }
      return { success: true };
    }

    if (sql.startsWith("UPDATE participants SET inactive_reason = NULL")) {
      const [id, room_id] = p; const row = participants.get(id);
      if (row && row.room_id === room_id) row.inactive_reason = null;
      return { success: true };
    }

    if (sql.startsWith("UPDATE participants SET inactive_reason = 'left'")) {
      const [updated_at, id, room_id] = p; const row = participants.get(id);
      if (row && row.room_id === room_id) { row.inactive_reason = "left"; row.updated_at = updated_at; }
      return { success: true };
    }

    if (sql.startsWith("UPDATE participants SET inactive_reason = NULL, updated_at")) {
      const [updated_at, participant_token_hash, id, room_id] = p; const row = participants.get(id);
      if (row && row.room_id === room_id) { row.inactive_reason = null; row.updated_at = updated_at; row.participant_token_hash = participant_token_hash; }
      return { success: true };
    }

    // Presence ping: refreshes the timestamp only. Note the column order — this
    // is `SET updated_at = ?, inactive_reason = NULL`, the reverse of the resume
    // statement above, so it needs its own branch rather than sharing one.
    if (sql.startsWith("UPDATE participants SET updated_at = ?, inactive_reason = NULL")) {
      const [updated_at, id, room_id] = p; const row = participants.get(id);
      if (row && row.room_id === room_id) { row.updated_at = updated_at; row.inactive_reason = null; }
      return { success: true };
    }

    if (sql.startsWith("DELETE FROM participants WHERE room_id = ?")) {
      const [room_id] = p; for (const [id, row] of participants) if (row.room_id === room_id) participants.delete(id);
      return { success: true };
    }

    if (sql.startsWith("DELETE FROM rooms WHERE id = ?")) {
      rooms.delete(p[0]); return { success: true };
    }

    if (sql.startsWith("DELETE FROM participants WHERE id = ? AND room_id = ?")) {
      const [id, room_id] = p;
      const row = participants.get(id);
      if (row && row.room_id === room_id) participants.delete(id);
      return { success: true };
    }

    if (
      sql.startsWith(
        "DELETE FROM rooms WHERE id = ? AND NOT EXISTS (SELECT 1 FROM participants WHERE room_id = ?)"
      )
    ) {
      const [id, room_id] = p;
      const hasParticipants = [...participants.values()].some((row) => row.room_id === room_id);
      if (hasParticipants) return { success: true, meta: { changes: 0 } };
      const deleted = rooms.delete(id);
      return { success: true, meta: { changes: deleted ? 1 : 0 } };
    }

    if (sql.startsWith("UPDATE rooms SET updated_at")) {
      const [updated_at, id] = p;
      const row = rooms.get(id);
      if (row) row.updated_at = updated_at;
      return { success: true };
    }

    if (sql.startsWith("UPDATE room_recoveries SET updated_at")) {
      const [updated_at, room_id] = p; const row = this.tables.roomRecoveries.get(room_id); if (row) row.updated_at = updated_at; return { success: true };
    }

    if (sql.startsWith("UPDATE room_recoveries SET expires_at")) {
      const [expires_at, updated_at, room_id, renewBefore] = p;
      const row = this.tables.roomRecoveries.get(room_id);
      if (row && (renewBefore === undefined || row.updated_at < renewBefore)) {
        row.expires_at = expires_at;
        row.updated_at = updated_at;
      }
      return { success: true };
    }

    if (sql.startsWith("UPDATE participant_recoveries SET role")) {
      const [updated_at, room_id, participant_id] = p;
      for (const row of this.tables.participantRecoveries.values()) {
        if (row.room_id !== room_id) continue;
        if (participant_id !== undefined && row.participant_id !== participant_id) continue;
        if (participant_id === undefined && row.role !== "host") continue;
        row.role = participant_id === undefined ? "participant" : "host";
        row.updated_at = updated_at;
      }
      return { success: true };
    }

    if (sql.startsWith("UPDATE participants SET role")) {
      if (sql.includes("WHERE room_id = ? AND role = 'host'")) {
        for (const row of participants.values()) if (row.room_id === p[0] && row.role === "host") row.role = "participant";
      } else if (sql.startsWith("UPDATE participants SET role = ?, inactive_reason")) {
        // resumeRoom: SET role = ?, inactive_reason = NULL, updated_at = ?, participant_token_hash = ?
        const [role, updated_at, hash, id, room_id] = p;
        const row = participants.get(id);
        if (row && row.room_id === room_id) {
          row.role = role;
          row.inactive_reason = null;
          row.updated_at = updated_at;
          row.participant_token_hash = hash;
        }
      } else {
        const [id, room_id] = p.slice(-2); const row = participants.get(id); if (row && row.room_id === room_id) row.role = "host";
      }
      return { success: true };
    }

    // Leaving as the host: the room loses its owner. Only the id is bound, so
    // this must be handled before the generic form below (which expects four).
    if (sql.startsWith("UPDATE rooms SET host_participant_id = NULL, host_token_hash = NULL")) {
      const row = rooms.get(p[0]);
      if (row) { row.host_participant_id = null; row.host_token_hash = null; }
      return { success: true };
    }

    if (sql.startsWith("UPDATE rooms SET host_participant_id")) {
      const row = rooms.get(p[p.length - 1]); if (row) { row.host_participant_id = p[0]; if (p.length === 4) row.host_token_hash = p[1]; row.updated_at = p[p.length - 2]; } return { success: true };
    }

    throw new Error(`memory-db: unsupported exec statement: ${sql}`);
  }

  _select() {
    const { rooms, participants } = this.tables;
    const sql = this.sql;
    const p = this.params;

    if (sql.startsWith("SELECT * FROM rooms WHERE id = ?")) {
      const row = rooms.get(p[0]);
      return row ? [{ ...row }] : [];
    }

    if (sql.startsWith("SELECT room_id FROM room_recoveries")) {
      const row = this.tables.roomRecoveries.get(p[0]); return row ? [{ ...row }] : [];
    }

    if (sql.startsWith("SELECT * FROM room_recoveries")) {
      const row = this.tables.roomRecoveries.get(p[0]); return row ? [{ ...row }] : [];
    }

    if (sql.startsWith("SELECT * FROM participant_recoveries")) {
      const row = [...this.tables.participantRecoveries.values()].find((r) => r.room_id === p[0] && r.recovery_token_hash === p[1]); return row ? [{ ...row }] : [];
    }

    if (sql.startsWith("SELECT participant_id FROM participant_recoveries")) {
      const row = [...this.tables.participantRecoveries.values()].find((r) => r.room_id === p[0] && r.role === "host");
      return row ? [{ participant_id: row.participant_id }] : [];
    }

    if (sql.startsWith("SELECT id FROM participants WHERE room_id = ? AND inactive_reason IS NULL")) {
      return [...participants.values()].filter((r) => r.room_id === p[0] && !r.inactive_reason).map((r) => ({ id: r.id }));
    }

    // "Is anybody still in this room?" — leaving deletes the row now, so the
    // emptiness check no longer filters on inactive_reason.
    if (sql.startsWith("SELECT id FROM participants WHERE room_id = ?")) {
      return [...participants.values()].filter((r) => r.room_id === p[0]).map((r) => ({ id: r.id }));
    }

    if (sql.startsWith("SELECT * FROM participants WHERE room_id = ? AND id = ?")) {
      const [room_id, id] = p;
      const row = participants.get(id);
      return row && row.room_id === room_id ? [{ ...row }] : [];
    }

    if (sql.startsWith("SELECT id, display_name, role, inactive_reason, state_json, updated_at FROM participants WHERE room_id = ?")) {
      const room_id = p[0];
      const rows = [...participants.values()].filter((r) => r.room_id === room_id);
      // ORDER BY role = 'host' DESC, updated_at DESC
      rows.sort((a, b) => {
        const hostA = a.role === "host" ? 1 : 0;
        const hostB = b.role === "host" ? 1 : 0;
        if (hostA !== hostB) return hostB - hostA;
        return b.updated_at.localeCompare(a.updated_at);
      });
      return rows.map((r) => ({
        id: r.id,
        display_name: r.display_name,
        role: r.role,
        inactive_reason: r.inactive_reason,
        state_json: r.state_json,
        updated_at: r.updated_at
      }));
    }

    throw new Error(`memory-db: unsupported select statement: ${sql}`);
  }
}
