import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// ---------------------------------------------------------------------------
// The panel must actually build. Twice it did not.
//
// v2.3.0 and v2.3.1 both shipped a `buildRoomPanel` that called a verdict helper
// defined in the *other* closure (first `followSignalState`, then
// `playbackLabelSignal`). Every render threw ReferenceError, so the panel froze
// on its first paint: the host still read 「未同步」 after taking over a tab, and
// creating a room looked like it failed because the panel never showed the room.
// 170 slice-based assertions were green throughout, because they re-executed
// function bodies on their own where the name happened to resolve, and because
// nothing ever built the panel.
//
// This test builds it for real. It loads the shipped source of `buildRoomPanel`
// together with the helpers it is allowed to use, stubs the room/settings, and
// renders a handful of representative room states. Any identifier the panel
// reaches for that is neither a parameter, a local, nor one of those helpers is
// a ReferenceError here — exactly the failure the user hit.
// ---------------------------------------------------------------------------

const SRC = readFileSync(new URL("../userscript/watch-party.user.js", import.meta.url), "utf8");

/** Slice a function out by name, indifferent to its indentation. */
function sliceFn(name) {
  const m = SRC.match(new RegExp(`^( *)(function ${name}\\()`, "m"));
  assert.ok(m, `${name} is gone from the userscript`);
  const indent = m[1];
  const at = m.index;
  const lines = SRC.slice(at).split("\n");
  // The body closes on the first line that is exactly this indent plus "}". A
  // line-based match is deliberate: brace counting gets confused by regex
  // literals and by destructured parameter lists, both of which occur here.
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === indent + "}") {
      return lines.slice(0, i + 1).join("\n");
    }
  }
  throw new Error(`could not find the end of ${name}`);
}

const CONFIG = {
  presenceWindowMs: 90000,
  playbackLabelStaleMs: 10000,
  // A position this old belongs to a tab that is gone; see playbackFacts.
  playbackIdleFallbackMs: 60000,
  followExtrapolateMaxSec: 3.5,
  driftThresholdSec: 2,
  reportAgeMaxSec: 20,
  rateFollowProtectionMs: 8000,
  rateMatchTolerance: 0.01
};

/**
 * Every function declared at module level (two-space indent) that does not touch
 * the DOM. Collected rather than listed on purpose: the bug this file exists for
 * was a helper living one closure too deep, and a hand-written list of "helpers
 * the panel may use" would silently keep working after such a move. With
 * collection, moving one back inside `syncEngine` makes it unavailable here and
 * the panel throws — the same ReferenceError the user saw.
 */
