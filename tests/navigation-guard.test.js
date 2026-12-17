import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// 「房主换了视频，成员这边偶尔会多开出一个标签页」 is the kind of report that
// cannot be chased by reproducing it: it is rare, it needs two people, and the
// console is gone by the time anyone looks. So this file guards the two things
// that make it *observable* and the one thing that makes it stop happening:
//
//   * every tab writes a durable log line before it navigates, so the next
//     occurrence can be read after the fact instead of guessed at;
//   * a shared claim means only one tab acts on the same video change — the
//     per-tab memory that used to exist could never see a sibling tab;
//   * the bubble's 「跳转到一起看的视频」 button only fires for a real pointer
//     press, since a keyboard activation of a focused button is the realistic
//     way to "open a tab without clicking anything".

const SRC = readFileSync(new URL("../userscript/watch-party.user.js", import.meta.url), "utf8");

function sliceBlock(startMarker) {
  const start = SRC.indexOf(startMarker);
  assert.ok(start >= 0, `found ${startMarker}`);
  const rest = SRC.slice(start);
  const end = rest.indexOf("\n  })();");
  assert.ok(end > 0, `found the end of ${startMarker}`);
  return rest.slice(0, end);
}

function makeStorage(initial) {
  const box = new Map(initial || []);
  return {
    box,
    get: (key, fallback) => (box.has(key) ? box.get(key) : fallback === undefined ? null : fallback),
    set: (key, value) => { box.set(key, value); },
    del: (key) => { box.delete(key); },
    shared: true
  };
}

