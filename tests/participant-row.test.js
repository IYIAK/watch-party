import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// ---------------------------------------------------------------------------
// The participant row's verdicts, tested against the shipped function.
//
// These rules used to be inline in renderInRoom, where a DOM was needed to see
// them — which is how a departed member ended up labelled 「已离开」
// 「不在同一视频」 and given a live-looking timestamp all at once. They are now
// one pure function, extracted here and executed as-is.
// ---------------------------------------------------------------------------

const SRC = readFileSync(new URL("../userscript/watch-party.user.js", import.meta.url), "utf8");

const STALE_MS = 90000;

function loadRowFlags() {
  const start = SRC.indexOf("    function participantRowFlags({");
  assert.notEqual(start, -1, "participantRowFlags is gone from the userscript");
  const end = SRC.indexOf("\n    }\n", start);
  assert.notEqual(end, -1, "could not find the end of participantRowFlags");
  const body = SRC.slice(start, end + "\n    }\n".length);
  // The shipped body is pure — every threshold arrives as an argument, so the
  // harness needs no CONFIG at all.
  return new Function(`"use strict"; ${body}\nreturn participantRowFlags;`)();
}

const rowFlags = loadRowFlags();
// The pill's presence count is built from the same verdicts, so it is extracted
// here too: 「▶ 3 人」 used to count rows the server had not deleted yet, which
// made a room where everybody left look occupied.
function loadPillHelpers() {
  function sliceFunction(name) {
    const start = SRC.indexOf(`    function ${name}(`);
    assert.notEqual(start, -1, `${name} is gone from the userscript`);
    const end = SRC.indexOf("\n    }\n", start);
    assert.notEqual(end, -1, `could not find the end of ${name}`);
    return SRC.slice(start, end + "\n    }\n".length);
  }
  const src = [sliceFunction("roomPresence"), sliceFunction("pillLabel")].join("\n");
  return new Function(
    `"use strict";
     const CONFIG = { presenceWindowMs: ${STALE_MS} };
     // Mirrors presenceAgeSec in the userscript: any sign of life refreshes
     // updatedAt, and the age is never capped.
     function presenceAgeSec(roomState, p) {
       const serverNow = Date.parse((roomState && roomState.serverTime) || "");
       const updatedAt = Date.parse((p && p.updatedAt) || "");
       if (!Number.isFinite(serverNow) || !Number.isFinite(updatedAt)) return 0;
       const age = (serverNow - updatedAt) / 1000;
       return age > 0 ? age : 0;
     }
     ${SRC.slice(SRC.indexOf("    function participantRowFlags({"), SRC.indexOf("\n    }\n", SRC.indexOf("    function participantRowFlags({")) + 7)}
     ${src}
     return { roomPresence, pillLabel };`
  )();
}

const pillHelpers = loadPillHelpers();

// A room snapshot whose participant ages are explicit.
function room(entries) {
  const nowMs = Date.parse("2026-11-12T12:00:00.000Z");
  return {
    serverTime: new Date(nowMs).toISOString(),
    participants: entries.map((e, i) => ({
      participantId: `p${i}`,
      displayName: `人${i}`,
      role: e.role || "participant",
      status: e.status || "active",
      updatedAt: new Date(nowMs - (e.ageMs || 0)).toISOString(),
      state: e.state || { videoKey: "bili:BV1", currentTime: 10, paused: false }
    }))
  };
}

function flags(overrides = {}) {
  return rowFlags({
    status: "active",
    role: "participant",
    state: { videoKey: "bili:BV1", currentTime: 30, paused: false },
    ageMs: 1000,
    // Fresh playback by default: this helper builds "present and playing" unless a
    // test says otherwise. Presence and playback freshness are separate now, and
    // `signal` is the same three-state scale the follower uses.
    signal: "live",
    hostVideoKey: "bili:BV1",
    staleMs: STALE_MS,
    ...overrides
  });
}

test("an active participant on the host's video has nothing to report", () => {
  const f = flags();
  assert.equal(f.inactive, false);
  assert.equal(f.live, true);
  assert.equal(f.syncing, true);
  assert.equal(f.idle, false);
  assert.equal(f.statusLabel, "");
  assert.equal(f.mismatch, false);
  assert.equal(f.forced, false);
});

test("an active participant on another video is flagged while they watch it", () => {
  const f = flags({ state: { videoKey: "bili:BV2", currentTime: 5, paused: false } });
  assert.equal(f.live, true);
  assert.equal(f.mismatch, true);
  assert.equal(f.statusLabel, "", "an active member has no status tag");
});

