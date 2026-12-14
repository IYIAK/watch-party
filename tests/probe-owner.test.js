// Behavioural test for checkOwnerStillThere — the half of the "a closed sync tab
// must be noticed" design that runs on a live tab.
//
// The other tests read the source text and check that the right lines are present.
// That is not enough here: the first shipped version had every line right and
// still never fired, because the guard asked the wrong question (`paused` instead
// of "is it still reporting?"). Closing a *paused* tab leaves `paused:true`
// behind, so that guard made the feature dead for a very common path while every
// text-level assertion stayed green.
//
// This file therefore *runs* the function against stubs and asserts on what it
// did, not on how it is written.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const SRC = readFileSync(new URL("../userscript/watch-party.user.js", import.meta.url), "utf8");

const CONFIG = {
  presenceWindowMs: 90000,
  playbackLabelStaleMs: 10000,
  playbackIdleFallbackMs: 60000,
  ownerProbeStaleMs: 10000,
  ownerProbeTimeoutMs: 1200
};

function sliceProbe() {
  const start = SRC.search(/^ {4}async function checkOwnerStillThere\(\) \{/m);
  assert.ok(start > 0, "checkOwnerStillThere is gone from the userscript");
  const rest = SRC.slice(start + 1);
  const end = rest.search(/^ {4}(?:async )?function /m);
  return end > 0 ? rest.slice(0, end) : rest;
}

const NOW = 1_800_000_000_000;
const iso = (ms) => new Date(ms).toISOString();

// One harness per scenario: the function reads module-level `lastRoomState`,
// `running` and the owner record, so each case gets its own closure.
function harness({ selfState, record, answers, now = NOW, shared = false }) {
  const sent = [];
  const probes = [];
  let probeIndex = 0;
  const body = sliceProbe();
  const make = new Function(
    "roomStore",
    "syncOwner",
    "lastRoomState",
    "running",
    "CONFIG",
    "location",
    "diagnostic",
    "announceIdle",
    "Date",
    "storage",
    `let ownerProbeInFlight = false;
${body}
return checkOwnerStillThere;`
  );
  const fn = make(
    { get: () => ({ roomId: "R1", participantId: "P1" }) },
    {
      current: () => record,
      probeOwner: (roomId, timeoutMs) => {
        probes.push({ roomId, timeoutMs });
        const next = answers[Math.min(probeIndex, answers.length - 1)];
        probeIndex += 1;
        return Promise.resolve(next);
      }
    },
    {
      serverTime: iso(now),
      participants: [{ participantId: "P1", status: "active", state: selfState }]
    },
    false,
    CONFIG,
    { origin: "https://www.bilibili.com" },
    () => {},
    (reason, opts) => {
      sent.push({ reason, opts });
      return Promise.resolve(true);
    },
    // `parse` matters as much as `now`: the function reads `syncedAt`, and a stub
    // with only `now` fails with "Date.parse is not a function" instead of telling
    // us anything about the probe.
    { now: () => now, parse: (value) => Date.parse(value) },
    // `shared` decides whether a question can cross origins at all.
    { shared, get: () => null, set: () => {}, del: () => {} }
  );
  return { run: () => fn(), sent, probes };
}

// A row that a live tab of ours published `ageSec` ago. `paused` is the tab's own
// state and must not change whether we ask: a paused tab still reports.
const playerRow = (ageSec, over) => ({
  adapter: "bilibili",
  currentTime: 42.5,
  paused: false,
  videoKey: "bili:BV1xx411c7mD",
  syncedAt: iso(NOW - ageSec * 1000),
  ...over
});

// Ten seconds stale: long enough that the owner's own report would have landed.
const staleRecord = (over) => ({
  roomId: "R1",
  ownerTabId: "T1",
  ownerInstanceId: "I1",
  epoch: 4242,
  at: NOW - 20000,
  origin: "https://www.bilibili.com",
  ...over
});

test("a tab closed while paused is noticed", async () => {
  // The regression that shipped: the guard skipped every paused owner, and a tab
  // closed while paused leaves exactly that behind. Reporting is what goes quiet
  // when a tab dies, not playing.
  const h = harness({
    selfState: playerRow(20, { paused: true }),
    record: staleRecord(),
    answers: [{ alive: false }, { alive: false }]
  });
  await h.run();
  assert.equal(h.sent.length, 1, "a paused row that stopped reporting must be spoken for");
  assert.equal(h.sent[0].reason, "owner-probe");
  assert.equal(h.sent[0].opts.onBehalfOf, true);
});

test("a tab closed while playing is noticed", async () => {
  const h = harness({
    selfState: playerRow(20, { paused: false }),
    record: staleRecord(),
    answers: [{ alive: false }, { alive: false }]
  });
  await h.run();
  assert.equal(h.sent.length, 1);
});

test("the proxy speaks with the dead tab's own generation number", async () => {
  const h = harness({
    selfState: playerRow(20),
    record: staleRecord({ epoch: 987654 }),
    answers: [{ alive: false }, { alive: false }]
  });
  await h.run();
  assert.equal(h.sent[0].opts.epoch, 987654);
});

test("an owner that answers is left alone", async () => {
  const h = harness({
    selfState: playerRow(20),
    record: staleRecord(),
    answers: [{ alive: true }]
  });
  await h.run();
  assert.equal(h.sent.length, 0, "a live tab must never be declared gone");
});

test("one silent ask is not enough when the second one answers", async () => {
  const h = harness({
    selfState: playerRow(20),
    record: staleRecord(),
    answers: [{ alive: false }, { alive: true }]
  });
  await h.run();
  assert.equal(h.probes.length, 2, "it must ask twice before concluding");
  assert.equal(h.sent.length, 0, "a busy main thread must not look like a closed tab");
});

test("a row that is still reporting is not asked about", async () => {
  // Fresh below the 「延迟」 threshold: we still trust the position, so there is
  // nothing to settle.
  const h = harness({
    selfState: playerRow(2),
    record: staleRecord(),
    answers: [{ alive: false }, { alive: false }]
  });
  await h.run();
  assert.equal(h.probes.length, 0);
  assert.equal(h.sent.length, 0);
});

test("a row whose position froze but which still reports is not asked about", async () => {
  // Paused for five minutes, still reporting: the clock standing still is honest,
  // and asking would kill a live tab.
  const h = harness({
    selfState: playerRow(0, { paused: true, currentTime: 12 }),
    record: staleRecord({ at: NOW - 5000 }),
    answers: [{ alive: false }, { alive: false }]
  });
  await h.run();
  assert.equal(h.probes.length, 0);
  assert.equal(h.sent.length, 0);
});

test("an owner on another origin is not declared gone without shared storage", async () => {
  // The tab channel never leaves its origin, so with no shared mailbox a question
  // can only ever come back silent — and silence must not kill a live owner.
  const h = harness({
    selfState: playerRow(20),
    record: staleRecord({ origin: "https://www.youtube.com" }),
    answers: [{ alive: false }, { alive: false }],
    shared: false
  });
  await h.run();
  assert.equal(h.probes.length, 0, "asking across origins can only ever return silence");
  assert.equal(h.sent.length, 0);
});

test("an owner on another origin is asked through the shared mailbox", async () => {
  // The real case this was written for: the sync tab on www.bilibili.com, the new
  // tab on space.bilibili.com. Shared storage is the only channel that spans them,
  // and a silent answer there is trustworthy because the owner answers every ask
  // while it is alive.
  const h = harness({
    selfState: playerRow(20),
    record: staleRecord({ origin: "https://www.youtube.com" }),
    answers: [{ alive: false }, { alive: false }],
    shared: true
  });
  await h.run();
  assert.equal(h.probes.length, 2, "the shared mailbox makes a cross-origin ask meaningful");
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].reason, "owner-probe");
});

test("a row that already says 'no player' needs no probe", async () => {
  const h = harness({
    selfState: { adapter: "no-video", paused: true, syncedAt: iso(NOW - 20000) },
    record: staleRecord(),
    answers: [{ alive: false }, { alive: false }]
  });
  await h.run();
  assert.equal(h.probes.length, 0, "the row is already 未同步; there is nobody to speak for");
  assert.equal(h.sent.length, 0);
});

test("the probe rides the passive beat, and only there", () => {
  const pollAt = SRC.search(/^ {4}function startPassivePoll\(\) \{/m);
  assert.ok(pollAt > 0, "startPassivePoll is gone");
  const body = SRC.slice(pollAt, pollAt + 900);
  assert.match(body, /checkOwnerStillThere\(\)\.catch\(\(\) => \{\}\);/, "the passive beat must ask");
  assert.ok(
    !/setInterval\([^)]*checkOwnerStillThere/.test(SRC),
    "no second timer: the 5s poll already exists"
  );
});
