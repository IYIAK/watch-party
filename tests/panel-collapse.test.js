import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// ---------------------------------------------------------------------------
// The panel slides away three seconds after the pointer leaves it.
//
// It used to be a flat ten seconds measured from the last interaction *inside*
// the panel, which meant mousemove kept renewing the deadline forever: resting
// the cursor on the panel pinned it open, and the countdown was invisible. The
// rule is now stated as a property of the pointer, not of a touch: hovered means
// no deadline at all, leaving starts a fresh three seconds.
//
// An earlier attempt gave the panel two durations (five while a video played,
// ten while paused) so that a running video would not have its view blocked. It
// needed a playback probe, a residual-time model and play/pause listeners on
// document to pick the tier — four new moving parts for one number. The user
// asked for the simple rule instead, so these checks also guard against that
// machinery creeping back.
//
// These are structural checks on purpose: the behaviour lives in the shipped
// timer, so the assertions read the shipped source rather than a copy of it.
// ---------------------------------------------------------------------------

const SRC = readFileSync(new URL("../userscript/watch-party.user.js", import.meta.url), "utf8");

// Slice one function body out of the shipped source. `name` is matched with the
// indentation it actually has, so a nested helper cannot be confused with a
// module-level one of the same name.
function sliceFn(name) {
  const start = SRC.search(new RegExp(`^( *)function ${name}\\(`, "m"));
  assert.notEqual(start, -1, `the source lost its ${name}() function`);
  const indent = SRC.slice(start, SRC.indexOf("function", start));
  const bodyStart = SRC.indexOf("{", start);
  let depth = 0;
  for (let i = bodyStart; i < SRC.length; i += 1) {
    const ch = SRC[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return SRC.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced braces while slicing ${name}()`);
}

test("the panel collapses after one flat three seconds", () => {
  assert.match(
    SRC,
    /panelAutoCollapseMs:\s*3000\b/,
    "the collapse delay is no longer three seconds"
  );
  assert.doesNotMatch(
    SRC,
    /panelAutoCollapsePlayingMs/,
    "the second (playing) tier is back — the panel takes one duration again"
  );
});

test("the playback-tier machinery is gone, not just disabled", () => {
  // Leftovers would compile fine and simply never run, which is exactly how a
  // dead branch survives a rollback and confuses the next reader.
  for (const gone of [
    "collapseDelayMs",
    "localPlaybackRunning",
    "lastPanelTouchAt",
    "isLocalPlaying",
    "armCollapse",
    "playingProbeAt",
    "playingProbeValue"
  ]) {
    assert.doesNotMatch(
      SRC,
      new RegExp(`\\b${gone}\\b`),
      `${gone} survived the removal — it should be deleted outright`
    );
  }
});

test("the countdown is cancelled while the pointer is over the panel", () => {
  const enter = SRC.match(/addEventListener\("pointerenter",\s*\(\)\s*=>\s*\{([\s\S]*?)\}\)/);
  assert.ok(enter, "nothing listens for the pointer entering the panel");
  assert.match(enter[1], /pointerOnPanel\s*=\s*true/, "entering the panel must mark it hovered");
  assert.match(enter[1], /cancelCollapse\(\)/, "entering the panel must clear the pending deadline");
});

test("leaving the panel starts the countdown from scratch", () => {
  const leave = SRC.match(/addEventListener\("pointerleave",\s*\(\)\s*=>\s*\{([\s\S]*?)\}\)/);
  assert.ok(leave, "nothing listens for the pointer leaving the panel");
  assert.match(leave[1], /pointerOnPanel\s*=\s*false/, "leaving must clear the hovered flag");
  assert.match(leave[1], /scheduleCollapse\(\)/, "leaving must arm the deadline");
});

test("both the panel and the mode dropdown are watched", () => {
  // The dropdown is position: fixed and lives outside #wp-panel, so watching the
  // panel alone would close it out from under the pointer mid-selection.
  assert.match(
    SRC,
    /\[panel,\s*modeList\]\.forEach\(/,
    "the hover wiring no longer covers the mode dropdown"
  );
});

test("a hovered panel arms no timer at all", () => {
  const body = sliceFn("scheduleCollapse");
  assert.match(body, /if\s*\(pointerOverPanel\(\)\)\s*return;/, "scheduleCollapse ignores the hover state");
  const guardAt = body.indexOf("pointerOverPanel()");
  const timerAt = body.indexOf("setTimeout");
  assert.ok(guardAt !== -1 && timerAt !== -1, "scheduleCollapse lost its guard or its timer");
  assert.ok(guardAt < timerAt, "the hover guard must run before the timer is armed");
});

test("hover is detected by hit-testing as well as by events", () => {
  // pointerenter only fires when the pointer crosses a boundary. A panel opened
  // under a stationary cursor never gets one, so the flag alone would leave the
  // countdown running while the pointer visibly sits on the panel.
  const body = sliceFn("pointerOverPanel");
  assert.match(body, /:hover/, "pointerOverPanel no longer hit-tests the live element");
  assert.match(body, /pointerOnPanel/, "pointerOverPanel ignored the pointerenter flag");
});

test("the modes and panels that must never auto-close still do not", () => {
  const body = sliceFn("scheduleCollapse");
  assert.match(body, /displayMode === "pinned"/, "「始终展示」 no longer opts out");
  assert.match(body, /roomStore\.inRoom\(\)/, "the create/join form is no longer exempt");
  assert.match(body, /classList\.contains\("open"\)/, "a closed panel would arm a pointless timer");
});

test("the collapse log reports the delay it actually used", () => {
  // A hardcoded 「10 秒」 outlived the constant once already. Read the number from
  // CONFIG so the two cannot drift apart again.
  const body = sliceFn("scheduleCollapse");
  assert.match(body, /自动收起/, "the collapse log line is gone");
  assert.match(
    body,
    /Math\.round\(CONFIG\.panelAutoCollapseMs \/ 1000\)/,
    "the log line hardcodes its seconds again instead of reading CONFIG"
  );
});

test("remounting resets the hover flag", () => {
  const body = sliceFn("unmount");
  assert.match(body, /pointerOnPanel\s*=\s*false/, "unmount leaves the hover flag set — the next panel would never collapse");
});

test("closing the panel resets the hover flag", () => {
  // Closing with the pointer still on the panel hides it without moving the
  // pointer, so pointerleave may never arrive. Without this reset the flag stays
  // true and every later panel would be treated as hovered, i.e. immortal.
  const body = sliceFn("close");
  assert.match(body, /pointerOnPanel\s*=\s*false/, "close() leaves the hover flag set");
  assert.match(body, /cancelCollapse\(\)/, "close() leaves its own deadline armed");
});
