import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// ---------------------------------------------------------------------------
// No needless panel rebuilds.
//
// The panel is one template string assigned to innerHTML. It used to be
// reassigned on every poll, which replaced the element under the pointer and
// cleared :hover — resting the mouse on a row's 「移除」 button made it flash
// once per update. The panel now compares the markup it would produce against
// what was last rendered and leaves the DOM alone when only the clock moved.
//
// These checks are structural on purpose: the behaviour depends on the shipped
// template, not on a copy of it.
// ---------------------------------------------------------------------------

const SRC = readFileSync(new URL("../userscript/watch-party.user.js", import.meta.url), "utf8");

test("the row template no longer interpolates the clock", () => {
  // The clock span must start empty; paintClocks() fills it in place. If it were
  // rendered into the markup, every poll would produce different HTML and the
  // rebuild short-circuit could never fire.
  const match = SRC.match(
    /<span class="wp-clock" data-pid="\$\{escapeHtml\(p\.participantId\)\}">([^<]*)<\/span>/
  );
  assert.ok(match, "the row template lost its wp-clock span");
  assert.equal(match[1].trim(), "", `the clock must not be rendered into the template (found ${JSON.stringify(match[1])})`);
});

test("render() skips the rebuild when the markup is unchanged", () => {
  assert.match(
    SRC,
    /if \(sameRoom && lastPanelHtml && html === lastPanelHtml\)/,
    "render() lost its 'unchanged markup' short circuit"
  );
  assert.match(SRC, /lastPanelHtml = html;/, "render() no longer records what it rendered");
  assert.match(SRC, /lastPanelRoomId = /, "render() no longer tracks the room the markup belongs to");
});

test("render() compares before writing, never after", () => {
  const start = SRC.indexOf("    function render() {");
  assert.notEqual(start, -1, "render() is gone");
  const body = SRC.slice(start);
  const shortcut = body.slice(0, body.indexOf("lastPanelHtml = html;"));
  // The innerHTML write must come AFTER the comparison, or a "no rebuild" path
  // would have already destroyed the DOM it wanted to keep.
  assert.ok(
    !shortcut.includes("body.innerHTML"),
    "render() must not write innerHTML before deciding"
  );
  assert.ok(shortcut.includes("paintClocks()"), "an unchanged panel must still refresh the clock");
});

