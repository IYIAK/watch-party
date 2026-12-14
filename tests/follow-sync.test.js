import { test } from "node:test";
import assert from "node:assert/strict";

// The userscript ships as a single Tampermonkey IIFE, so the follow math cannot
// be imported directly. This file pins the *contract* of hostPositionAt /
// playbackAgeSec / presenceAgeSec / needsAlign / nextFetchDelayMs with reference
// implementations kept in sync with the `syncEngine` module in
// userscript/watch-party.user.js. If you change the module, update this copy and
// these expectations together.

const CONFIG = {
  fetchIntervalIdleMs: 5000,
  fetchIntervalActiveMs: 1500,
  fetchIntervalHostMs: 1500,
  fetchIntervalSoloMs: 4000,
  longPollRestartMs: 150,
  reportIntervalMs: 3000,
  reportIntervalSoloMs: 30000,
  driftThresholdSec: 2,
  resumeAlignSec: 1,
  reportAgeMaxSec: 20,
  rateApplyGraceMs: 1200,
  rateFollowProtectionMs: 8000,
  rateMatchTolerance: 0.01
};

// Mirrors normalizeRateValue: a bad report must never hand the room a 0× player.
function normalizeRateValue(value) {
  const rate = Number(value);
  if (!Number.isFinite(rate) || rate <= 0) return 1;
  return rate;
}

// Mirrors rateMatches: is the local player already at the host's speed?
function rateMatches(hostRate, localRate) {
  return Math.abs(normalizeRateValue(hostRate) - normalizeRateValue(localRate)) <= CONFIG.rateMatchTolerance;
}

// Mirrors rateWritable: a member who just picked their own speed keeps it for
// the protection window; a tab that does not own sync never writes at all.
function rateWritable(now, lastManualAt, owning) {
  if (!owning) return false;
  return now - lastManualAt >= CONFIG.rateFollowProtectionMs;
}

// Mirrors noteRateChange's ownership test: a ratechange inside the window opened
// by our own write is ours, and so is one before we have ever written (the
// player restoring its remembered speed is not a user decision).
function isOurRateChange(now, lastProgrammaticAt) {
  if (!lastProgrammaticAt) return true;
  return now - lastProgrammaticAt <= CONFIG.rateApplyGraceMs;
}

// Mirrors publishableRate: while a member holds a speed of their own, the room
// keeps hearing the host's rate, so the host's extrapolation stays authoritative.
function publishableRate(localRate, hostRate, holdingOwnSpeed) {
  if (holdingOwnSpeed) return normalizeRateValue(hostRate);
  return normalizeRateValue(localRate);
}

// Where the host is right now, given how stale their report is. `rate` is the
// host's playback speed: at 1.5× they cover 1.5 seconds of video per second.
function hostPositionAt(state, ageSec) {
  const t = state && typeof state.currentTime === "number" ? state.currentTime : NaN;
  if (!Number.isFinite(t)) return null;
  if (state.paused || state.buffering) return t;
  const age = Number.isFinite(ageSec) && ageSec > 0 ? Math.min(ageSec, CONFIG.reportAgeMaxSec) : 0;
  const rate = Number(state.rate) > 0 && Number.isFinite(Number(state.rate)) ? Number(state.rate) : 1;
  return t + age * rate;
}

// Age of a *playback* report, measured on server timestamps only.
//
// Deliberately NOT capped. Capping it to the window it is later compared against
// turns "far beyond the window" into "exactly at the window", which is how the
// offline state used to become unreachable.
function playbackAgeSec(roomState, participant) {
  const serverNow = Date.parse((roomState && roomState.serverTime) || "");
  const sampledAt = Date.parse((participant && participant.state && participant.state.sampledAt) || "");
  if (!Number.isFinite(serverNow) || !Number.isFinite(sampledAt)) return 0;
  const age = (serverNow - sampledAt) / 1000;
  return age > 0 ? age : 0;
}

// Age of *any* sign of life from this row: reports and heartbeats both refresh
// updatedAt, so this is presence rather than playback.
function presenceAgeSec(roomState, participant) {
  const serverNow = Date.parse((roomState && roomState.serverTime) || "");
  const updatedAt = Date.parse((participant && participant.updatedAt) || "");
  if (!Number.isFinite(serverNow) || !Number.isFinite(updatedAt)) return 0;
  const age = (serverNow - updatedAt) / 1000;
  return age > 0 ? age : 0;
}

// Does the local player have to move?
function needsAlign(target, localTime, toleranceSec, protectedSeek) {
  if (protectedSeek) return false;
  if (!Number.isFinite(target) || !Number.isFinite(localTime)) return false;
  return Math.abs(target - localTime) > toleranceSec;
}

