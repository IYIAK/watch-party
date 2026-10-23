ALTER TABLE participants ADD COLUMN participant_token_hash TEXT;
ALTER TABLE participants ADD COLUMN inactive_reason TEXT;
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
  PRIMARY KEY (room_id, participant_id)
);
CREATE INDEX IF NOT EXISTS idx_participant_recoveries_token ON participant_recoveries(room_id, recovery_token_hash);
