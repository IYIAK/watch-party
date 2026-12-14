import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// A dropped request and a dead network look the same to one `fetch`. The panel
// used to treat them identically: the first failure raised 「连不上同步服务」
// even when the tab had just woken up or the user had switched networks, and
// then — because the same sentence kept being re-armed on a 9s timer — it went
// permanently silent for the rest of the outage.
//
// Two rules fix both halves, and they are deliberately different clocks:
//   * a threshold (3 consecutive failures) decides whether to speak at all;
//   * a repeat window (60s) decides when to speak again while it lasts.
// The repeat is *not* tied to the failure count, so a dead server cannot turn
// every poll into a bubble.

const SRC = readFileSync(new URL("../userscript/watch-party.user.js", import.meta.url), "utf8");

const CONFIG = {
  transportFailureThreshold: 3,
  transportRepeatNoticeMs: 60000
};

function sliceTransport() {
  const start = SRC.indexOf("    let transportFailures = 0;");
  assert.ok(start > 0, "found the transport failure counter");
  const end = SRC.indexOf("    function localState()", start);
  assert.ok(end > start, "found the end of the transport helpers");
  return SRC.slice(start, end);
}

function build() {
  const errors = [];
  let clock = 1_000_000;
  const fn = new Function(
    "CONFIG",
    "Date",
    "onError",
    `${sliceTransport()}\nreturn { noteTransportFailure, noteTransportSuccess };`
  );
  const api = fn(CONFIG, { now: () => clock }, (kind) => errors.push(kind));
  return {
    ...api,
    errors,
    fail: (times) => {
      for (let i = 0; i < times; i += 1) api.noteTransportFailure();
    },
    tick: (ms) => {
      clock += ms;
    }
  };
}

test("one dropped request says nothing: it is routine, not an outage", () => {
  const h = build();
  h.fail(1);
  assert.deepEqual(h.errors, [], "a single failure is a tab waking up, not a dead network");
});

test("the warning appears once the failures are consecutive", () => {
  const h = build();
  h.fail(CONFIG.transportFailureThreshold - 1);
  assert.deepEqual(h.errors, [], "still below the threshold");
  h.fail(1);
  assert.deepEqual(h.errors, ["sync-unavailable"], "the third failure is an outage");
});

test("a successful request forgets the failures, so the count must restart", () => {
  const h = build();
  h.fail(2);
  h.noteTransportSuccess();
  h.fail(2);
  assert.deepEqual(h.errors, [], "two before and two after are not four in a row");
  h.fail(1);
  assert.equal(h.errors.length, 1, "the third consecutive one speaks");
});

test("an outage that keeps going is mentioned again on the slow clock", () => {
  const h = build();
  h.fail(3);
  assert.equal(h.errors.length, 1);

  h.fail(20);
  assert.equal(h.errors.length, 1, "the count alone never produces a second bubble");

  h.tick(CONFIG.transportRepeatNoticeMs - 1);
  h.fail(50);
  assert.equal(h.errors.length, 1, "a dead server must not turn every poll into a bubble");

  h.tick(1);
  h.fail(1);
  assert.equal(h.errors.length, 2, "the repeat window is what re-announces it");
});

test("recovery resets the clock as well as the count", () => {
  const h = build();
  h.fail(3);
  assert.equal(h.errors.length, 1);

  h.tick(CONFIG.transportRepeatNoticeMs - 1);
  h.noteTransportSuccess();
  h.fail(3);
  assert.equal(h.errors.length, 2, "a fresh outage speaks at once, not 60s after the last one");
});

function sliceFunction(name) {
  const start = SRC.search(new RegExp(`^    (?:async )?function ${name}\\(`, "m"));
  assert.ok(start >= 0, `found ${name}`);
  const rest = SRC.slice(start + 1);
  const end = rest.search(/^    (?:async )?function /m);
  return end < 0 ? rest : rest.slice(0, end);
}

test("all three request paths report to the same counter", () => {
  // The report path, the poll path and the passive heartbeat are separate call
  // sites; one shared counter is what makes 「three in a row」 mean the same
  // thing for a host (which mostly reports) and a passive tab (which only
  // pings). Checking each function body keeps a future edit from quietly
  // dropping one — which would read as "the warning never works in that mode".
  for (const name of ["reportNow", "fetchNow"]) {
    const body = sliceFunction(name);
    assert.match(body, /noteTransportSuccess\(\);/, `${name} acknowledges success`);
    assert.match(body, /noteTransportFailure\(\);/, `${name} counts a drop`);
  }
  const ping = sliceFunction("pingNow");
  assert.match(ping, /noteTransportSuccess\(\);/, "a ping that is answered proves the link");
  assert.match(ping, /noteTransportFailure\(\);/, "a passive tab must still notice a dead network");
});