// Mirrors nextFetchDelayMs + reportDelayMs in the userscript.
function nextFetchDelayMs(ctx) {
  if (!ctx.inRoom) return CONFIG.fetchIntervalIdleMs;
  if (ctx.longPoll) {
    const failures = Number(ctx.failures) || 0;
    return failures ? Math.min(8000, 300 * 2 ** (failures - 1)) : CONFIG.longPollRestartMs;
  }
  if (ctx.solo) return CONFIG.fetchIntervalSoloMs;
  if (ctx.host) return CONFIG.fetchIntervalHostMs;
  return ctx.following ? CONFIG.fetchIntervalActiveMs : CONFIG.fetchIntervalIdleMs;
}

function reportDelayMs(ctx) {
  if (ctx.solo) return CONFIG.reportIntervalSoloMs;
  return CONFIG.reportIntervalMs;
}

// Which participant (if anyone) the room should be waiting for.
function waitingParticipant(roomState, selfId, skipWait, freshSec) {
  if (skipWait || !roomState || !Array.isArray(roomState.participants)) return null;
  let best = null;
  for (const p of roomState.participants) {
    if (p.participantId === selfId) continue;
    if (!p.state || !p.state.buffering) continue;
    if (playbackAgeSec(roomState, p) >= freshSec) continue;
    if (!best || Date.parse(p.updatedAt) > Date.parse(best.updatedAt)) best = p;
  }
  return best ? { participantId: best.participantId, name: best.displayName || "朋友" } : null;
}

// Is a drag far enough from the host to be worth interrupting them for?
function worthRequesting(hostTarget, localTime, minDriftSec) {
  if (!Number.isFinite(hostTarget) || !Number.isFinite(localTime)) return false;
  return Math.abs(hostTarget - localTime) >= minDriftSec;
}

const T0 = "2026-06-30T12:00:00.000Z";
const at = (iso, seconds) => new Date(Date.parse(iso) + seconds * 1000).toISOString();

// ---------------------------------------------------------------------------
// The bug this was written for
// ---------------------------------------------------------------------------

test("a late follower is pulled to where the host really is", () => {
  // Host pressed play at 20s and reported immediately; the follower only polls
  // six seconds later.
  const host = { state: { currentTime: 20, paused: false, sampledAt: T0 }, updatedAt: T0 };
  const roomState = { serverTime: at(T0, 6) };

  const age = playbackAgeSec(roomState, host);
  assert.equal(age, 6);

  const target = hostPositionAt(host.state, age);
  assert.equal(target, 26);

  // The follower is still parked at 20s, so it must align before resuming.
  assert.equal(needsAlign(target, 20, CONFIG.resumeAlignSec, false), true);

  // The old code compared against the *reported* position and saw no drift at
  // all — that is why the offset used to be permanent.
  assert.equal(needsAlign(host.state.currentTime, 20, CONFIG.resumeAlignSec, false), false);
});

test("drift correction also aims at the extrapolated position", () => {
  const host = { state: { currentTime: 100, paused: false, sampledAt: T0 }, updatedAt: T0 };
  const roomState = { serverTime: at(T0, 4) };
  const target = hostPositionAt(host.state, playbackAgeSec(roomState, host));
  assert.equal(target, 104);
  // 103s locally is 1s behind the real position: inside the 2s drift tolerance,
  // so no seek is issued.
  assert.equal(needsAlign(target, 103, CONFIG.driftThresholdSec, false), false);
  // 95s locally is 9s behind: correct it.
  assert.equal(needsAlign(target, 95, CONFIG.driftThresholdSec, false), true);
});

// ---------------------------------------------------------------------------
// hostPositionAt
// ---------------------------------------------------------------------------

test("a paused or buffering host does not move while the report ages", () => {
  assert.equal(hostPositionAt({ currentTime: 30, paused: true }, 7), 30);
  assert.equal(hostPositionAt({ currentTime: 30, paused: false }, 7), 37);
  // A host on 1.5× covers 10.5 seconds of video in those 7 seconds of clock.
  assert.equal(hostPositionAt({ currentTime: 30, paused: false, rate: 1.5 }, 7), 40.5);
  // A missing or nonsense rate falls back to 1× instead of poisoning the target.
  assert.equal(hostPositionAt({ currentTime: 30, paused: false, rate: 0 }, 7), 37);
  assert.equal(hostPositionAt({ currentTime: 30, paused: false, rate: "fast" }, 7), 37);
  assert.equal(hostPositionAt({ currentTime: 30, paused: false, buffering: true }, 7), 30);
});

test("hostPositionAt clamps the age and ignores nonsense", () => {
  assert.equal(hostPositionAt({ currentTime: 10, paused: false }, 999), 10 + CONFIG.reportAgeMaxSec);
  assert.equal(hostPositionAt({ currentTime: 10, paused: false }, -5), 10);
  assert.equal(hostPositionAt({ currentTime: 10, paused: false }, NaN), 10);
  assert.equal(hostPositionAt({ currentTime: 10, paused: false }, undefined), 10);
});