function buildClaim(storage, options = {}) {
  const CONFIG = {
    navClaimKey: "watch-party-nav-claim-v1",
    navClaimTtlMs: options.ttlMs === undefined ? 10000 : options.ttlMs
  };
  const syncOwner = { instanceId: options.instanceId || "inst-a" };
  // The sliced block is the IIFE's body; run it with the three things it closes
  // over, then hand back what the real module exports.
  const body = sliceBlock("  const navigationClaim = (() => {").replace(/^  const navigationClaim = \(\(\) => \{/, "");
  const runner = new Function(
    "CONFIG",
    "storage",
    "syncOwner",
    "URL",
    `${body}\n  return { claim, sameNavPage };\n`
  );
  return runner(CONFIG, storage, syncOwner, URL);
}

test("the second tab on the same video change does not navigate", () => {
  const storage = makeStorage();
  const first = buildClaim(storage, { instanceId: "inst-a" });
  const second = buildClaim(storage, { instanceId: "inst-b" });
  const target = { roomId: "R1", url: "https://www.bilibili.com/video/BV1xx", videoKey: "bili:BV1xx" };

  assert.equal(first.claim(target).ok, true, "the first tab to decide gets to go");
  const loser = second.claim(target);
  assert.equal(loser.ok, false, "its sibling must not navigate to the same place");
  assert.equal(loser.reason, "claimed-by-other");
  assert.equal(loser.by, "inst-a", "the log names who won, which is the whole point");
});

test("the claim is a short lease, not a permanent lock", () => {
  const storage = makeStorage();
  const realNow = Date.now;
  let clock = 1_000_000;
  Date.now = () => clock;
  try {
    const first = buildClaim(storage, { instanceId: "inst-a", ttlMs: 10000 });
    const second = buildClaim(storage, { instanceId: "inst-b", ttlMs: 10000 });
    const target = { roomId: "R1", url: "https://www.bilibili.com/video/BV1xx", videoKey: "bili:BV1xx" };
    assert.equal(first.claim(target).ok, true);
    assert.equal(second.claim(target).ok, false);
    clock += 10001;
    assert.equal(second.claim(target).ok, true, "an expired claim must not block a later, legitimate jump");
  } finally {
    Date.now = realNow;
  }
});

test("a claim for a different video does not block this one", () => {
  const storage = makeStorage();
  const a = buildClaim(storage, { instanceId: "inst-a" });
  const b = buildClaim(storage, { instanceId: "inst-b" });
  assert.equal(a.claim({ roomId: "R1", url: "https://www.bilibili.com/video/BV_one", videoKey: "bili:BV_one" }).ok, true);
  assert.equal(
    b.claim({ roomId: "R1", url: "https://www.bilibili.com/video/BV_two", videoKey: "bili:BV_two" }).ok,
    true,
    "a different target is a different jump"
  );
});

test("a claim in another room means nothing here", () => {
  const storage = makeStorage();
  const a = buildClaim(storage, { instanceId: "inst-a" });
  const b = buildClaim(storage, { instanceId: "inst-b" });
  const target = { url: "https://www.bilibili.com/video/BV1xx", videoKey: "bili:BV1xx" };
  assert.equal(a.claim({ ...target, roomId: "R1" }).ok, true);
  assert.equal(b.claim({ ...target, roomId: "R2" }).ok, true, "two rooms may watch the same video");
});

test("the automatic path is the one that yields, and it never opens a window", () => {
  // Behavioural claim: the auto branch must consult the claim before navigating
  // and give up when it loses, and it must reach the address bar — `window.open`
  // in there would be a second tab every single time.
  const start = SRC.indexOf("    jumpToHostVideo(targetState = null) {");
  assert.ok(start > 0, "found jumpToHostVideo");
  const rest = SRC.slice(start);
  const end = rest.indexOf("\n    },");
  const body = rest.slice(0, end);
  const [autoPart, manualPart] = body.split("      } else {");

  assert.match(autoPart, /navigationClaim\.claim\(/, "the automatic branch asks before jumping");
  assert.match(autoPart, /if \(!claim\.ok\)/, "and it can refuse");
  assert.match(autoPart, /放弃自动跳转/, "refusing is logged, not silent");
  assert.match(autoPart, /window\.location\.assign\(/, "the automatic jump navigates this tab");
  assert.doesNotMatch(autoPart, /window\.open\(/, "the automatic jump must never spawn a tab");

  assert.match(manualPart, /window\.open\(/, "the button still opens a tab — that is what it is for");
  assert.match(manualPart, /手动跳转与另一个标签页的自动跳转重叠/, "a manual/auto collision is recorded");
});

test("the jump button ignores keyboard and synthetic activation", () => {
  const start = SRC.indexOf('btn.addEventListener("click", (ev) => {');
  assert.ok(start > 0, "found the toast button handler");
  const body = SRC.slice(start, start + 1200);
  assert.match(body, /id === "jump"/, "only the navigation action is guarded");
  assert.match(body, /ev\.isTrusted && ev\.detail > 0/, "a real pointer press is required");
  assert.match(body, /忽略非指针点击的跳转按钮/, "the ignored click is recorded, so a mystery tab is traceable");
  assert.match(body, /hideToast\(\);\s*\n\s*spec\.run\(\);/, "every other action still runs as before");
});

function buildLog(storage, options = {}) {
  const CONFIG = {
    diagnosticKey: "watch-party-diag-v1",
    diagnosticLimit: options.limit === undefined ? 5 : options.limit
  };
  const timers = [];
  const fakeWindow = { addEventListener: () => {} };
  const fakeDocument = { querySelectorAll: () => ({ length: 1 }), visibilityState: "visible", addEventListener: () => {} };
  const body = sliceBlock("  const diagLog = (() => {").replace(/^  const diagLog = \(\(\) => \{/, "");
  const stampStart = SRC.indexOf("  function formatLocalTimestamp(value) {");
  assert.ok(stampStart > 0, "found formatLocalTimestamp");
  const stampEnd = SRC.indexOf("\n  // Save text as a file", stampStart);
  assert.ok(stampEnd > stampStart, "found the end of formatLocalTimestamp");
  const stampHelper = SRC.slice(stampStart, stampEnd);
  const runner = new Function(
    "CONFIG",
    "storage",
    "document",
    "location",
    "window",
    "setTimeout",
    "formatLocalTimestamp",
    `${body}\n  return { record, text, clear, flush, count, setIdentity };\n`
  );
  const api = runner(
    CONFIG,
    storage,
    fakeDocument,
    { href: "https://www.bilibili.com/video/BV1xx" },
    fakeWindow,
    (fn) => { timers.push(fn); return timers.length; },
    new Function("value", `${stampHelper}\nreturn formatLocalTimestamp(value);`)
  );
  api.timers = timers;
  return api;
}

test("the log survives a reload and keeps the newest lines", () => {
  const storage = makeStorage();
  const log = buildLog(storage, { limit: 3 });
  log.setIdentity(() => ({ tab: "tab-1", inst: "inst-1" }));
  for (let i = 0; i < 5; i += 1) log.record([`line-${i}`, { i }]);
  assert.equal(log.count(), 3, "the buffer is bounded");
  log.flush();

  const reopened = buildLog(storage, { limit: 3 });
  reopened.setIdentity(() => ({ tab: "tab-1", inst: "inst-1" }));
  const text = reopened.text();
  assert.match(text, /line-4/, "the newest line survived the reload");
  assert.doesNotMatch(text, /line-0 /, "the oldest lines were dropped, not the newest");
  assert.match(text, /tab-1\/inst-1/, "each line says which tab and instance wrote it");
  assert.match(text, /copies=1/, "and how many panels were mounted at the time");
});

test("the log names the tab and instance, which is how a duplicated tab shows up", () => {
  const storage = makeStorage();
  const log = buildLog(storage, { limit: 10 });
  log.setIdentity(() => ({ tab: "tab-9", inst: "inst-9" }));
  log.record(["导航请求", { mode: "auto" }]);
  log.flush();
  const text = buildLog(storage, { limit: 10 }).text();
  assert.match(text, /\[.*\] tab-9\/inst-9 vis=visible copies=1 导航请求/);
  assert.match(text, /"mode":"auto"/, "the payload is kept, not just the label");
});
