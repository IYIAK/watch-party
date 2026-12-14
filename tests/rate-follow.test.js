import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// ---------------------------------------------------------------------------
// Playback-speed follows are verified against the *shipped* code, not a copy.
//
// follow-sync.test.js pins the contract using reference implementations, which is
// fine for arithmetic but cannot catch the implementation drifting away from the
// mirror. The rate write is the one part where a silent drift would be invisible
// (the panel would still say the right thing) and expensive (members get dragged
// back on every poll), so its body is extracted from the userscript and executed
// here, as-is.
// ---------------------------------------------------------------------------

const SRC = readFileSync(new URL("../userscript/watch-party.user.js", import.meta.url), "utf8");

function sliceBetween(startMarker, endMarker, label) {
  const start = SRC.indexOf(startMarker);
  assert.notEqual(start, -1, `userscript no longer contains ${label}`);
  const end = SRC.indexOf(endMarker, start);
  assert.notEqual(end, -1, `could not find the end of ${label}`);
  return SRC.slice(start, end + endMarker.length);
}

// `setRate` lives on the generic adapter and receives the next speed.
function extractSetRate() {
  // The closing "\n        }" belongs to the member, not to its body, so it is
  // sliced off before the body is evaluated.
  const body = sliceBetween("        setRate(next) {", "\n        }", "the adapter's setRate");
  return body.replace(/^ {8}/gm, "");
}

// `normalizeRateValue` / `rateMatches` / `rateWritable` / `publishableRate` read
// a few CONFIG keys and two module-level clocks.
function extractRateHelpers() {
  const normalize = sliceBetween(
    "    function normalizeRateValue(value) {",
    "\n    }\n",
    "normalizeRateValue"
  );
  const matches = sliceBetween("    function rateMatches(hostRate, localRate) {", "\n    }\n", "rateMatches");
  const writable = sliceBetween(
    "    function rateWritable(now, lastManualAt, owning) {",
    "\n    }\n",
    "rateWritable"
  );
  const publishable = sliceBetween(
    "    function publishableRate(localRate, hostRate, holdingOwnSpeed) {",
    "\n    }\n",
    "publishableRate"
  );
  const note = sliceBetween("    function noteRateChange() {", "\n    }\n", "noteRateChange");
  return [normalize, matches, writable, publishable, note].join("\n");
}

function loadRateHelpers() {
  const factory = new Function(
    `"use strict";
     const CONFIG = { rateApplyGraceMs: 1200, rateFollowProtectionMs: 8000, rateMatchTolerance: 0.01 };
     let lastProgrammaticRateAt = 0;
     let lastManualRateAt = 0;
     const console = { info() {} };
     ${extractRateHelpers()}
     return {
       normalizeRateValue, rateMatches, rateWritable, publishableRate, noteRateChange,
       manualLeft: () => lastManualRateAt,
       setProgrammatic: (t) => { lastProgrammaticRateAt = t; }
     };`
  );
  return factory();
}

function loadSetRate(el) {
  return new Function("el", `"use strict"; return { ${extractSetRate()} };`)(el);
}

class FakeVideo {
  constructor(rate) {
    this.playbackRate = rate;
  }
}

test("the shipped setRate really writes the rate and reports it", () => {
  const el = new FakeVideo(1);
  const adapter = loadSetRate(el);

  assert.equal(adapter.setRate(1.5), true, "a real change must report a write");
  assert.equal(el.playbackRate, 1.5, "the element must carry the new rate");

  // Writing the same value again must not look like a change: callers use the
  // return value to decide whether to arm their "that was us" window.
  assert.equal(adapter.setRate(1.5), false);
  assert.equal(el.playbackRate, 1.5);
});

test("the shipped setRate refuses nonsense instead of corrupting the player", () => {
  const el = new FakeVideo(1);
  const adapter = loadSetRate(el);

  for (const bad of [0, -1, NaN, undefined, "fast", {}]) {
    assert.equal(adapter.setRate(bad), false, `${String(bad)} must be refused`);
  }
  assert.equal(el.playbackRate, 1, "a refused value must never reach the element");

  // A numeric string is a number.
  assert.equal(adapter.setRate("2"), true);
  assert.equal(el.playbackRate, 2);
});

test("the shipped setRate never throws at a player that blocks the write", () => {
  const stubborn = {};
  Object.defineProperty(stubborn, "playbackRate", {
    get: () => 1,
    set: () => {
      throw new Error("this player refuses direct rate writes");
    }
  });
  const adapter = loadSetRate(stubborn);
  // It runs inside the polling loop: an exception here would kill following.
  assert.equal(adapter.setRate(1.5), false);
  // An unbound adapter (no element yet) is equally harmless.
  assert.equal(loadSetRate(null).setRate(1.5), false);
});