test("a departed member is only reported as gone", () => {
  // The bug this is about: leaving keeps the last state, so videoKey survives
  // and used to produce 「不在同一视频」 right next to 「已离开」.
  const f = flags({
    status: "left",
    state: { videoKey: "bili:OTHER", currentTime: 1341, paused: true, rate: 2 }
  });
  assert.equal(f.inactive, true);
  assert.equal(f.live, false, "nothing about their playback may be shown");
  assert.equal(f.statusLabel, "已离开");
  assert.equal(f.mismatch, false, "a gone member cannot be on the wrong video");
  assert.equal(f.forced, false);
  assert.equal(f.differs, false);
});

test("a member dropped for silence is only reported as offline", () => {
  const f = flags({
    status: "active", // still says active on the server; age is what decides
    ageMs: STALE_MS + 1,
    state: { videoKey: "bili:OTHER", currentTime: 4, paused: false }
  });
  assert.equal(f.inactive, true);
  assert.equal(f.live, false);
  assert.equal(f.statusLabel, "已离线");
  assert.equal(f.mismatch, false);
});

test("an explicit offline status wins even with a fresh timestamp", () => {
  const f = flags({ status: "offline", ageMs: 10 });
  assert.equal(f.inactive, true);
  assert.equal(f.statusLabel, "已离线");
});

test("a host that stopped syncing is present, not offline", () => {
  // The case that started this: the host had the page open but no tab had taken
  // over sync, and the panel said 「房主已离线」 while the header said 「你是房主」.
  const f = flags({
    role: "host",
    ageMs: 1000, // presence: fresh, the tab is pinging
    signal: "offline" // no tab is publishing playback at all
  });
  assert.equal(f.inactive, false, "the host is here");
  assert.equal(f.live, true);
  assert.equal(f.syncing, false, "but nothing is driving a player");
  assert.equal(f.idle, true);
  assert.equal(f.statusLabel, "", "an idle host is not a status tag — it has its own one");
  assert.equal(f.mismatch, false, "the host is never 'on a different video'");
});

test("a host is only 'offline' once presence itself is stale", () => {
  const f = flags({ role: "host", ageMs: STALE_MS + 1, signal: "offline" });
  assert.equal(f.inactive, true);
  assert.equal(f.statusLabel, "已离线");
});

test("a host inside the presence window is not called offline any more", () => {
  // There used to be a separate, much shorter window for hosts, which is what
  // printed 「房主已离线」 for somebody who was plainly still there.
  const f = flags({ role: "host", ageMs: STALE_MS - 1000, signal: "live" });
  assert.equal(f.inactive, false, "the old short host window is gone");
  assert.equal(f.syncing, true);
});

test("present but not playing never reports a video mismatch", () => {
  // With no fresh playback write we cannot say what they are watching.
  const f = flags({
    state: { videoKey: "bili:OTHER", paused: false },
    signal: "offline"
  });
  assert.equal(f.live, true);
  assert.equal(f.idle, true);
  assert.equal(f.differs, false);
  assert.equal(f.mismatch, false, "silence is not evidence of a different video");
});

test("a member who joined and never took over is present and idle", () => {
  // This is the whole point of the presence ping: reportState only ever came
  // from the tab that owned sync, so this person used to look offline.
  const f = flags({ state: {}, signal: "offline" });
  assert.equal(f.inactive, false);
  assert.equal(f.live, true);
  assert.equal(f.idle, true);
  assert.equal(f.syncing, false);
});

test("a lagging participant keeps their last position, frozen", () => {
  // Between the extrapolation cap and the offline window: we have a real position,
  // just an old one. The row keeps showing it (paintClocks stops advancing it) and
  // says 延迟, rather than pretending the person vanished.
  const f = flags({ signal: "stale" });
  assert.equal(f.inactive, false, "still present");
  assert.equal(f.live, true);
  assert.equal(f.syncing, false, "not driving the player any more");
  assert.equal(f.lagging, true);
  assert.equal(f.idle, false, "lagging is not the same as never having played");
  assert.equal(f.playback, "stale");
});

test("lagging and idle are different states, not one", () => {
  // 延迟 = we have an old position. 未同步 = we have none at all.
  const lagging = flags({ signal: "stale" });
  const idle = flags({ signal: "offline" });
  assert.notEqual(lagging.lagging, idle.lagging);
  assert.notEqual(lagging.idle, idle.idle);
  assert.equal(lagging.lagging && idle.idle, true);
});

test("a lagging participant is not judged on the wrong video", () => {
  // Their videoKey is from an old report, so it proves nothing about now.
  const f = flags({ signal: "stale", state: { videoKey: "bili:OTHER", paused: false } });
  assert.equal(f.differs, false);
  assert.equal(f.mismatch, false);
});