test("hostPositionAt returns null when there is no usable position", () => {
  assert.equal(hostPositionAt({ paused: false }, 5), null);
  assert.equal(hostPositionAt({ currentTime: "abc", paused: false }, 5), null);
  assert.equal(hostPositionAt({ currentTime: null, paused: false }, 5), null);
  assert.equal(hostPositionAt(null, 5), null);
  assert.equal(hostPositionAt(undefined, 5), null);
});

// ---------------------------------------------------------------------------
// playbackAgeSec / presenceAgeSec
// ---------------------------------------------------------------------------

test("both ages use server timestamps only", () => {
  const participant = { updatedAt: T0, state: { sampledAt: T0 } };
  assert.equal(playbackAgeSec({ serverTime: at(T0, 7) }, participant), 7);
  assert.equal(presenceAgeSec({ serverTime: at(T0, 7) }, participant), 7);
  assert.equal(presenceAgeSec({ serverTime: at(T0, 0.5) }, participant), 0.5);
});

test("neither age guesses from a local clock", () => {
  const participant = { updatedAt: T0, state: { sampledAt: T0 } };
  // No serverTime at all (older Worker), or unparseable values: treat as fresh
  // rather than subtracting a local clock that may be minutes off.
  assert.equal(playbackAgeSec({}, participant), 0);
  assert.equal(presenceAgeSec({}, participant), 0);
  assert.equal(playbackAgeSec({ serverTime: "not-a-date" }, participant), 0);
  assert.equal(presenceAgeSec({ serverTime: "not-a-date" }, participant), 0);
  assert.equal(playbackAgeSec({ serverTime: at(T0, 7) }, {}), 0);
  assert.equal(presenceAgeSec({ serverTime: at(T0, 7) }, {}), 0);
  assert.equal(playbackAgeSec(null, participant), 0);
  assert.equal(presenceAgeSec(null, participant), 0);
});

test("a heartbeat refreshes presence but never playback", () => {
  // The report happened at T0; six minutes later the tab pings again, which
  // rewrites updatedAt and leaves state_json alone. Before the split this row
  // aged from the report for both purposes and was declared offline while its
  // tab was wide open.
  const participant = { updatedAt: at(T0, 360), state: { sampledAt: T0 } };
  const roomState = { serverTime: at(T0, 361) };
  assert.equal(presenceAgeSec(roomState, participant), 1);
  assert.equal(playbackAgeSec(roomState, participant), 361);
});

test("ages are never capped and never go negative", () => {
  const participant = { updatedAt: T0, state: { sampledAt: T0 } };
  // Capping the age to the window it is later compared against is what used to
  // make "far beyond the window" indistinguishable from "exactly at it".
  assert.equal(presenceAgeSec({ serverTime: at(T0, 600) }, participant), 600);
  assert.equal(playbackAgeSec({ serverTime: at(T0, 600) }, participant), 600);
  // A stamp in the future is bogus; treat it as fresh, not negative.
  assert.equal(presenceAgeSec({ serverTime: at(T0, -3) }, participant), 0);
  assert.equal(playbackAgeSec({ serverTime: at(T0, -3) }, participant), 0);
});

// ---------------------------------------------------------------------------
// needsAlign
// ---------------------------------------------------------------------------

test("needsAlign respects tolerance and manual seeks", () => {
  assert.equal(needsAlign(10, 10.5, 1, false), false); // within tolerance
  assert.equal(needsAlign(10, 11.5, 1, false), true); // outside tolerance
  assert.equal(needsAlign(10, 20, 1, true), false); // user just dragged the bar
  assert.equal(needsAlign(null, 10, 1, false), false);
  assert.equal(needsAlign(10, NaN, 1, false), false);
});

// ---------------------------------------------------------------------------
// nextFetchDelayMs
// ---------------------------------------------------------------------------

test("only a tab that can actually be moved polls fast", () => {
  // A following member has to notice the host's play/pause within ~1.5s.
  assert.equal(
    nextFetchDelayMs({ inRoom: true, solo: false, following: true }),
    CONFIG.fetchIntervalActiveMs
  );
  // The host never follows, but it still polls at the fast rate: that poll is
  // how a stalled member, a seek request or a joiner gets noticed.
  assert.equal(
    nextFetchDelayMs({ inRoom: true, solo: false, host: true }),
    CONFIG.fetchIntervalHostMs
  );
  // A member who is not following (different video, auto-follow off) cannot be
  // pulled anywhere — the fast rate would be pure traffic for nothing. In
  // practice such a tab long-polls instead, so this is the fallback path.
  assert.equal(
    nextFetchDelayMs({ inRoom: true, solo: false, following: false }),
    CONFIG.fetchIntervalIdleMs
  );
  assert.equal(nextFetchDelayMs({ inRoom: true, solo: true, following: false }), CONFIG.fetchIntervalSoloMs);
  assert.equal(nextFetchDelayMs({ inRoom: true, solo: true, host: true }), CONFIG.fetchIntervalSoloMs);
  assert.equal(nextFetchDelayMs({ inRoom: false, solo: false, following: false }), CONFIG.fetchIntervalIdleMs);
});