test("the old hover-deferral machinery is gone", () => {
  // Deferring the rebuild while the pointer rested on a row was the workaround
  // for the previous flash. Its pointerout fallback fired once per poll and is
  // what caused the flash being fixed here.
  assert.ok(!SRC.includes("pendingRoomRender"), "pendingRoomRender still exists");
  assert.ok(
    !/addEventListener\("pointerout", \(ev\) => \{[\s\S]{0,240}?\.wp-p/.test(SRC),
    "the pointerout rebuild fallback is still wired to participant rows"
  );
});

test("the panel is built as a pure string before any DOM is touched", () => {
  // Comparing markup against what is on screen only works if building it has no
  // side effects: buildRoomPanel() must return the string, and the innerHTML
  // write must live in renderRoomPanel(). An earlier attempt compared *after*
  // assigning innerHTML, which meant restoring the previous DOM would have been a
  // serialise+parse round trip — silently dropping every event listener.
  assert.match(SRC, /function buildRoomPanel\(roomState\) \{/, "buildRoomPanel is gone");
  assert.match(SRC, /return html;\n    \}/, "buildRoomPanel does not return its markup");
  assert.match(SRC, /function renderRoomPanel\(html, roomState\) \{/, "renderRoomPanel is gone");

  const buildStart = SRC.indexOf("function buildRoomPanel(roomState) {");
  const buildEnd = SRC.indexOf("function renderRoomPanel(html, roomState) {");
  assert.ok(buildStart > 0 && buildEnd > buildStart, "unexpected function order");
  const buildBody = SRC.slice(buildStart, buildEnd);
  assert.ok(
    !buildBody.includes("body.innerHTML"),
    "buildRoomPanel must not touch the DOM (that is renderRoomPanel's job)"
  );
  console.log("  buildRoomPanel is side-effect free");
});

test("the clock still ticks, so an unchanged panel is not frozen", () => {
  assert.match(SRC, /clockTimer = setInterval\(paintClocks, 500\)/, "the clock ticker is gone");
  assert.match(SRC, /panel\.querySelectorAll\("\.wp-clock"\)/, "paintClocks no longer patches the clock spans");
});

test("a room with no host still offers a way to take over", () => {
  // Leaving as the host deletes the row and clears `hostParticipantId`, so there
  // is nothing to measure for silence. While the 成为房主 button only rendered for
  // 「已离开 / 已离线」 hosts, an ownerless room had no way back: the bar itself was
  // skipped and every member was stuck watching a room nobody could drive.
  const start = SRC.indexOf("    function buildRoomPanel(roomState) {");
  const end = SRC.indexOf("    function renderRoomPanel(html, roomState) {");
  assert.ok(start > 0 && end > start, "unexpected panel layout");
  const build = SRC.slice(start, end);

  assert.match(build, /const hostAbsent = !hostParticipant;/, "the no-host case is not detected");
  assert.match(
    build,
    /const hostCanBeClaimed = room\.role !== "host" && \(hostAbsent \|\| hostLeft \|\| hostOffline\);/,
    "an ownerless room must be claimable"
  );
  assert.match(build, /hostAbsent\s*\n?\s*\?\s*"房间暂时没有房主"/, "no status text for an ownerless room");
  // The bar is the only place the button exists, so it has to render for this case.
  assert.match(build, /wp-claim-host/, "the 成为房主 button is gone from the host status bar");
});

test("the ownerless branch comes first, so a missing row cannot fall through", () => {
  // The status text is a nested ternary. With the no-host case anywhere but
  // first, `hostLeft`/`hostOffline` (both false for a missing row) fall through
  // to "" and the bar — and its button — disappears again.
  const start = SRC.indexOf("const hostStatusText = hostAbsent");
  const end = SRC.indexOf("const hostStatusBar = ", start);
  assert.ok(start > 0 && end > start, "the host status text is gone");
  const block = SRC.slice(start, end);
  assert.ok(
    block.indexOf('"房间暂时没有房主"') < block.indexOf("hostLeft"),
    "the ownerless branch has to be the first one"
  );
});

test("a moving position is not part of what the row template prints", () => {
  // Sanity check on the premise: the fields rendered into a row are all
  // stable while someone plays, which is what makes the short-circuit work.
  const start = SRC.indexOf("    function participantRowFlags({");
  const end = SRC.indexOf("\n    }\n", start);
  const rowFlags = new Function(`"use strict"; ${SRC.slice(start, end + 7)} return participantRowFlags;`)();

  const base = { staleMs: 90000, signal: "live", hostVideoKey: "bili:BV1" };
  const state = { videoKey: "bili:BV1", currentTime: 100, paused: false, rate: 1.5 };
  const a = rowFlags({ ...base, status: "active", role: "participant", state, ageMs: 1000 });
  const b = rowFlags({ ...base, status: "active", role: "participant", state: { ...state, currentTime: 103 }, ageMs: 1000 });
  assert.equal(a.inactive, b.inactive);
  assert.equal(a.rate, b.rate);
  assert.equal(a.statusLabel, b.statusLabel);
  assert.equal(a.mismatch, b.mismatch);
});

// ---------------------------------------------------------------------------
// 「未同步」 must mean "I have no timeline to follow", not "my last report is a
// bit old". Conflating the two is a real bug that shipped: the label reused the
// follower's 3.5s extrapolation cap while reports are 3s apart, so one slow
// round trip relabelled a host who was plainly playing. These load the shipped
// functions rather than a copy, so the two cannot drift.
// ---------------------------------------------------------------------------

function loadLabelSignal() {
  // Indentation-agnostic: these verdicts moved from inside `syncEngine` up to
  // module level precisely because `buildRoomPanel` (inside `panelUi`) was
  // calling into a sibling closure. A test that pins the indent breaks on that
  // move; a test that finds the function only by name survives it.
  const start = SRC.search(/^[ \t]*function playbackLabelSignal\(/m);
  assert.ok(start > 0, "playbackLabelSignal is gone");
  const end = SRC.indexOf("\n  }\n", start);
  assert.ok(end > start, "could not find the end of playbackLabelSignal");
  return new Function(
    `"use strict"; ${SRC.slice(start, end + 5)} return playbackLabelSignal;`
  )();
}

const LABEL_CFG = { presenceWindowMs: 90000, playbackLabelStaleMs: 10000 };

test("a report that is one heartbeat late is still 「在同步」", () => {
  // The regression this locks down: 3000ms reporting + a slow round trip pushed
  // the age past 3.5s and the panel said 未同步 for a host who never stopped.
  const signal = loadLabelSignal();
  assert.equal(signal(0.2, 0.2, LABEL_CFG), "live");
  assert.equal(signal(3.0, 3.0, LABEL_CFG), "live");
  assert.equal(signal(3.6, 3.6, LABEL_CFG), "live", "3.6s is one late report, not a stall");
  assert.equal(signal(6.1, 6.1, LABEL_CFG), "live", "two missed reports is still not a stall");
  assert.equal(signal(9.9, 9.9, LABEL_CFG), "live");
});

test("a report that stopped arriving becomes 「延迟」, not 「未同步」", () => {
  const signal = loadLabelSignal();
  assert.equal(signal(10.5, 10.5, LABEL_CFG), "stale");
  assert.equal(signal(29.8, 29.8, LABEL_CFG), "stale", "the solo 30s cadence must not read as gone");
});

test("gone is decided by presence, so a pinging tab is never 「已离线」", () => {
  const signal = loadLabelSignal();
  assert.equal(signal(0.5, 90.5, LABEL_CFG), "offline", "silent past the presence window is gone");
  // A tab that only sends presence pings reports no position at all: the panel
  // passes null, which is the 未同步 case, and this function is never asked.
  assert.equal(signal(Infinity, 1, LABEL_CFG), "live", "an unknown age must not be called gone");
});

test("the label threshold and the follow threshold are not the same number", () => {
  // applyFollow must keep using the 3.5s cap: past it the position is too old to
  // move anybody's player to. Only the label got the wider window.
  assert.match(
    SRC,
    /playbackLabelStaleMs: \d+/,
    "the label threshold is gone from CONFIG"
  );
  const cfgStart = SRC.indexOf("followExtrapolateMaxSec:");
  const cfgEnd = SRC.indexOf("playbackLabelStaleMs:", cfgStart);
  assert.ok(cfgStart > 0 && cfgEnd > cfgStart, "playbackLabelStaleMs must be declared next to the follow cap");
  const labelMs = Number(SRC.slice(cfgEnd).match(/playbackLabelStaleMs: (\d+)/)[1]);
  assert.ok(labelMs >= 9000, `the label window (${labelMs}ms) must cover at least 3 report periods`);
  assert.ok(
    !SRC.includes("const clamped = Math.min(CONFIG.followExtrapolateMaxSec, sincePlaybackSec);\n            return followSignalState(sincePlaybackSec, clamped, age / 1000, CONFIG);"),
    "the participant row must not decide its label on the follow threshold any more"
  );
});

test("a host with no player reads 「未同步」 while a slow host reads 「延迟」", () => {
  const start = SRC.indexOf("      const hostState = (hostParticipant && hostParticipant.state) || null;");
  const end = SRC.indexOf("const hostStatusBar = ", start);
  assert.ok(start > 0 && end > start, "the host verdict block is gone");
  // hostStatusText sits between the verdicts and the bar, so it is included.
  const block = SRC.slice(start, end);
  // The panel must go through the shared helper instead of re-deriving an age, or
  // the host row and the participant rows can disagree again.
  assert.match(
    block,
    /const hostPlayback = playbackFacts\(hostState, roomState, CONFIG\);/,
    "the host verdict must come from playbackFacts"
  );
  assert.match(
    block,
    /const hostLagging = Boolean\([\s\S]*?hostPlaybackSignal === "stale"[\s\S]{0,40}?\);/,
    "a lagging host has to be distinguishable from an idle one"
  );
  assert.match(block, /"房主进度延迟"/, "the lagging host has no status text of its own");
  // The idle text has to stay reachable only for the no-position case.
  assert.match(
    block,
    /const hostIdle = Boolean\(hostParticipant && !hostLeft && !hostOffline && hostPlayback === null\);/,
    "hostIdle must mean 'never published a position', not 'not live'"
  );
  // …and "no position" itself has to be decided in one place: no player, never
  // published, or a position so old its tab is gone.
  const factsStart = SRC.indexOf("  function playbackFacts(state, roomState, cfg) {");
  const factsEnd = SRC.indexOf("\n  }\n", factsStart);
  assert.ok(factsStart > 0 && factsEnd > factsStart, "playbackFacts is gone");
  const facts = SRC.slice(factsStart, factsEnd);
  assert.match(facts, /if \(st\.adapter === "no-video" \|\| typeof st\.currentTime !== "number"\) return null;/);
  assert.match(facts, /if \(!Number\.isFinite\(syncedAt\)\) return null;/);
  assert.match(
    facts,
    /if \(ageSec \* 1000 > cfg\.playbackIdleFallbackMs\) return null;/,
    "a closed tab's leftover position must expire instead of reading 「延迟」 forever"
  );
});

// ---------------------------------------------------------------------------
// A failure the user has to react to must stay on screen.
//
// Every notice used to be transient (four seconds) and, with the panel open,
// bubbles are suppressed on purpose — so 创建房间失败 flashed inside the panel
// and then vanished, and the only way to read it again was to close the panel
// and let the bubble through. Entering or leaving a room is a deliberate action
// whose failure needs to be read and retried, so those paths persist.
// ---------------------------------------------------------------------------

test("a failed create/join/resume keeps its message in the panel", () => {
  // Entering a room is a deliberate action whose failure has to be read and
  // retried, so those three flows persist. Button-level errors inside a room
  // (移除/移交/成为房主) stay transient: the button that caused them is still
  // right there.
  for (const marker of [
    "  async function resumeIntoRoom(lastRoom) {",
    "    async create() {",
    "    async join(code) {"
  ]) {
    const start = SRC.indexOf(marker);
    assert.ok(start > 0, `unexpected layout: ${marker.trim()} is gone`);
    const block = SRC.slice(start, start + 2600);
    const catchAt = block.indexOf("catch (err)");
    assert.ok(catchAt > 0, `${marker.trim()} lost its failure branch`);
    const tail = block.slice(catchAt, catchAt + 900);
    assert.match(
      tail,
      /setNotice\(noticeForError\(err\.message\), true, "error", true\)/,
      `${marker.trim()} must keep its failure on screen (with the panel open no bubble shows)`
    );
  }
});

test("a persistent notice is still cleared once an entry succeeds", () => {
  // Otherwise a stale error would sit above a room the user is already in.
  assert.match(SRC, /await syncEngine\.activate\(\);\s*\n\s*panelUi\.setNotice\(""\);/, "create() must clear the notice on success");
  assert.match(SRC, /syncEngine\.activateOnLoad\(\);\s*\n\s*panelUi\.setNotice\(""\);/, "join() must clear the notice on success");
});

// ---------------------------------------------------------------------------
// Every name the panel calls must actually be reachable from the panel.
//
// This is the test that was missing, and its absence shipped two releases:
// `buildRoomPanel` lives inside `panelUi`, but the verdicts it labels rows with
// were defined inside `syncEngine`, a sibling closure. That is a ReferenceError
// on every render. Slice-based tests could not see it — they re-execute the
// function from source text, where the name resolves against the test file's own
// scope — and no test executed the panel at all, so 170 green checks certified a
// panel that threw on every poll. The user saw 「接管了还显示未同步」 and a create
// that looked like it failed, plus a bubble reading `playbackLabelSignal is not
// defined` once the panel was closed.
//
// The check below is static and cheap: for each enclosing IIFE, collect the names
// defined one level in, then confirm the other IIFE never calls one unless there
// is also a module-level binding for it.
// ---------------------------------------------------------------------------

function iifeRange(opening) {
  const start = SRC.indexOf(opening);
  assert.ok(start > 0, `${opening} is gone`);
  const line = SRC.slice(0, start).split("\n").length;
  const lines = SRC.split("\n");
  let depth = 0;
  for (let i = line - 1; i < lines.length; i++) {
    for (const ch of lines[i]) {
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) return { start, end: lines.slice(0, i + 1).join("\n").length };
      }
    }
  }
  throw new Error(`unbalanced braces after ${opening}`);
}

function nestedDecls(range) {
  const body = SRC.slice(range.start, range.end);
  const names = new Map();
  for (const m of body.matchAll(/^ {4}(?:async\s+)?(?:function\s+([A-Za-z_$][\w$]*)|(?:const|let|var)\s+([A-Za-z_$][\w$]*))/gm)) {
    const name = m[1] || m[2];
    if (!names.has(name)) names.set(name, true);
  }
  return names;
}

function calls(body, name) {
  return new RegExp(`(^|[^\\w$.])${name.replace(/\$/g, "\\$")}\\s*\\(`).test(body);
}

test("the panel does not call into a sibling closure", () => {
  const sync = iifeRange("  const syncEngine = (() => {");
  const panel = iifeRange("  const panelUi = (() => {");
  const syncNames = nestedDecls(sync);
  const panelNames = nestedDecls(panel);
  const syncBody = SRC.slice(sync.start, sync.end);
  const panelBody = SRC.slice(panel.start, panel.end);

  const moduleLevel = (name) =>
    new RegExp(`^ {2}(?:async\\s+)?(?:function\\s+)${name.replace(/\$/g, "\\$")}\\b`, "m").test(SRC);

  const offenders = [];
  for (const [name] of syncNames) {
    if (panelNames.has(name) || moduleLevel(name)) continue;
    if (calls(panelBody, name)) offenders.push(`${name} (defined in syncEngine)`);
  }
  for (const [name] of panelNames) {
    if (syncNames.has(name) || moduleLevel(name)) continue;
    if (calls(syncBody, name)) offenders.push(`${name} (defined in panelUi)`);
  }

  assert.deepEqual(
    offenders,
    [],
    `these would throw ReferenceError at render time: ${offenders.join(", ")}`
  );
});

test("the shared verdicts sit above both closures", () => {
  // Guarantee by position rather than by import: these are called from the
  // follow path and from the panel, so they must be defined before both.
  const panelAt = SRC.indexOf("  const panelUi = (() => {");
  const syncAt = SRC.indexOf("  const syncEngine = (() => {");
  assert.ok(syncAt > 0 && panelAt > syncAt, "unexpected module order");
  for (const name of ["followSignalState", "playbackLabelSignal", "playbackFacts", "resumeVerdict"]) {
    const at = SRC.search(new RegExp(`^ {2}function ${name}\\(`, "m"));
    assert.ok(at > 0, `${name} must be at module level (two-space indent)`);
    assert.ok(at < panelAt, `${name} must be defined before panelUi`);
  }
});

// ---------------------------------------------------------------------------
// Leaving a player behind has to be announced, not inferred.
//
// A tab that closes cannot report a departure — a reload looks identical — so
// the row keeps its last real position and nothing will ever refresh it. That is
// why the panel called a closed tab 「延迟」 forever. The fix is to say "still
// here, not driving anything" on the way out: on every stand-down, and as a last
// gasp while the page is being destroyed.
// ---------------------------------------------------------------------------

test("standing down announces that this tab no longer drives a player", () => {
  const deactivateAt = SRC.search(/^ {4}function deactivate\(\) \{/m);
  assert.ok(deactivateAt > 0, "deactivate is gone");
  const body = SRC.slice(deactivateAt, deactivateAt + 600);
  assert.match(
    body,
    /announceIdle\("deactivate"\)/,
    "every stand-down path goes through deactivate, so it must say so there"
  );
  // `leaveRoom` must NOT: the row is about to be deleted, and a queued write
  // could recreate the appearance of a presence that is gone.
  const leaveAt = SRC.search(/^ {4}function leaveRoom\(\) \{/m);
  assert.ok(leaveAt > 0);
  assert.ok(
    !/announceIdle/.test(SRC.slice(leaveAt, leaveAt + 600)),
    "leaving the room deletes the row; it must not publish an idle state for it"
  );
});

test("a closing tab makes one last attempt, and a sibling can finish the job", () => {
  // The closing tab's own request may be lost while the page is torn down, so it
  // also broadcasts to its siblings on the same origin.
  // Locate the *reporting* pagehide handler rather than matching its opening lines
  // verbatim: the handler legitimately gained a diagnostic line and a log flush
  // before the reporting part, and that must not look like it was deleted.
  let pageHideAt = -1;
  let body = "";
  for (let at = SRC.indexOf('window.addEventListener("pagehide"'); at >= 0; at = SRC.indexOf('window.addEventListener("pagehide"', at + 1)) {
    const slice = SRC.slice(at, at + 1400);
    if (/announceIdle\("pagehide"\)/.test(slice)) {
      pageHideAt = at;
      body = slice;
      break;
    }
  }
  assert.ok(pageHideAt > 0, "the reporting pagehide handler is gone");
  assert.match(body, /syncOwner\.announceLeaving\(/, "the closing tab must tell its siblings");
  assert.match(body, /announceIdle\("pagehide"\)/, "the closing tab must also try to report directly");
  assert.match(
    SRC,
    /syncOwner\.onOwnerLeaving\(/,
    "a surviving tab has to be able to deliver the message for a dead sibling"
  );
  // Speaking for a dead tab needs that tab's generation number, or the server's
  // epoch guard would reject the write — or accept ours and clobber a live one.
  assert.match(
    SRC,
    /announceIdle\("owner-leaving", \{ onBehalfOf: true, epoch: msg\.epoch \}\)/,
    "a proxied report must carry the dead tab's epoch"
  );
});

test("the last-gasp report does not wait for a transport probe", () => {
  // It runs while the page is being destroyed: waiting 1.5s for the transport
  // race, or letting fetch build a CORS preflight, guarantees it never leaves.
  assert.match(
    SRC,
    /const gmFirst = transport === "gm" \|\| Boolean\(opts && opts\.preferGm\);/,
    "preferGm must select the manager's transport directly"
  );
  assert.match(
    SRC,
    /if \(!\(opts && opts\.preferGm\)\) await transportReady\(CONFIG\.transportWaitMs\);/,
    "a preferred-GM request must skip the transport race"
  );
  assert.match(
    SRC,
    /reportState\(room\.roomId, payload, \{ silent: true, preferGm: true, timeoutMs: 4000 \}\)/,
    "the last-gasp report must be silent, GM-first and short"
  );
});

// ---------------------------------------------------------------------------
// A live tab asks; a dead tab cannot answer.
//
// The closing-tab announcement only fires when the page gets far enough to send
// it, and a real close often does not (the user watched a closed sync tab stay
// 「延迟」 and only turn 「未同步」 after a minute — the fallback timer, not the
// announcement). Asking is the dependable half: the survivors are alive by
// definition, and they can ask again on every beat.
// ---------------------------------------------------------------------------

function probeBody() {
  const start = SRC.search(/^ {4}async function checkOwnerStillThere\(\) \{/m);
  assert.ok(start > 0, "checkOwnerStillThere is gone");
  // Slice to the next sibling declaration rather than a fixed character count:
  // this function is mostly comments, and a byte budget silently truncated it
  // once already, which made checks pass on the wrong half of the body.
  const rest = SRC.slice(start + 1);
  const end = rest.search(/^ {4}(?:async )?function /m);
  return end > 0 ? rest.slice(0, end) : rest;
}

test("the question can cross origins through the manager's shared storage", () => {
  // A room routinely has one tab on www.bilibili.com and another on
  // space.bilibili.com. BroadcastChannel never leaves its origin, so without a
  // second channel the whole probe is dead exactly when it is needed most.
  assert.match(
    SRC,
    /storage\.set\(PROBE_ASK_KEY, keep\)/,
    "probeOwner must post the question to the shared mailbox"
  );
  assert.match(
    SRC,
    /keep\.push\(\{ roomId, probeId, at: Date\.now\(\) \}\)/,
    "the mailbox must carry the question itself, not just a timestamp"
  );
  assert.match(
    SRC,
    /answer = storage\.get\(PROBE_ANSWER_KEY \+ probeId, null\);/,
    "probeOwner must watch its own answer key"
  );
  assert.match(
    SRC,
    /function answerProbe\(mailbox\) \{/,
    "the owner needs a way to answer a question that arrived through storage"
  );
  assert.match(
    SRC,
    /GM_addValueChangeListener\(PROBE_ASK_KEY,/,
    "the owner must hear the question without polling a live channel"
  );
  assert.match(
    SRC,
    /if \(value\) answerProbe\(storage\.get\(PROBE_ASK_KEY, null\)\);/,
    "a question read off the mailbox has to be answered"
  );
});

test("a tab that is not syncing asks whether the recorded owner is still around", () => {
  const body = probeBody();

  // Only the passive tab asks. The syncing tab is the one being asked, and
  // BroadcastChannel never delivers a message to its own sender.
  assert.match(body, /if \(!room \|\| running\) return;/, "only a non-syncing tab may ask");

  // Two asks before a verdict: one unanswered message can just be a busy main
  // thread, and declaring the owner dead there would lie about a live tab.
  const probes = body.match(/syncOwner\.probeOwner\(/g) || [];
  assert.equal(probes.length, 2, `the probe must be repeated before concluding (found ${probes.length})`);

  // A cross-origin owner can only be reached through the manager's shared storage.
  // With no shared storage there is no channel that spans origins, so asking would
  // come back silent and kill a live owner: that case must fall through to the
  // timer instead.
  assert.match(
    body,
    /if \(rec\.origin && rec\.origin !== location\.origin && !storage\.shared\) return;/,
    "without shared storage a cross-origin owner cannot hear the probe and must not be declared dead"
  );
  assert.match(
    body,
    /!storage\.shared\) return;/,
    "the shared-storage escape hatch must be the reason a cross-origin ask is allowed"
  );

  // The probe must not wait for `ownerStaleMs` (three minutes); that would
  // recreate the delay it exists to remove.
  assert.match(
    body,
    /if \(Date\.now\(\) - \(Number\(rec\.at\) \|\| 0\) < CONFIG\.ownerProbeStaleMs\) return;/,
    "the probe must trigger on a short stale window, not the three-minute one"
  );
});

test("speaking for a dead tab uses its generation number and leaves the record alone", () => {
  const body = probeBody();
  assert.match(
    body,
    /announceIdle\("owner-probe", \{ onBehalfOf: true, epoch: rec\.epoch \}\)/,
    "a proxied idle report must carry the dead tab's epoch"
  );
  // Asking must NOT be limited to a playing owner. The first version skipped a
  // paused one on the grounds that a frozen position costs nobody anything — but
  // closing a paused tab is exactly how it hurts: the row keeps `paused:true`,
  // playbackFacts reports `frozen`, and the panel shows a dead clock as 在同步
  // until the one-minute fallback. An alive owner answers either way.
  assert.ok(
    !/if \(st\.paused !== false\) return;/.test(SRC),
    "a paused owner must be asked too: closing a paused tab is the slow path"
  );
  assert.ok(
    !/syncOwner\.clearOwner\(/.test(SRC),
    "the owner record must survive: a reload re-reads it to conclude 'this is still me'"
  );
});

test("the probe runs on the passive beat, not on a timer of its own", () => {
  const pollAt = SRC.search(/^ {4}function startPassivePoll\(\) \{/m);
  assert.ok(pollAt > 0);
  const body = SRC.slice(pollAt, pollAt + 900);
  assert.match(body, /checkOwnerStillThere\(\)\.catch\(\(\) => \{\}\);/, "the passive beat must ask");
  assert.ok(
    !/setInterval\([^)]*checkOwnerStillThere/.test(SRC),
    "the probe must ride the existing beat instead of adding a second timer"
  );
});

test("the owner record remembers which origin can answer a probe", () => {
  // Without this a passive tab on another site could not tell "nobody answered"
  // from "I asked a tab that can never hear me", and would declare a live owner
  // dead. The origin is written at claim time, which is when ownership starts.
  assert.match(
    SRC,
    /origin: location\.origin/,
    "claim() must record where the owning tab lives"
  );
  const claimAt = SRC.search(/^ {6}claim\(roomId\) \{/m);
  assert.ok(claimAt > 0, "claim is gone");
  assert.match(SRC.slice(claimAt, claimAt + 700), /origin: location\.origin/);
});
