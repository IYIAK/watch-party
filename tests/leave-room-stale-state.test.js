import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Member-only follow state (the 「不同视频」 warning, its debounce votes and the
// 「房主已恢复」 resume prompt) outlived both a role transfer and leaving the
// room. The next panel render could then show a member bar in a room this tab
// hosts, or after the room is gone. These execute the real reset paths.

const SRC = readFileSync(new URL("../userscript/watch-party.user.js", import.meta.url), "utf8");

function sliceMethod(name) {
  const match = SRC.match(new RegExp(`^    function ${name}\\(`, "m"));
  assert.ok(match, `found ${name}`);
  const lines = SRC.slice(match.index).split("\n");
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i] === "    }") return lines.slice(0, i + 1).join("\n");
  }
  throw new Error(`could not find the end of ${name}`);
}

function runApplyFollow(room, initial) {
  const calls = [];
  const setup = initial || {};
  const fn = new Function(
    "roomStore",
    "onMismatch",
    `
      let mismatchVotes = ${JSON.stringify(setup.votes || { same: 3, diff: 2 })};
      let mismatchHost = ${JSON.stringify(setup.host === undefined ? { url: "https://old.example/video", videoKey: "bili:OLD" } : setup.host)};
      let pendingHostResume = ${JSON.stringify(setup.resume === undefined ? { driftSec: 4, at: 123, host: { currentTime: 10 } } : setup.resume)};
      let hostSilentSince = ${setup.hostSilentSince === undefined ? 123456 : setup.hostSilentSince};
      let hostOfflineNoticed = ${setup.hostOfflineNoticed === undefined ? true : setup.hostOfflineNoticed};
      ${sliceMethod("applyFollow")}
      applyFollow(null);
      return { mismatchVotes, mismatchHost, pendingHostResume, hostSilentSince, hostOfflineNoticed };
    `
  );
  const state = fn({ get: () => room }, (value) => calls.push(value));
  return { ...state, calls };
}

test("the host/no-room path of applyFollow clears stale member-only follow state", () => {
  for (const room of [{ roomId: "ROOM01", role: "host" }, null]) {
    const state = runApplyFollow(room);
    assert.deepEqual(state.mismatchVotes, { same: 0, diff: 0 }, "the mismatch debounce is reset");
    assert.equal(state.mismatchHost, null, "the mismatching host snapshot is dropped");
    assert.equal(state.pendingHostResume, null, "a pending resume question is dropped");
    assert.equal(state.hostSilentSince, 0, "the old host's silence window does not leak into the next role");
    assert.equal(state.hostOfflineNoticed, false);
    assert.deepEqual(state.calls, [null], "the panel is told to drop the mismatch warning");
  }
});

test("an already-clean host path does not trigger an extra mismatch repaint", () => {
  const state = runApplyFollow(
    { roomId: "ROOM01", role: "host" },
    { host: null, resume: null, votes: { same: 0, diff: 0 } }
  );
  assert.equal(state.mismatchHost, null);
  assert.equal(state.pendingHostResume, null);
  assert.deepEqual(state.calls, [], "onMismatch is only called when there was a warning to clear");
});

test("leaveRoom resets room-scoped follow state before another room can reuse the engine", () => {
  const released = [];
  const mismatchCalls = [];
  let stopped = 0;
  const fn = new Function(
    "roomStore",
    "syncOwner",
    "stop",
    "onMismatch",
    `
      let pendingRequest = { id: "r1" };
      let skipWaitActive = true;
      let announcedRequestId = "r1";
      let handledRequestIds = new Set(["r1"]);
      let waitingFor = { name: "朋友" };
      let lastHostVideoSig = "sig";
      let lastAutoOpenedHostSig = "sig";
      let lastPublishedState = { currentTime: 12 };
      let lastRoomState = { roomId: "ROOM01", participants: [] };
      let pendingHostResume = { driftSec: 9, at: 1, host: {} };
      let mismatchVotes = { same: 2, diff: 1 };
      let mismatchHost = { url: "https://old.example/video" };
      ${sliceMethod("leaveRoom")}
      leaveRoom();
      return {
        pendingRequest, skipWaitActive, announcedRequestId, handledRequestIds,
        waitingFor, lastHostVideoSig, lastAutoOpenedHostSig, lastPublishedState,
        lastRoomState, pendingHostResume, mismatchVotes, mismatchHost
      };
    `
  );
  const state = fn(
    { get: () => ({ roomId: "ROOM01", participantId: "p_self" }) },
    { release: (roomId) => released.push(roomId) },
    () => { stopped += 1; },
    (value) => mismatchCalls.push(value)
  );

  assert.equal(stopped, 1);
  assert.deepEqual(released, ["ROOM01"], "the shared sync owner is still released");
  assert.equal(state.pendingRequest, null);
  assert.equal(state.skipWaitActive, false);
  assert.equal(state.announcedRequestId, "");
  assert.deepEqual([...state.handledRequestIds], []);
  assert.equal(state.waitingFor, null);
  assert.equal(state.lastHostVideoSig, "");
  assert.equal(state.lastAutoOpenedHostSig, "");
  assert.equal(state.lastPublishedState, null);
  assert.equal(state.lastRoomState, null, "the old room's roster will not be rendered in the next one");
  assert.equal(state.pendingHostResume, null);
  assert.deepEqual(state.mismatchVotes, { same: 0, diff: 0 });
  assert.equal(state.mismatchHost, null);
  assert.deepEqual(mismatchCalls, [null]);
});
