import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Every tab of one person shares a single room record in the userscript
// manager's storage. The module used to load that record once and never notice
// another tab saving a new role or credential, so an old tab could keep sending
// the former host's token. These tests execute the real roomStore closure
// against a tiny shared-storage fake.

const SRC = readFileSync(new URL("../userscript/watch-party.user.js", import.meta.url), "utf8");
const STATE_KEY = "watch-party-state-v1";

function roomStoreSource() {
  const start = SRC.indexOf("  const roomStore = (() => {");
  assert.ok(start > 0, "found roomStore");
  const end = SRC.indexOf(
    "\n  // ===========================================================================\n  // Module: apiClient",
    start
  );
  assert.ok(end > start, "found the end of roomStore");
  return SRC.slice(start, end);
}

function build(initial) {
  let raw = initial == null ? null : JSON.stringify(initial);
  const listeners = [];
  const storage = {
    get(key, fallback) {
      if (key !== STATE_KEY) return fallback;
      try {
        return raw == null ? fallback : JSON.parse(raw);
      } catch {
        return fallback;
      }
    },
    set(key, value) {
      if (key === STATE_KEY) raw = JSON.stringify(value);
    },
    del(key) {
      if (key === STATE_KEY) raw = null;
    }
  };
  const CONFIG = { storageKey: STATE_KEY };
  const GM_addValueChangeListener = (name, cb) => {
    listeners.push({ name, cb });
    return listeners.length;
  };
  const fn = new Function(
    "storage",
    "CONFIG",
    "BroadcastChannel",
    "GM_addValueChangeListener",
    `${roomStoreSource()}\nreturn roomStore;`
  );
  const store = fn(storage, CONFIG, undefined, GM_addValueChangeListener);
  return {
    store,
    listeners,
    stateListener: () => listeners.find((entry) => entry.name === STATE_KEY),
    writeShared(value) {
      raw = value == null ? null : JSON.stringify(value);
    }
  };
}

const HOST_RECORD = {
  roomId: "ABC123",
  participantId: "p_alice",
  role: "host",
  hostToken: "h_old",
  participantToken: "pt_alice"
};

test("roomStore picks up role and credential changes saved by another tab", () => {
  const h = build(HOST_RECORD);
  assert.deepEqual(h.store.get(), HOST_RECORD);
  const listener = h.stateListener();
  assert.ok(listener, "registered a change listener for the shared room record");

  const next = { ...HOST_RECORD, role: "participant", hostToken: null };
  h.writeShared(next);
  // Deliberately remote=false: as syncOwner documents, some managers report a
  // cross-origin write that way, so filtering on it breaks cross-site tabs.
  listener.cb(STATE_KEY, JSON.stringify(HOST_RECORD), JSON.stringify(next), false);

  assert.deepEqual(h.store.get(), next, "the stale role and host token are gone");
  assert.equal(h.store.inRoom(), true);
});

test("a delayed notification cannot roll the room record back to its old payload", () => {
  const h = build(HOST_RECORD);
  const listener = h.stateListener();
  const latest = { ...HOST_RECORD, role: "participant", hostToken: null };
  h.writeShared(latest);

  listener.cb(
    STATE_KEY,
    JSON.stringify(HOST_RECORD),
    JSON.stringify({ ...HOST_RECORD, hostToken: "h_stale_echo" }),
    false
  );

  assert.deepEqual(h.store.get(), latest, "the listener re-reads the latest shared value");
});

test("removing the shared room record clears the cached room", () => {
  const h = build(HOST_RECORD);
  const listener = h.stateListener();
  h.writeShared(null);
  listener.cb(STATE_KEY, JSON.stringify(HOST_RECORD), null, true);
  assert.equal(h.store.get(), null);
  assert.equal(h.store.inRoom(), false);
});
