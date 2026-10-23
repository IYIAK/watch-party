CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,
  host_participant_id TEXT,
  host_token_hash TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS participants (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('host', 'participant')),
  participant_token_hash TEXT,
  inactive_reason TEXT CHECK (inactive_reason IN ('left', 'offline') OR inactive_reason IS NULL),
  state_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_participants_room_id
  ON participants(room_id);

CREATE TABLE IF NOT EXISTS room_recoveries (
  room_id TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS participant_recoveries (
  room_id TEXT NOT NULL,
  participant_id TEXT NOT NULL,
  recovery_token_hash TEXT NOT NULL,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('host', 'participant')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (room_id, participant_id),
  FOREIGN KEY (room_id) REFERENCES room_recoveries(room_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_participant_recoveries_token
  ON participant_recoveries(room_id, recovery_token_hash);
