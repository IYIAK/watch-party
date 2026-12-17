import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// The heartbeat used to swallow every error, including the one that mattered.
//
// A host whose row says `role = 'host'` while the room's `host_token_hash` is
// NULL (an ownerless room, then a resume that never reissued the credential)
// gets 403 on *every* ping. Swallowing that froze `updated_at`, and 90 seconds
// later the panel called a tab that was sitting right there 「已离线」. These
// tests lock the healing path: a credential error on the ping reissues the
// credential, anything else stays best effort, and the reissue cannot turn into
// a request storm.

const SRC = readFileSync(new URL("../userscript/watch-party.user.js", import.meta.url), "utf8");

const CONFIG_STUB = {
  hostClaimCooldownMs: 20000,
  transportFailureThreshold: 3,
  transportRepeatNoticeMs: 60000
};

// The slice starts at the transport counters, not at `lastHostClaimAt`, because
// the heartbeat now reports to them: leaving them out of the slice would turn a
// dropped ping into a ReferenceError instead of a counted failure.
function sliceTransport() {
  const start = SRC.indexOf("    let transportFailures = 0;");
  assert.ok(start > 0, "found the transport failure counter");
  const end = SRC.indexOf("    function localState()", start);
  assert.ok(end > start, "found the end of the transport helpers");
  return SRC.slice(start, end);
}

function sliceHeartbeat() {
  const start = SRC.indexOf("    let lastHostClaimAt = 0;");
  assert.ok(start > 0, "found the host-claim guard declaration");
  const end = SRC.indexOf("    function startPing()", start);
  assert.ok(end > start, "found the end of pingNow");
  return SRC.slice(start, end);
}

function source() {
  return `${sliceTransport()}\nlet pingInFlight = false;\n${sliceHeartbeat()}\n`;
}

function build(options = {}) {
  const calls = { claimHost: [], pings: [], diagnostics: [], errors: [] };
  let clock = 1_000_000;
  const ownsSync = options.ownsSync || (() => false);
  const syncOwner = {
    ownerOf: options.ownerOf || (() => null),
    looksAbandoned: options.looksAbandoned || (() => false)
  };
  const stored = {
    roomId: "ABC123",
    participantId: "p_alice",
    role: "host",
    hostToken: "h_stale",
    participantToken: "pt_alice"
  };
  const roomStore = {
    get: () => ({ ...stored }),
    save: (next) => Object.assign(stored, next)
  };
  const apiClient = {
    ping: (...args) => {
      calls.pings.push(args);
      return calls.pingResult;
    },
    claimHost: async (roomId, participantId, participantToken) => {
      calls.claimHost.push({ roomId, participantId, participantToken });
      if (calls.claimFails) throw new Error("Host is still active");
      return { hostToken: "h_fresh" };
    }
  };
  const fn = new Function(
    "roomStore",
    "apiClient",
    "CONFIG",
    "diagnostic",
    "Date",
    "ownsSync",
    "syncOwner",
    "onError",
    `${source()}return { pingNow, reissueHostCredential };`
  );
  const api = fn(
    roomStore,
    apiClient,
    CONFIG_STUB,
    (...args) => calls.diagnostics.push(args),
    { now: () => clock },
    ownsSync,
    syncOwner,
    (kind) => calls.errors.push(kind)
  );
  return {
    ...api,
    calls,
    stored,
    tick: (ms) => {
      clock += ms;
    },
    settle: () => new Promise((resolve) => setTimeout(resolve, 0))
  };
}

test("a host-token rejection on the ping reissues the credential", async () => {
  const h = build();
  h.calls.pingResult = Promise.reject(new Error("Invalid host token"));

  h.pingNow();
  await h.settle();

  assert.equal(h.calls.claimHost.length, 1, "the heartbeat asked for a new credential");
  assert.deepEqual(h.calls.claimHost[0], {
    roomId: "ABC123",
    participantId: "p_alice",
    participantToken: "pt_alice"
  });
  assert.equal(h.stored.hostToken, "h_fresh", "the fresh credential is what the next request uses");
  assert.equal(h.stored.role, "host");
});