test("the shipped rate helpers agree with the contract the mirror pins", () => {
  const real = loadRateHelpers();

  assert.equal(real.normalizeRateValue(1.5), 1.5);
  assert.equal(real.normalizeRateValue("2"), 2);
  for (const bad of [undefined, null, 0, -2, "fast", NaN]) {
    assert.equal(real.normalizeRateValue(bad), 1, `${String(bad)} must fall back to 1×`);
  }

  assert.equal(real.rateMatches(1.5, 1), false);
  assert.equal(real.rateMatches(1.5, 1.5), true);
  assert.equal(real.rateMatches(1.25, 1.250001), true);
  assert.equal(real.rateMatches(1, undefined), true);

  const now = 100000;
  assert.equal(real.rateWritable(now, 0, true), true);
  assert.equal(real.rateWritable(now, now - 3000, true), false);
  assert.equal(real.rateWritable(now, now - 8000, true), true);
  assert.equal(real.rateWritable(now, 0, false), false);

  assert.equal(real.publishableRate(1.5, 1.5, false), 1.5);
  assert.equal(real.publishableRate(2, 1.5, true), 1.5);
  assert.equal(real.publishableRate(2, undefined, true), 1);
});

test("the shipped noteRateChange ignores our own writes and the player's first event", () => {
  const real = loadRateHelpers();
  const t = Date.now();

  // Our own write half a second ago must not be read back as a user decision.
  real.setProgrammatic(t - 500);
  assert.equal(real.noteRateChange(), false);

  // A minute later the same event really is the user choosing a speed.
  real.setProgrammatic(t - 60000);
  assert.equal(real.noteRateChange(), true);
  const startedAt = real.manualLeft();
  assert.ok(startedAt > 0, "a manual pick must open the protection window");

  // Before the script has ever written a rate, a ratechange is the player
  // restoring its own remembered speed (B站 does this on load). It must not open
  // the protection window, or a freshly loaded tab would ignore the host for 8s.
  real.setProgrammatic(0);
  const before = real.manualLeft();
  assert.equal(real.noteRateChange(), false);
  assert.equal(real.manualLeft(), before, "no protection window for a pre-write ratechange");
});

// ---------------------------------------------------------------------------
// The follow-signal classifier, tested against the shipped body.
//
// The whole point of this function is that it is the single place deciding
// "correct, don't correct, or stop following", so a drift between the mirror in
// follow-sync.test.js and the real thing would silently reintroduce members being
// yanked backwards during a heartbeat gap.
// ---------------------------------------------------------------------------

function loadFollowSignal() {
  // Found by name, not by indent: these verdicts live at module level now so
  // that both `syncEngine` and `panelUi` can call them.
  const start = SRC.search(/^[ \t]*function followSignalState\(/m);
  assert.notEqual(start, -1, "followSignalState is gone from the userscript");
  const end = SRC.indexOf("\n  }\n", start);
  assert.notEqual(end, -1, "could not find the end of followSignalState");
  const body = SRC.slice(start, end + "\n  }\n".length);

  const resumeStart = SRC.search(/^[ \t]*function resumeVerdict\(/m);
  assert.notEqual(resumeStart, -1, "resumeVerdict is gone from the userscript");
  const resumeEnd = SRC.indexOf("\n  }\n", resumeStart);
  assert.notEqual(resumeEnd, -1, "could not find the end of resumeVerdict");
  const resumeBody = SRC.slice(resumeStart, resumeEnd + "\n  }\n".length);

  return new Function(
    `"use strict"; ${body}\n${resumeBody}\nreturn { followSignalState, resumeVerdict };`
  )();
}

const signal = loadFollowSignal();
const SIG_CFG = { presenceWindowMs: 90000, followExtrapolateMaxSec: 3.5, driftThresholdSec: 2 };

test("the shipped followSignalState separates live from stale from offline", () => {
  assert.equal(signal.followSignalState(1, 1, 1, SIG_CFG), "live");
  assert.equal(signal.followSignalState(3.5, 3.5, 3, SIG_CFG), "live");
  // A tab that keeps checking in but publishes no playback is stale, not gone.
  assert.equal(signal.followSignalState(10, 3.5, 1, SIG_CFG), "stale");
  assert.equal(signal.followSignalState(600, 3.5, 1, SIG_CFG), "stale");
  // Only silence of any kind makes somebody offline.
  assert.equal(signal.followSignalState(600, 3.5, 90.5, SIG_CFG), "offline");
  assert.equal(signal.followSignalState(NaN, 0, NaN, SIG_CFG), "live");
});

test("the shipped resumeVerdict only asks when it has something to ask about", () => {
  assert.deepEqual(signal.resumeVerdict(5, 20, SIG_CFG), { kind: "silent" });
  assert.deepEqual(signal.resumeVerdict(120, 1, SIG_CFG), { kind: "notice" });
  assert.deepEqual(signal.resumeVerdict(120, -1, SIG_CFG), { kind: "notice" });
  assert.equal(signal.resumeVerdict(120, 40, SIG_CFG).kind, "ask");
});