test("solo heartbeat drops but a populated room keeps the fast beat", () => {
  assert.equal(reportDelayMs({ solo: true }), CONFIG.reportIntervalSoloMs);
  assert.equal(reportDelayMs({ solo: false }), CONFIG.reportIntervalMs);
});

// Mirrors the re-arm in fetchNow: only crossing the solo/non-solo line changes the
// heartbeat cadence. Rescheduling on every roster change would reset the timer
// every couple of seconds and the heartbeat would never fire; not rescheduling at
// all left a freshly loaded tab on the 30s solo beat for half a minute.
function shouldRearmBeat(prevCount, count) {
  return (prevCount <= 1) !== (count <= 1);
}

test("the heartbeat is re-armed when the solo line is crossed", () => {
  assert.equal(shouldRearmBeat(0, 2), true, "first roster after a page load");
  assert.equal(shouldRearmBeat(1, 2), true, "somebody joined");
  assert.equal(shouldRearmBeat(2, 1), true, "everybody else left");
  assert.equal(shouldRearmBeat(2, 3), false, "same cadence");
  assert.equal(shouldRearmBeat(3, 2), false);
  assert.equal(shouldRearmBeat(1, 1), false);
});

test("an hour in a room costs a few thousand requests at most", () => {
  const hour = 60 * 60 * 1000;
  const perHour = (reportMs, fetchMs) => hour / reportMs + hour / fetchMs;
  // The host polls at 1.5s and reports every 3s: ~3.6k/hour, about 1 request per
  // second. Trivial for one server, and the reason the old 5s cadence could go.
  const host = perHour(CONFIG.reportIntervalMs, CONFIG.fetchIntervalHostMs);
  assert.ok(host < 4000, `host hour should stay under 4k, got ${Math.round(host)}`);
  // Alone: the poll slows to 4s and the heartbeat to 30s.
  const solo = perHour(CONFIG.reportIntervalSoloMs, CONFIG.fetchIntervalSoloMs);
  assert.ok(solo < 1300, `solo hour should stay under 1.3k, got ${Math.round(solo)}`);
});

test("a held request replaces the fast tick instead of adding to it", () => {
  const hour = 60 * 60 * 1000;
  // In a two-person room a long poll comes back once per host heartbeat, then
  // re-arms immediately. That is the floor — it cannot be beaten while both
  // sides still write every 5s.
  const longPollPerHour = hour / CONFIG.reportIntervalMs;
  const fastTickPerHour = hour / CONFIG.fetchIntervalActiveMs;
  assert.ok(
    longPollPerHour <= fastTickPerHour / 2,
    `a held request should cost at most half the tick it replaces, got ${longPollPerHour} vs ${fastTickPerHour}`
  );

  assert.equal(nextFetchDelayMs({ inRoom: true, longPoll: true }), CONFIG.longPollRestartMs);
  assert.equal(nextFetchDelayMs({ inRoom: true, longPoll: true, failures: 1 }), 300);
  assert.equal(nextFetchDelayMs({ inRoom: true, longPoll: true, failures: 9 }), 8000);
  assert.equal(nextFetchDelayMs({ inRoom: false, longPoll: true }), CONFIG.fetchIntervalIdleMs);
});

// ---------------------------------------------------------------------------
// isOurSeek
// ---------------------------------------------------------------------------
// Mirrors isOurSeek in the userscript. Two ways to claim a seeked event as ours,
// and no way to deny one: arriving quickly is enough, and so is arriving late but
// landing on our target. The landing position must never *disown* a fast event —
// players snap to keyframes, and that mistake froze members for ten seconds.
function isOurSeek({ settled = false, sinceMs, target = null, localTime = null }) {
  if (settled) return false;
  if (sinceMs > 5000) return false;
  if (sinceMs <= 600) return true;
  if (Number.isFinite(localTime) && target !== null) {
    return Math.abs(localTime - target) <= 1;
  }
  return false;
}

test("a slow seek that lands on our target is still ours", () => {
  // Buffering delayed the event by 2s; the old rule read it as a user drag.
  assert.equal(isOurSeek({ sinceMs: 2000, target: 1200, localTime: 1200.4 }), true);
  assert.equal(isOurSeek({ sinceMs: 4000, target: 300, localTime: 299.2 }), true);
  // Landed somewhere else, and late: the user moved it while we were seeking.
  assert.equal(isOurSeek({ sinceMs: 2000, target: 1200, localTime: 30 }), false);
  // An instant seek is ours even before the player reports a position.
  assert.equal(isOurSeek({ sinceMs: 120, target: 600 }), true);
  // The same event a second later, player still silent, is not.
  assert.equal(isOurSeek({ sinceMs: 900, target: 600 }), false);
  // Nothing is ours once the window closed or the seek already settled.
  assert.equal(isOurSeek({ sinceMs: 6000, target: 600, localTime: 600 }), false);
  assert.equal(isOurSeek({ settled: true, sinceMs: 50, target: 600, localTime: 600 }), false);
});

