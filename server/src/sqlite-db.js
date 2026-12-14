// Opens the SQLite file the Node backend runs on and applies the same schema
// the Cloudflare D1 database uses (worker/schema.sql is the single source of
// truth — copying it here would let the two drift apart).
//
// pragmas worth knowing:
//   foreign_keys = ON   D1 enforces this; without it the ON DELETE CASCADE
//                       from participants to rooms silently does nothing and
//                       deleted rooms leave orphan rows behind.
//   journal_mode = WAL  heartbeat writes are frequent and small; WAL keeps
//                       readers from blocking on them.
//   synchronous=NORMAL  with WAL this is durable across process crashes (the
//                       window is a power loss, acceptable for 5-second
//                       playback heartbeats).

import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import { createD1 } from "./sqlite-d1.js";

const SCHEMA_PATH = new URL("../../worker/schema.sql", import.meta.url);

export function openDatabase(file) {
  if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });

  const raw = new Database(file);
  raw.pragma("journal_mode = WAL");
  raw.pragma("foreign_keys = ON");
  raw.pragma("busy_timeout = 5000");
  raw.pragma("synchronous = NORMAL");
  raw.exec(readFileSync(SCHEMA_PATH, "utf8"));

  return { d1: createD1(raw), raw };
}