test("force-sync is a member's own choice, not a mismatch", () => {
  const f = flags({ state: { videoKey: "bili:OTHER", forceSync: true, paused: false } });
  assert.equal(f.live, true);
  assert.equal(f.syncing, true);
  assert.equal(f.differs, true);
  assert.equal(f.forced, true);
  assert.equal(f.mismatch, false, "forcing is following anyway, so not a warning");
});

test("a departed member who had forced sync shows neither tag", () => {
  const f = flags({ status: "left", state: { videoKey: "bili:OTHER", forceSync: true } });
  assert.equal(f.live, false);
  assert.equal(f.forced, false);
  assert.equal(f.mismatch, false);
  assert.equal(f.statusLabel, "已离开");
});

test("an unknown video key is never a difference", () => {
  // Missing information must not produce a warning in either direction.
  assert.equal(flags({ state: {} }).mismatch, false);
  assert.equal(flags({ state: { videoKey: "" } }).mismatch, false);
  assert.equal(flags({ hostVideoKey: null }).mismatch, false);
  assert.equal(flags({ state: { videoKey: "bili:BV1" }, hostVideoKey: null }).differs, false);
});

test("the speed carried on the row falls back to 1x", () => {
  assert.equal(flags({ state: { rate: 1.5 } }).rate, 1.5);
  for (const bad of [0, -1, "fast", undefined, null, NaN]) {
    assert.equal(flags({ state: { rate: bad } }).rate, 1, `rate ${String(bad)} must be 1x`);
  }
});

test("a missing state does not throw", () => {
  const f = flags({ state: undefined });
  assert.equal(f.inactive, false);
  assert.equal(f.mismatch, false);
  assert.equal(f.rate, 1);
});

// ---------------------------------------------------------------------------
// The pill's count
// ---------------------------------------------------------------------------

test("the pill counts who is present, not who the room remembers", () => {
  // The bug: a room where everybody left still showed 「3 人」, because the server
  // keeps the rows (and the pill counted the row list).
  const allGone = room([
    { status: "left", ageMs: 5000 },
    { status: "left", ageMs: 8000 },
    { ageMs: STALE_MS + 5000 } // dropped for silence, still in the list
  ]);
  const presence = pillHelpers.roomPresence(allGone);
  assert.equal(presence.online, 0, "nobody is actually in the room");
  assert.equal(presence.total, 3, "but the rows are still there");
  assert.equal(pillHelpers.pillLabel(presence), "▶ 0/3 人");
});

test("a fully present room does not show a fraction", () => {
  const everyone = room([{ role: "host" }, {}, {}]);
  const presence = pillHelpers.roomPresence(everyone);
  assert.equal(presence.online, 3);
  assert.equal(presence.total, 3);
  assert.equal(pillHelpers.pillLabel(presence), "▶ 3 人", "no redundant x/x when all are here");
});

test("the pill shows the fraction when somebody dropped", () => {
  const mixed = room([{ role: "host" }, {}, { status: "left", ageMs: 9000 }, { ageMs: STALE_MS + 1 }]);
  const presence = pillHelpers.roomPresence(mixed);
  assert.equal(presence.online, 2);
  assert.equal(presence.total, 4);
  assert.equal(pillHelpers.pillLabel(presence), "▶ 2/4 人");
});

test("presence is one question for everybody, host included", () => {
  // The host used to have a separate, much shorter window; that is gone. Anybody
  // inside the presence window counts, whether or not they are driving a player.
  const hostIdle = pillHelpers.roomPresence(room([{ role: "host", ageMs: 1000 }]));
  assert.equal(hostIdle.online, 1, "a present host counts even with no playback");
  assert.equal(pillHelpers.pillLabel(hostIdle), "▶ 1 人");

  // Past the presence window nobody counts, host or not.
  const gone = pillHelpers.roomPresence(room([{ role: "host", ageMs: STALE_MS + 1000 }]));
  assert.equal(gone.online, 0);
  assert.equal(pillHelpers.pillLabel(gone), "▶ 0/1 人");
});

test("somebody who never synced still counts toward the online number", () => {
  // This is what makes 「▶ 2/2 人」 correct for a room where one person is
  // watching the panel and the other is driving the player.
  const presence = pillHelpers.roomPresence(
    room([{ role: "host" }, { status: "left", ageMs: 9000 }, {}])
  );
  assert.equal(presence.online, 2);
  assert.equal(presence.total, 3);
  assert.equal(pillHelpers.pillLabel(presence), "▶ 2/3 人");
});

test("an empty or missing room never renders a nonsense count", () => {
  assert.equal(pillHelpers.pillLabel(pillHelpers.roomPresence(null)), "▶ 0 人");
  assert.equal(pillHelpers.pillLabel(pillHelpers.roomPresence({ participants: [] })), "▶ 0 人");
  assert.equal(pillHelpers.pillLabel(pillHelpers.roomPresence({})), "▶ 0 人");
});