test("a fast seek stays ours even when the player snapped to a keyframe", () => {
  // The regression: landing 6s away from the target must not turn a 400ms seek
  // into "the user dragged the timeline" — that armed the 10s protection.
  assert.equal(isOurSeek({ sinceMs: 400, target: 1200, localTime: 1194 }), true);
  assert.equal(isOurSeek({ sinceMs: 580, target: 1200, localTime: 600 }), true);
});


// ---------------------------------------------------------------------------
// Cross-tab: which tab may report
// ---------------------------------------------------------------------------
// Sync ownership is now an explicit, user-clicked record; nothing takes the job
// over on a timer, because a timer cannot tell "that tab is closed" from "that
// tab is backgrounded and Chrome throttled it". The mirrors below pin down the
// two rules that replaced the old watchdog.

const OWNER_STALE_MS = 180000; // CONFIG.ownerStaleMs

// Mirrors syncOwner.looksAbandoned (userscript). Only ever used to *hint*; the
// threshold is minutes on purpose, because hidden tabs are throttled to about one
// timer per minute.
function ownerLooksAbandoned(rec, now) {
  if (!rec || !rec.ownerTabId) return false;
  return now - (Number(rec.at) || 0) > OWNER_STALE_MS;
}

// Mirrors syncOwner.isOwner / takeHandoff: ownership is per room and per tab id,
// and a brand-new tab (fresh sessionStorage id) is never the owner.
function isOwner(rec, roomId, tabId) {
  return Boolean(rec && rec.roomId === roomId && rec.ownerTabId === tabId);
}

test("only the explicitly chosen tab is the owner", () => {
  const rec = { roomId: "ABC123", ownerTabId: "tab-a", at: 1000 };
  assert.equal(isOwner(rec, "ABC123", "tab-a"), true);
  // A different tab — including one that just opened — never inherits the job.
  assert.equal(isOwner(rec, "ABC123", "tab-b"), false);
  // Nor does a record for another room.
  assert.equal(isOwner(rec, "ZZZ999", "tab-a"), false);
  // After leaving, nobody owns it.
  assert.equal(isOwner({ roomId: "ABC123", ownerTabId: null }, "ABC123", "tab-a"), false);
});

test("an abandoned owner is only ever a hint", () => {
  const now = 1000000;
  assert.equal(ownerLooksAbandoned({ ownerTabId: "tab-a", at: now - 1000 }, now), false);
  assert.equal(ownerLooksAbandoned({ ownerTabId: "tab-a", at: now - 60000 }, now), false);
  // A backgrounded tab that still ticks once a minute stays "alive" here.
  assert.equal(ownerLooksAbandoned({ ownerTabId: "tab-a", at: now - 70000 }, now), false);
  // Four minutes of silence: say so in the panel (the user still clicks).
  assert.equal(ownerLooksAbandoned({ ownerTabId: "tab-a", at: now - 240000 }, now), true);
  assert.equal(ownerLooksAbandoned(null, now), false);
});

// ---------------------------------------------------------------------------
// Cross-tab: a duplicated tab must not inherit the job
// ---------------------------------------------------------------------------
// A duplicated tab ("duplicate tab", a same-origin ctrl+click, window.open) gets a
// *copy* of sessionStorage, so it would believe it is the chosen tab and report as
// well. syncOwner asks the other tabs; these mirrors pin down who may answer and
// what a heard answer means.

function shouldAnswer(msg, selfId, settled, leaving) {
  if (!msg || msg.tabId !== selfId) return false;
  return msg.type === "who-has" && settled && !leaving;
}

// Mirrors syncOwner.confirmTabIdentity's verdict.
function identityAfter(answered) {
  return answered ? "copy" : "mine";
}

test("only a settled, still-loaded tab answers the identity probe", () => {
  const probe = { type: "who-has", tabId: "t1" };
  assert.equal(shouldAnswer(probe, "t1", true, false), true);
  // Still asking itself: it has not really taken this id yet.
  assert.equal(shouldAnswer(probe, "t1", false, false), false);
  // Unloading: its own reload must not look like a duplicate.
  assert.equal(shouldAnswer(probe, "t1", true, true), false);
  // Somebody else's id, or not a probe.
  assert.equal(shouldAnswer(probe, "t2", true, false), false);
  assert.equal(shouldAnswer({ type: "have", tabId: "t1" }, "t1", true, true), false);
  assert.equal(shouldAnswer(null, "t1", true, false), false);
});

test("a heard answer means this page is the copy", () => {
  // Copy: replace the id (which also makes it passive) and let the original run.
  assert.equal(identityAfter(true), "copy");
  // Nothing answered: a plain reload of the chosen tab keeps syncing.
  assert.equal(identityAfter(false), "mine");
});

// ---------------------------------------------------------------------------
// Co-op: waiting for a stalled participant
// ---------------------------------------------------------------------------

const STALL_FRESH = 10;

