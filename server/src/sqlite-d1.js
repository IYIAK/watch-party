// A D1-shaped facade over better-sqlite3.
//
// room-service.js was written against Cloudflare D1: `db.prepare(sql).bind(...)`
// returning `run()/first()/all()`, where `all()` answers `{ results }` and
// `first()` answers the row or null. better-sqlite3 uses `.run/.get/.all` with
// the same `?` parameter style, so the whole adapter is about renaming methods
// and wrapping the results — no SQL rewriting, and the business logic and its
// tests stay untouched.
//
// Statements are immutable: bind() returns a new statement, exactly like D1,
// so a prepared statement can be reused safely.

export function createD1(db) {
  return {
    prepare(sql) {
      return new Statement(db, sql, []);
    },
    exec(sql) {
      db.exec(sql);
    }
  };
}

class Statement {
  constructor(db, sql, params) {
    this.db = db;
    this.sql = sql;
    this.params = params;
  }

  bind(...params) {
    return new Statement(this.db, this.sql, params);
  }

  // D1 resolves to { success, meta }; nothing in room-service reads meta, but
  // returning it keeps the shapes honest for future callers.
  async run() {
    const info = this.db.prepare(this.sql).run(...this.params);
    return {
      success: true,
      meta: { changes: info.changes, last_row_id: Number(info.lastInsertRowid) }
    };
  }

  async first(column) {
    const row = this.db.prepare(this.sql).get(...this.params);
    if (!row) return null;
    if (column && Object.prototype.hasOwnProperty.call(row, column)) return row[column];
    return row;
  }

  async all() {
    return { results: this.db.prepare(this.sql).all(...this.params), success: true };
  }
}