test("a tab that no longer holds the role is left alone", async () => {
  const h = build();
  h.stored.role = "participant";
  h.calls.pingResult = Promise.reject(new Error("Invalid host token"));

  h.pingNow();
  await h.settle();

  assert.equal(h.calls.claimHost.length, 0, "no credential hunt for a role this tab does not hold");
});

test("an ordinary network failure stays best effort", async () => {
  const h = build();
  h.calls.pingResult = Promise.reject(new Error("Failed to fetch"));

  h.pingNow();
  await h.settle();

  assert.equal(h.calls.claimHost.length, 0, "a dropped ping is not a credential problem");
});

test("repeated rejections do not turn the heartbeat into a request storm", async () => {
  const h = build();
  h.calls.pingResult = Promise.reject(new Error("Invalid host token"));

  h.pingNow();
  await h.settle();
  h.pingNow();
  await h.settle();
  h.pingNow();
  await h.settle();
  assert.equal(h.calls.claimHost.length, 1, "one attempt per cooldown window");

  // Past the cooldown the tab may try again — healing must not be permanent-fail.
  h.tick(20000);
  h.pingNow();
  await h.settle();
  assert.equal(h.calls.claimHost.length, 2);
});

test("a non-owning tab does not race a live sync owner for the credential", async () => {
  const h = build({
    ownerOf: () => "owner-tab",
    looksAbandoned: () => false
  });
  h.calls.pingResult = Promise.reject(new Error("Invalid host token"));

  h.pingNow();
  await h.settle();
  assert.equal(h.calls.claimHost.length, 0, "the owner tab owns the healing path too");

  const ok = await h.reissueHostCredential("fetch");
  assert.equal(ok, false, "a direct reissue is refused while another live tab owns sync");
  assert.equal(h.calls.claimHost.length, 0);
});

test("a passive tab may heal once the recorded owner is gone", async () => {
  const h = build({
    ownerOf: () => "dead-tab",
    looksAbandoned: () => true
  });
  h.calls.pingResult = Promise.reject(new Error("Invalid host token"));

  h.pingNow();
  await h.settle();
  assert.equal(h.calls.claimHost.length, 1, "nobody is left driving, so the heartbeat heals");
});

test("the sync owner may always reissue its own credential", async () => {
  const h = build({ ownsSync: () => true });
  const ok = await h.reissueHostCredential("fetch");
  assert.equal(ok, true);
  assert.equal(h.stored.hostToken, "h_fresh");
});

test("a failed reissue is reported and does not leave a broken credential behind", async () => {
  const h = build();
  h.calls.claimFails = true;

  const ok = await h.reissueHostCredential("ping");
  assert.equal(ok, false);
  assert.equal(h.stored.hostToken, "h_stale", "nothing is written when the server refuses");
  const failure = h.calls.diagnostics.find((args) => String(args[0]).includes("重新领取失败"));
  assert.ok(failure, "the failure is diagnosable from the console");
  assert.equal(failure[1].message, "Host is still active");
});

test("sync already counts as presence, so an owning tab does not ping", async () => {
  const h = build();
  const fn = new Function(
    "roomStore",
    "apiClient",
    "CONFIG",
    "diagnostic",
    "Date",
    "ownsSync",
    "syncOwner",
    "onError",
    `${source()}return { pingNow };`
  );
  const api = fn(
    { get: () => ({ ...h.stored }), save: () => {} },
    { ping: (...args) => { h.calls.pings.push(args); return Promise.resolve(); }, claimHost: async () => ({}) },
    CONFIG_STUB,
    () => {},
    { now: () => 0 },
    () => true,
    { ownerOf: () => null, looksAbandoned: () => false },
    () => {}
  );
  api.pingNow();
  await h.settle();
  assert.equal(h.calls.pings.length, 0, "the 3s report already refreshes updated_at");
});