function participant(id, stateOver = {}, updatedAt = T0) {
  return {
    participantId: id,
    displayName: id,
    updatedAt,
    // A playback report carries its own sampledAt, and playback age is measured
    // from that — never from updatedAt, which a heartbeat also refreshes.
    state: { currentTime: 10, paused: false, buffering: false, sampledAt: updatedAt, ...stateOver }
  };
}
function room(participants, serverOffsetSec) {
  return { serverTime: at(T0, serverOffsetSec), participants };
}

test("nobody is waited for while everybody is playing", () => {
  const state = room([participant("p_host"), participant("p_me")], 1);
  assert.equal(waitingParticipant(state, "p_me", false, STALL_FRESH), null);
  assert.equal(waitingParticipant(state, "p_me", true, STALL_FRESH), null);
  assert.equal(waitingParticipant(null, "p_me", false, STALL_FRESH), null);
});

test("a stuck participant makes the room wait for them", () => {
  const state = room([participant("p_host", { buffering: true }), participant("p_me")], 1);
  assert.deepEqual(waitingParticipant(state, "p_me", false, STALL_FRESH), {
    participantId: "p_host",
    name: "p_host"
  });
});

test("you never wait for yourself", () => {
  const state = room([participant("p_host"), participant("p_me", { buffering: true })], 1);
  assert.equal(waitingParticipant(state, "p_me", false, STALL_FRESH), null);
});

test("a stale stall signal is ignored so a closed tab cannot freeze the room", () => {
  // The report is 30s old: that tab is probably gone, not buffering.
  const stale = room([participant("p_host", { buffering: true })], 30);
  assert.equal(waitingParticipant(stale, "p_me", false, STALL_FRESH), null);
  // One second short of the cutoff is still honoured.
  const fresh = room([participant("p_host", { buffering: true })], STALL_FRESH - 1);
  assert.ok(waitingParticipant(fresh, "p_me", false, STALL_FRESH));
});

test("skipWait ends the wait for everyone", () => {
  const state = room([participant("p_host", { buffering: true })], 1);
  assert.equal(waitingParticipant(state, "p_me", true, STALL_FRESH), null);
});

test("when several people are stuck the most recent one is named", () => {
  const older = participant("p_a", { buffering: true }, at(T0, -8));
  const newer = participant("p_b", { buffering: true }, at(T0, -2));
  const state = room([older, newer, participant("p_me")], 1);
  assert.equal(waitingParticipant(state, "p_me", false, STALL_FRESH).participantId, "p_b");
});

// ---------------------------------------------------------------------------
// Co-op: the mismatch verdict is debounced so it cannot flicker
// ---------------------------------------------------------------------------

function nextMismatchState(showing, votes, sameVideo, steady) {
  const next = sameVideo
    ? { same: votes.same + 1, diff: 0 }
    : { same: 0, diff: votes.diff + 1 };
  if (showing) return { showing: next.same < steady, votes: next };
  return { showing: next.diff >= steady, votes: next };
}

// Mirrors videoIdentity.reliableComparison + the `steady` choice in applyFollow.
// Two URL-derived keys cannot flap, so they must not wait for a second poll — that
// wait is what made the jump button appear ~10s late on the slow poll rate.
function reliableComparison(local, host) {
  const lk = local && local.videoKey;
  const hk = host && host.videoKey;
  const isFeat = (k) => typeof k === "string" && k.startsWith("feat:");
  return Boolean(lk && hk && !isFeat(lk) && !isFeat(hk));
}

function steadyPolls(local, host, configured) {
  return reliableComparison(local, host) ? 1 : configured;
}

test("a mismatch between two real video keys shows on the first poll", () => {
  const local = { videoKey: "url:site/a" };
  const host = { videoKey: "url:site/b" };
  const steady = steadyPolls(local, host, 2);
  assert.equal(steady, 1);
  const state = nextMismatchState(false, { same: 0, diff: 0 }, false, steady);
  assert.equal(state.showing, true);
});

test("the weak fingerprint fallback keeps its two-poll debounce", () => {
  // No key on one side: only duration+title are comparable, and those arrive late.
  assert.equal(steadyPolls({ videoKey: "" }, { videoKey: "url:site/b" }, 2), 2);
  assert.equal(steadyPolls({ videoKey: "feat:100:T" }, { videoKey: "url:site/b" }, 2), 2);
  const first = nextMismatchState(false, { same: 0, diff: 0 }, false, 2);
  assert.equal(first.showing, false);
});

test("one disagreement is not enough to warn about a different video", () => {
  let state = nextMismatchState(false, { same: 0, diff: 0 }, false, 2);
  assert.equal(state.showing, false);
  state = nextMismatchState(state.showing, state.votes, false, 2);
  assert.equal(state.showing, true);
});

test("leaving a mismatch also needs two agreeing polls", () => {
  let state = nextMismatchState(true, { same: 0, diff: 2 }, true, 2);
  assert.equal(state.showing, true); // a single match is not enough
  state = nextMismatchState(state.showing, state.votes, true, 2);
  assert.equal(state.showing, false);
});