function moduleLevelHelpers() {
  const out = [];
  const re = /^ {2}function ([A-Za-z_$][\w$]*)\(/gm;
  let m;
  while ((m = re.exec(SRC))) {
    const name = m[1];
    let body;
    try {
      body = sliceFn(name);
    } catch {
      continue; // not a plain top-level function; skip
    }
    // Skip anything with side effects at definition time or DOM access.
    if (/\b(document|window|localStorage|sessionStorage|GM_|MutationObserver|BroadcastChannel)\b/.test(body)) continue;
    if (/^\s*(console\.|fetch\()/m.test(body)) continue;
    out.push(body);
  }
  return out;
}

/**
 * Evaluate the panel in the scope it really runs in: module-level helpers, the
 * panel-local helpers, and nothing else. `roomStore`, `settings` and `handlers`
 * are stubbed because they are closures over browser storage, not verdicts.
 */
function buildHarness() {
  const parts = [
    "const CONFIG = arguments[0];",
    "const roomStore = arguments[1];",
    "const settings = arguments[2];",
    "const handlers = arguments[3];",
    "const paintClocks = arguments[4];",
    // panelUi closure state the panel reads. Stubbed to the values a freshly
    // opened panel has; the point is only that nothing is undeclared.
    "let noticeText = arguments[5] || '';",
    "let noticeTone = arguments[6] || 'info';",
    "let connectionState = 'online';",
    "let claimingHost = false;",
    "let settingsOpen = false;",
    "let toastShownKey = '';",
    "let displayNameDraft = '';",
    "let lastPanelHtml = '';",
    "let lastPanelRoomId = '';",
    "let paintedState = null;",
    "let paintedAt = 0;",
    "const clockMemory = new Map();",
    "let updateInfo = null;",
    "let updatePendingRefresh = false;",
    // Everything the module exposes to both closures.
    ...moduleLevelHelpers(),
    // The panel's own helpers, which are declared inside panelUi.
    sliceFn("fmt"),
    sliceFn("participantRowFlags"),
    sliceFn("inlineNoticeMarkup"),
    sliceFn("buildRoomPanel"),
    "return buildRoomPanel;"
  ];
  return new Function(parts.join("\n"));
}

const DEFAULT_ROOM = {
  roomId: "TEST01",
  participantId: "p_self",
  role: "participant",
  hostToken: null,
  participantToken: "tok",
  recoveryToken: "rec"
};

function makePanel(overrides = {}) {
  const room = { ...DEFAULT_ROOM, ...(overrides.room || {}) };
  const notice = overrides.notice || { text: "", tone: "info" };
  const roomStore = {
    get: () => room,
    inRoom: () => true
  };
  const settings = {
    get: () => ({
      displayName: "我",
      forceSync: false,
      followPlayPause: true,
      followRate: true,
      autoOpenHostVideo: true
    })
  };
  const handlers = {
    isVideoDetected: () => true,
    isActive: () => overrides.active !== false,
    ownerLooksAbandoned: () => false,
    ownerTabId: () => null,
    getLocalState: () => overrides.localState || null,
    getMismatchHost: () => null,
    manualRateProtectionLeftMs: () => 0,
    getSeekRequest: () => null,
    getPendingHostResume: () => null,
    resolveHostResume: () => {},
    acceptSeekRequest: () => {},
    ignoreSeekRequest: () => {},
    getWaitingFor: () => null,
    skipWait: () => {},
    ...overrides.handlers
  };
  const factory = buildHarness();
  return factory(
    CONFIG,
    roomStore,
    settings,
    handlers,
    () => {},
    notice.text,
    notice.tone
  );
}

function participant(over = {}) {
  return {
    participantId: "p_host",
    displayName: "房主",
    role: "host",
    status: "active",
    updatedAt: new Date(Date.now() - 1000).toISOString(),
    state: {
      adapter: "bilibili",
      currentTime: 42.5,
      duration: 600,
      paused: false,
      buffering: false,
      rate: 1,
      videoKey: "bili:BV1WH4y1h72r",
      url: "https://www.bilibili.com/video/BV1WH4y1h72r",
      syncedAt: new Date(Date.now() - 1000).toISOString()
    },
    ...over
  };
}

function roomState(participants, over = {}) {
  return {
    roomId: "TEST01",
    hostParticipantId: participants[0] ? participants[0].participantId : null,
    serverTime: new Date().toISOString(),
    participants,
    ...over
  };
}

test("the panel builds for a healthy room", () => {
  const build = makePanel();
  const html = build(roomState([participant(), participant({ participantId: "p_self", role: "participant", displayName: "我" })]));
  assert.equal(typeof html, "string");
  assert.ok(html.length > 200, "the panel produced almost nothing");
  assert.match(html, /wp-list/, "the participant list is missing");
});

test("the panel builds when the host has no player at all", () => {
  // This is the exact live state that made the user file the bug: the host tab
  // sat on the bilibili home page, so the report carried adapter "no-video" and
  // no currentTime, while heartbeats kept arriving. The panel must build and say
  // 未同步 (present, nothing to follow) rather than throw.
  const build = makePanel();
  const idleHost = participant({
    state: {
      adapter: "no-video",
      duration: 0,
      paused: true,
      buffering: false,
      rate: 1,
      videoKey: "",
      url: "https://www.bilibili.com/",
      syncedAt: new Date().toISOString()
    }
  });
  delete idleHost.state.currentTime;
  const html = build(roomState([idleHost]));
  assert.match(html, /未同步/, "a present host with no player must read 未同步");
});

test("the panel builds when the host's last report is late", () => {
  const build = makePanel();
  const late = participant();
  late.state.syncedAt = new Date(Date.now() - 20000).toISOString();
  late.updatedAt = new Date(Date.now() - 1000).toISOString();
  const html = build(roomState([late]));
  assert.match(html, /延迟/, "a host whose reports stopped must read 延迟");
});

test("the panel builds with no host in the room", () => {
  const build = makePanel();
  const html = build(roomState([]));
  assert.match(html, /房间暂时没有房主|没有房主/, "an ownerless room must say so");
});

test("no snapshot yet says nothing about who is hosting", () => {
  // Before the first /state response arrives, `lastRoomState` is null and there
  // are no participants to read. That is not the same fact as an ownerless room,
  // but the panel used to render both as 「房间暂时没有房主」 — so every page load
  // and every join flashed a claim that was false and then corrected itself.
  const build = makePanel();
  const html = build(null);
  assert.match(html, /正在获取房间状态/, "a pending first fetch must say it is loading");
  assert.ok(!/没有房主/.test(html), "an unknown room must not be described as ownerless");
  assert.ok(!/暂无参与者/.test(html), "an unknown room has no known participant list to report empty");
  assert.ok(!/wp-host-status/.test(html), "the host status bar is a claim about data we do not have yet");
});

test("a snapshot from a previous room is not used to describe this one", () => {
  // `lastRoomState` is only ever replaced by a successful fetch, so for a moment
  // after joining room B the panel still holds room A's roster. Rendering it would
  // show A's people under B's code — the same "claim about data we do not have"
  // mistake, one room over.
  const build = makePanel();
  const stale = roomState([participant({ displayName: "另一个人" })], { roomId: "OTHER1" });
  const html = build(stale);
  assert.match(html, /正在获取房间状态/, "another room's roster must not be shown as this room's");
  assert.ok(!/另一个人/.test(html), "the previous room's participants must not leak in");
});

test("the loading panel keeps the buttons renderRoomPanel wires", () => {
  // renderRoomPanel binds #wp-copy, #wp-settings and #wp-leave without a null
  // guard, so a loading panel that omitted them would throw on first paint — the
  // very failure this branch exists to shorten.
  const build = makePanel();
  const html = build(null);
  for (const id of ["wp-copy", "wp-settings", "wp-leave", "wp-code"]) {
    assert.ok(html.includes(`id="${id}"`), `${id} went missing from the loading panel`);
  }
});

test("a room that really has no host still says so", () => {
  // The empty-room case is a real state with a real remedy (成为房主), and it has
  // a snapshot to prove it. Only a missing snapshot means "we do not know yet".
  const build = makePanel();
  const html = build(roomState([]));
  assert.match(html, /房间暂时没有房主/, "an ownerless room must still be named");
  assert.match(html, /wp-claim-host/, "and must still offer the takeover button");
  assert.ok(!/正在获取房间状态/.test(html), "a known-empty room is not still loading");
});

// The dot is the only status signal readable without reading a word, so its
// colour has to mean exactly one thing. It used to mean "connected": green for
// everybody still in the room, which made 未同步 and 延迟 indistinguishable from a
// healthy tab at a glance. These tests pin one colour per meaning, and pin the
// title that carries the same fact for anyone who cannot use colour.
function dotOf(html, displayName) {
  const rows = html.split('<div class="wp-p">').slice(1);
  for (const row of rows) {
    if (!row.includes(`>${displayName}`)) continue;
    const m = row.match(/<span class="wp-dot ([\w-]+)"(?: title="([^"]*)")?/);
    assert.ok(m, `the row for ${displayName} has no dot`);
    return { cls: m[1], title: m[2] || "" };
  }
  throw new Error(`no row for ${displayName}`);
}

test("a dot says exactly one thing per colour", () => {
  const build = makePanel();
  const healthy = participant();
  const self = participant({ participantId: "p_self", role: "participant", displayName: "我" });
  const html = build(roomState([healthy, self]));
  assert.equal(dotOf(html, "房主").cls, "fresh", "a following host is green");
});

test("a present participant who is not driving a player is yellow, not green", () => {
  // 未同步: the row is here (heartbeats arrive) but nothing of theirs is playing.
  const build = makePanel();
  const detached = participant({ participantId: "p_sleeper", role: "participant", displayName: "旁观" });
  detached.state.adapter = "no-video";
  delete detached.state.currentTime;
  detached.state.syncedAt = new Date().toISOString();
  const host = participant();
  const html = build(roomState([host, detached]));
  const dot = dotOf(html, "旁观");
  assert.equal(dot.cls, "pending", "a detached member must not look like a following one");
  assert.match(html, /未同步/, "and the row still names the state");
});

test("a host whose reports are late is yellow too", () => {
  // 延迟 shares the yellow with 未同步 on purpose: both mean "the clock is not
  // moving", and colouring them apart would invent an urgency difference that
  // neither state has. Only the tag distinguishes them, and only on a host.
  const build = makePanel();
  const late = participant();
  late.state.syncedAt = new Date(Date.now() - 20000).toISOString();
  late.updatedAt = new Date(Date.now() - 1000).toISOString();
  const html = build(roomState([late]));
  assert.equal(dotOf(html, "房主").cls, "pending", "a late host is yellow");
  assert.match(html, /延迟/, "the tag is what tells the two yellows apart");
});

test("a member on a different video is orange, never red", () => {
  // Red is reserved for "we could not talk to the room" — connection lost,
  // request rejected. Someone who opened another video has not failed; the same
  // fact is already orange in their name, their tag and the bar above the list.
  const build = makePanel();
  const elsewhere = participant({ participantId: "p_elsewhere", role: "participant", displayName: "别处" });
  elsewhere.state.videoKey = "bili:BV_OTHER";
  const html = build(roomState([participant(), elsewhere]));
  const dot = dotOf(html, "别处");
  assert.equal(dot.cls, "mismatch", "a different video is orange");
  assert.ok(!/wp-dot (error|danger|red)/.test(html), "rows must never use the error colour");
  assert.match(html, /不在同一视频/, "the tag still says it in words");
});

test("gone is grey, and every dot explains itself in a title", () => {
  const build = makePanel();
  const gone = participant({ participantId: "p_gone", role: "participant", displayName: "走了", status: "left" });
  const html = build(roomState([participant(), gone]));
  assert.equal(dotOf(html, "走了").cls, "stale", "a row that left is grey");
  for (const name of ["房主", "走了"]) {
    assert.ok(dotOf(html, name).title.length > 0, `the dot for ${name} must carry a title`);
  }
});

test("a closed tab's leftover position expires into 未同步 instead of 延迟", () => {
  // The live bug: the host closed the tab that was driving the player. Heartbeats
  // from a surviving tab keep the row present, but nothing will ever publish a
  // position again, so the last report still names a real player with a real
  // currentTime. Read literally that is 「延迟」 forever; after a minute it is
  // debris and must fall back to 「未同步」.
  const build = makePanel();
  const stale = participant();
  stale.state.syncedAt = new Date(Date.now() - 70000).toISOString();
  stale.state.paused = true;
  stale.updatedAt = new Date(Date.now() - 2000).toISOString();
  const html = build(roomState([stale]));
  assert.match(html, /未同步/, "a minute-old position with a live heartbeat is debris, not 延迟");
  assert.ok(!/延迟/.test(html), "the dead tab must not be reported as merely late");
});

test("a paused host is never labelled 延迟", () => {
  // A paused player has stopped moving: an old snapshot of it is still exactly
  // right, so there is nothing to be late about. Only a moving player can drift.
  const build = makePanel();
  const paused = participant();
  paused.state.paused = true;
  paused.state.buffering = false;
  paused.state.syncedAt = new Date(Date.now() - 20000).toISOString();
  paused.updatedAt = new Date(Date.now() - 1000).toISOString();
  const html = build(roomState([paused]));
  assert.ok(!/延迟/.test(html), "a paused host has no position to be late with");
});

test("a member is never labelled 延迟", () => {
  // Nobody follows a member's position — applyFollow reads the host only — so the
  // label would describe a number no one uses, and a throttled background tab
  // would make it flicker. Members have 在同步 / 未同步 / 已离线 and that is enough.
  const build = makePanel();
  const slowMember = participant({
    participantId: "p_member",
    role: "participant",
    displayName: "成员"
  });
  slowMember.state.paused = false;
  slowMember.state.syncedAt = new Date(Date.now() - 20000).toISOString();
  slowMember.updatedAt = new Date(Date.now() - 1000).toISOString();
  const html = build(roomState([participant(), slowMember]));
  assert.ok(!/延迟/.test(html), "only the host's lateness matters to anybody");
});

test("a blocked autoplay keeps a standing bar in the panel", () => {
  // The bubble version expired after a few seconds, which is the wrong lifetime
  // for a condition that lasts until the user clicks: the tab keeps refusing to
  // play however long they take to look at the panel.
  const build = makePanel({ handlers: { autoplayBlocked: () => true } });
  const html = build(roomState([participant(), participant({ participantId: "p_self", role: "participant" })]));
  assert.match(html, /点一下这个标签页/, "a blocked tab must say what to do");
});

test("the bar disappears once the block is gone", () => {
  const build = makePanel({ handlers: { autoplayBlocked: () => false } });
  const html = build(roomState([participant(), participant({ participantId: "p_self", role: "participant" })]));
  assert.ok(!/点一下这个标签页/.test(html), "a tab that can play must not keep asking to be clicked");
});

test("the panel builds for the host themselves", () => {
  const build = makePanel({ room: { role: "host", participantId: "p_host" } });
  const html = build(roomState([participant()], { hostParticipantId: "p_host" }));
  assert.match(html, /你是房主/);
});

test("the panel builds with a notice on screen", () => {
  const build = makePanel({ notice: { text: "创建房间失败：连不上同步服务", tone: "error" } });
  const html = build(roomState([participant()]));
  assert.match(html, /wp-inline-notice/, "a persistent notice must render inside the panel");
  assert.match(html, /连不上同步服务/);
});

test("the panel builds for a waiting member", () => {
  const build = makePanel({
    active: false,
    handlers: { getWaitingFor: () => ({ name: "房主" }), getLocalState: () => participant({ participantId: "p_self" }).state }
  });
  const html = build(roomState([participant(), participant({ participantId: "p_self", role: "participant" })]));
  assert.match(html, /当前标签页未在同步/);
});

// The standby hint used to read the shared record as "somebody is syncing" whenever
// it held a tab id. An idle tab that stopped syncing without handing off leaves
// exactly that record behind, so a host with no syncing tab was told 「同步正在另一个
// 标签页进行」 — about a tab that was doing nothing, possibly itself.
test("an idle tab whose own record is left behind is not told another tab is syncing", () => {
  const build = makePanel({
    active: false,
    handlers: { ownerTabId: () => "tab-self", ownerIsThisTab: () => true, ownerLooksAbandoned: () => false }
  });
  const html = build(roomState([participant(), participant({ participantId: "p_self", role: "participant" })]));
  assert.match(html, /同步已停止，可以重新接管/);
  assert.ok(!/另一个标签页/.test(html), "the leftover record names this tab, not another one");
});

test("a genuinely different tab still gets named as the one syncing", () => {
  const build = makePanel({
    active: false,
    handlers: { ownerTabId: () => "tab-other", ownerIsThisTab: () => false, ownerLooksAbandoned: () => false }
  });
  const html = build(roomState([participant(), participant({ participantId: "p_self", role: "participant" })]));
  assert.match(html, /同步正在另一个标签页进行/);
});

test("a silent owner is still reported as closed", () => {
  const build = makePanel({
    active: false,
    handlers: { ownerTabId: () => "tab-other", ownerIsThisTab: () => false, ownerLooksAbandoned: () => true }
  });
  const html = build(roomState([participant(), participant({ participantId: "p_self", role: "participant" })]));
  assert.match(html, /上次同步的标签页似乎已关闭/);
});

test("a room nobody is syncing says exactly that", () => {
  const build = makePanel({ active: false, handlers: { ownerTabId: () => null } });
  const html = build(roomState([participant(), participant({ participantId: "p_self", role: "participant" })]));
  assert.match(html, /还没有标签页接管同步/);
});

test("a host never renders the member-only mismatch or resume bars from stale state", () => {
  const staleMismatch = { url: "https://www.bilibili.com/video/BV1STALE", videoKey: "bili:BV1STALE" };
  const staleResume = { driftSec: 12, at: Date.now(), host: { currentTime: 30 } };
  const build = makePanel({
    room: { role: "host", participantId: "p_host" },
    handlers: {
      getMismatchHost: () => staleMismatch,
      getPendingHostResume: () => staleResume
    }
  });
  const html = build(roomState([participant({ participantId: "p_host" })]));
  assert.doesNotMatch(html, /wp-mismatch-bar/, "a host cannot be on the wrong video relative to itself");
  assert.doesNotMatch(html, /wp-resume-bar/, "a host has nobody to ask about resuming");
});

test("the same bars are still shown to a member who is not syncing", () => {
  const mismatch = { url: "https://www.bilibili.com/video/BV1HOST", videoKey: "bili:BV1HOST" };
  const resume = { driftSec: 12, at: Date.now(), host: { currentTime: 30 } };
  const build = makePanel({
    active: false,
    handlers: {
      getMismatchHost: () => mismatch,
      getPendingHostResume: () => resume
    }
  });
  const html = build(roomState([participant(), participant({ participantId: "p_self", role: "participant" })]));
  assert.match(html, /wp-mismatch-bar/);
  assert.match(html, /wp-resume-bar/);
});

test("an inactive mismatched member sees one mismatch card, not a competing standby card", () => {
  const mismatch = { url: "https://www.bilibili.com/video/BV1HOST", videoKey: "bili:BV1HOST" };
  const build = makePanel({
    active: false,
    handlers: { getMismatchHost: () => mismatch }
  });
  const html = build(roomState([participant(), participant({ participantId: "p_self", role: "participant" })]));
  assert.match(html, /id="wp-mismatch-bar"/);
  assert.match(html, /当前未同步，你和大家不在同一个视频。/);
  assert.match(html, /id="wp-goto"[^>]*>跳转到一起看的视频</);
  assert.match(html, /id="wp-force"[^>]*>仍在此页强制同步</);
  assert.doesNotMatch(html, /id="wp-standby"/, "the standby card would duplicate the same choice");
  assert.doesNotMatch(html, /id="wp-activate"/);
});

test("an inactive mismatched member without a detected player gets only the jump action", () => {
  const mismatch = { url: "https://www.bilibili.com/video/BV1HOST", videoKey: "bili:BV1HOST" };
  const build = makePanel({
    active: false,
    handlers: {
      getMismatchHost: () => mismatch,
      isVideoDetected: () => false
    }
  });
  const html = build(roomState([participant(), participant({ participantId: "p_self", role: "participant" })]));
  assert.match(html, /id="wp-mismatch-bar"/);
  assert.match(html, /id="wp-goto"/);
  assert.doesNotMatch(html, /id="wp-force"/, "nothing can be forced when there is no local player");
  assert.doesNotMatch(html, /id="wp-standby"/);
});

test("a mismatch stays quiet while another live tab is already syncing this room", () => {
  const mismatch = { url: "https://www.bilibili.com/video/BV1HOST", videoKey: "bili:BV1HOST" };
  const build = makePanel({
    active: false,
    handlers: {
      getMismatchHost: () => mismatch,
      ownerTabId: () => "tab-other",
      ownerIsThisTab: () => false,
      ownerLooksAbandoned: () => false
    }
  });
  const html = build(roomState([participant(), participant({ participantId: "p_self", role: "participant" })]));
  assert.match(html, /id="wp-standby"/);
  assert.match(html, /同步正在另一个标签页进行/);
  assert.doesNotMatch(html, /id="wp-mismatch-bar"/, "a side-browsing tab must not also show the orange warning");
  assert.doesNotMatch(html, /id="wp-force"/);
});

test("an abandoned owner is not treated as an active other tab syncing", () => {
  const mismatch = { url: "https://www.bilibili.com/video/BV1HOST", videoKey: "bili:BV1HOST" };
  const build = makePanel({
    active: false,
    handlers: {
      getMismatchHost: () => mismatch,
      ownerTabId: () => "tab-dead",
      ownerIsThisTab: () => false,
      ownerLooksAbandoned: () => true
    }
  });
  const html = build(roomState([participant(), participant({ participantId: "p_self", role: "participant" })]));
  assert.match(html, /id="wp-mismatch-bar"/);
  assert.match(html, /id="wp-force"/);
  assert.doesNotMatch(html, /id="wp-standby"/);
});

test("the mismatch card sits above the waiting, request, resume bars and the roster", () => {
  const mismatch = { url: "https://www.bilibili.com/video/BV1HOST", videoKey: "bili:BV1HOST" };
  const build = makePanel({
    active: false,
    handlers: {
      getMismatchHost: () => mismatch,
      getWaitingFor: () => ({ name: "朋友" }),
      getSeekRequest: () => ({ id: "r1", fromName: "朋友", time: 25 }),
      getPendingHostResume: () => ({ driftSec: 12, at: Date.now(), host: { currentTime: 30 } })
    }
  });
  const html = build(roomState([participant(), participant({ participantId: "p_self", role: "participant" })]));
  const at = (id) => {
    const index = html.indexOf(`id="${id}"`);
    assert.ok(index >= 0, `expected ${id} in the panel`);
    return index;
  };
  const mismatchAt = at("wp-mismatch-bar");
  assert.ok(mismatchAt < at("wp-wait-bar"), "mismatch warning comes before the waiting bar");
  assert.ok(mismatchAt < at("wp-seek-req"), "mismatch warning comes before the seek request bar");
  assert.ok(mismatchAt < at("wp-resume-bar"), "mismatch warning comes before the resume prompt");
  assert.ok(mismatchAt < at("wp-list"), "mismatch warning is no longer buried under the roster");
  assert.match(SRC, /#wp-mismatch-bar \{[^}]*margin: 8px 0 10px;/s);
});

// ---------------------------------------------------------------------------
// The harness must actually be able to fail.
//
// If it silently resolved names from some broader scope, the tests above would
// pass no matter where the helpers lived, and the file would be decoration. This
// pins the property that makes them meaningful: the verdict the panel labels with
// is visible *only* because it sits at module level. Move it back inside
// `syncEngine` and it drops out of the harness scope — which is exactly the
// ReferenceError that shipped twice.
// ---------------------------------------------------------------------------

test("the panel's helpers are reachable only from module level", () => {
  const helpers = moduleLevelHelpers().join("\n");
  for (const name of ["followSignalState", "playbackLabelSignal", "resumeVerdict"]) {
    assert.ok(
      new RegExp(`function ${name}\\(`).test(helpers),
      `${name} must be declared at module level, not inside a sibling closure`
    );
  }
});

test("a helper nested inside syncEngine is not visible to the panel", () => {
  // Reconstruct the broken shape in memory and confirm the harness would miss it.
  const at = SRC.search(/^ {2}function playbackLabelSignal\(/m);
  assert.ok(at > 0);
  const nested = SRC.replace(/^ {2}function playbackLabelSignal\(/m, "    function playbackLabelSignal(");
  const helpers = [];
  const re = /^ {2}function ([A-Za-z_$][\w$]*)\(/gm;
  let m;
  while ((m = re.exec(nested))) helpers.push(m[1]);
  assert.ok(
    !helpers.includes("playbackLabelSignal"),
    "a four-space-indented helper must not be collected as module level"
  );
  // And the unmodified source still collects it, so the two differ.
  assert.match(SRC, /^ {2}function playbackLabelSignal\(/m);
});