test("a flapping signal can never flicker the warning", () => {
  // diff/same/diff/same... never lands two samples in a row, so the panel never
  // changes state: that is the whole point of the hysteresis.
  let showing = false;
  let votes = { same: 0, diff: 0 };
  for (let i = 0; i < 6; i += 1) {
    const r = nextMismatchState(showing, votes, i % 2 === 1, 2);
    ({ showing, votes } = r);
    assert.equal(showing, false);
  }
  showing = true;
  votes = { same: 0, diff: 2 };
  for (let i = 0; i < 6; i += 1) {
    const r = nextMismatchState(showing, votes, i % 2 === 1, 2);
    ({ showing, votes } = r);
    assert.equal(showing, true);
  }
});

// ---------------------------------------------------------------------------
// Co-op: a member's drag is only a request
// ---------------------------------------------------------------------------

test("only a meaningful drag is sent to the host", () => {
  assert.equal(worthRequesting(100, 96, 5), false); // 4s: not worth asking
  assert.equal(worthRequesting(100, 95, 5), true); // exactly 5s counts
  assert.equal(worthRequesting(100, 40, 5), true);
  assert.equal(worthRequesting(null, 40, 5), false);
  assert.equal(worthRequesting(100, NaN, 5), false);
});

// ---------------------------------------------------------------------------
// Playback speed: matching the rate instead of correcting its symptom
// ---------------------------------------------------------------------------

test("a bad rate never hands the room a broken player", () => {
  assert.equal(normalizeRateValue(1.5), 1.5);
  assert.equal(normalizeRateValue("2"), 2);
  // Missing, zero, negative and nonsense all mean 1× — the server applies the
  // same floor, so a report that omits `rate` behaves like one that says 1.
  assert.equal(normalizeRateValue(undefined), 1);
  assert.equal(normalizeRateValue(null), 1);
  assert.equal(normalizeRateValue(0), 1);
  assert.equal(normalizeRateValue(-2), 1);
  assert.equal(normalizeRateValue("fast"), 1);
  assert.equal(normalizeRateValue(NaN), 1);
});

test("the host's speed is followed, a matching one is left alone", () => {
  assert.equal(rateMatches(1.5, 1), false);
  assert.equal(rateMatches(1.5, 1.5), true);
  // Float noise from the player must not count as a difference, or the panel
  // would rewrite the rate on every single poll.
  assert.equal(rateMatches(1.25, 1.250001), true);
  assert.equal(rateMatches(1, 1.25), false);
  // A missing local rate is 1×, not "unknown": that is what the adapter reports.
  assert.equal(rateMatches(1, undefined), true);
});

test("a rate the member picked themselves survives the protection window", () => {
  const now = 100000;
  // Our own write 1.2s ago is recognised as ours: keep following the host.
  assert.equal(rateWritable(now, 0, true), true);
  // The member picked 2× three seconds ago: leave them alone.
  assert.equal(rateWritable(now, now - 3000, true), false);
  // ...but only for eight seconds; after that the host wins again.
  assert.equal(rateWritable(now, now - CONFIG.rateFollowProtectionMs, true), true);
  assert.equal(rateWritable(now, now - CONFIG.rateFollowProtectionMs - 1, true), true);
  // A passive tab never writes playback rate at all.
  assert.equal(rateWritable(now, 0, false), false);
});

test("a ratechange before our first write is the player, not the user", () => {
  // B站 restores its own remembered speed on load, before the script has written
  // anything. Treating that as a deliberate pick would park the member on a stale
  // speed for the whole protection window.
  assert.equal(isOurRateChange(100000, 0), true);
  assert.equal(isOurRateChange(100000, 100000 - CONFIG.rateApplyGraceMs), true);
  assert.equal(isOurRateChange(100000, 100000 - CONFIG.rateApplyGraceMs - 1), false);
});

test("a member holding their own speed still publishes the host's", () => {
  // Not holding: publish what this tab really plays, so the host sees a follower
  // who is (correctly) at the same speed.
  assert.equal(publishableRate(1.5, 1.5, false), 1.5);
  // Holding: the room must not start extrapolating at *this member's* speed, or
  // the member would look like the reference and the host like the laggard.
  assert.equal(publishableRate(2, 1.5, true), 1.5);
  // No host report yet: 1× is the only safe reference.
  assert.equal(publishableRate(2, undefined, true), 1);
});

test("following the rate removes the drift that the seek correction chased", () => {
  // Host on 1.5×, member stuck on 1×. Over 5 seconds of clock the gap grows to
  // 2.5s of video: past the 2s drift threshold, so the member gets yanked back.
  const hostState = { currentTime: 30, paused: false, rate: 1.5 };
  const target = hostPositionAt(hostState, 5);
  assert.equal(target, 37.5);
  const stillAt1x = 30 + 5; // the member really advanced 1s per second
  assert.equal(needsAlign(target, stillAt1x, CONFIG.driftThresholdSec, false), true);
  // Once the rate is followed, the member advances at the same speed and the gap
  // stops growing — the correction stops firing and playback stays smooth.
  const atHostRate = 30 + 5 * 1.5;
  assert.equal(needsAlign(target, atHostRate, CONFIG.driftThresholdSec, false), false);
});

// ---------------------------------------------------------------------------
// How well do we know where the host is? live / stale / offline
//
// The rule that matters: while the host's report is stale the member is NOT
// corrected. With only an old snapshot, "the member is ahead" is equally
// consistent with a normally-playing member and with one that stalled, so there is
// no way to tell which direction to move — any correction would be a guess that
// yanks the member backwards during a heartbeat gap.
// ---------------------------------------------------------------------------

const SIGNAL_CFG = { ...CONFIG, presenceWindowMs: 90000, followExtrapolateMaxSec: 3.5 };

// Mirrors followSignalState in the userscript. Three inputs, because "gone" and
// "not publishing a timeline" are two different facts: presence silence is the
// only thing that makes somebody offline, and a host who is present but idle
// stops at stale (no timeline to follow) rather than disappearing.
function followSignalState(rawAgeSec, clampedAgeSec, presenceAgeSec, cfg) {
  if (!Number.isFinite(rawAgeSec)) return "live";
  if (Number.isFinite(presenceAgeSec) && presenceAgeSec * 1000 > cfg.presenceWindowMs) return "offline";
  if (rawAgeSec > clampedAgeSec + 0.01) return "stale";
  return "live";
}

// Mirrors resumeVerdict in the userscript.
function resumeVerdict(gapSec, driftSec, cfg) {
  if (gapSec * 1000 <= cfg.presenceWindowMs) return { kind: "silent" };
  if (!Number.isFinite(driftSec) || Math.abs(driftSec) <= cfg.driftThresholdSec) return { kind: "notice" };
  return { kind: "ask", driftSec };
}

test("a fresh report is live and gets extrapolated", () => {
  assert.equal(followSignalState(1, 1, 1, SIGNAL_CFG), "live");
  assert.equal(followSignalState(3.5, 3.5, 3.5, SIGNAL_CFG), "live");
});

test("beyond the extrapolation cap the signal is stale, not offline", () => {
  // The clamped age stops at 3.5 while the real age keeps growing, but the tab
  // is still checking in — there is nothing to follow, yet nobody has gone.
  assert.equal(followSignalState(10, 3.5, 1, SIGNAL_CFG), "stale");
  assert.equal(followSignalState(59, 3.5, 1, SIGNAL_CFG), "stale");
  assert.equal(followSignalState(600, 3.5, 1, SIGNAL_CFG), "stale");
});

test("a host who is present but idle stops at stale", () => {
  // The whole point of v2.3.0: presence and playback are separate facts. A tab
  // that has published no playback for ten minutes but is pinging every ten
  // seconds is online and idle, not offline.
  assert.equal(followSignalState(600, 3.5, 10, SIGNAL_CFG), "stale");
  // And a fresh playback report from a tab that has somehow gone quiet is not
  // enough to call it live forever.
  assert.equal(followSignalState(1, 1, 600, SIGNAL_CFG), "offline");
});

test("a long silence is offline", () => {
  assert.equal(followSignalState(120, 3.5, 120, SIGNAL_CFG), "offline");
  // Exactly at the window is still here; one millisecond past it is gone.
  assert.equal(followSignalState(91, 3.5, 90, SIGNAL_CFG), "stale");
  assert.equal(followSignalState(91, 3.5, 90.001, SIGNAL_CFG), "offline");
});

test("an unknown age is treated as live rather than guessed away", () => {
  // Missing data must never silently stop following.
  assert.equal(followSignalState(NaN, 0, NaN, SIGNAL_CFG), "live");
});

test("a short gap resumes silently", () => {
  // Ordinary heartbeat jitter: the member never noticed anything.
  assert.deepEqual(resumeVerdict(5, 12, SIGNAL_CFG), { kind: "silent" });
  assert.deepEqual(resumeVerdict(89, 30, SIGNAL_CFG), { kind: "silent" });
});

test("after a real outage, a small difference only gets a notice", () => {
  // This is the case worth getting right: the gap was long, but the two players
  // happen to agree, so there is nothing to decide and no buttons to show.
  assert.deepEqual(resumeVerdict(120, 1.5, SIGNAL_CFG), { kind: "notice" });
  assert.deepEqual(resumeVerdict(120, -2, SIGNAL_CFG), { kind: "notice" });
});

test("after a real outage, a real difference asks the user", () => {
  const verdict = resumeVerdict(600, -192, SIGNAL_CFG);
  assert.equal(verdict.kind, "ask");
  assert.equal(verdict.driftSec, -192);
});

test("an unknown difference is not treated as agreement", () => {
  // If either side has no position we cannot claim they match.
  assert.deepEqual(resumeVerdict(120, NaN, SIGNAL_CFG), { kind: "notice" });
});
