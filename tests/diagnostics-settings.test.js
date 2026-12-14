import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// ---------------------------------------------------------------------------
// The diagnostic log is a support tool, so its two handles belong in the
// settings page, not in the userscript menu.
//
// A menu entry is visible to every user on every page, while 「复制诊断日志」 is
// only ever needed once in a while, and only when something has already gone
// wrong. The panel's settings page is where you look when you are already
// trying to figure something out, so the cost of it being there is zero.
//
// These are structural checks on purpose: the behaviour lives in the shipped
// panel, so the assertions read the shipped source rather than a copy of it.
// ---------------------------------------------------------------------------

const SRC = readFileSync(new URL("../userscript/watch-party.user.js", import.meta.url), "utf8");

// Slice one function body out of the shipped source. `name` is matched with the
// indentation it actually has, so a nested helper cannot be confused with a
// module-level one of the same name.
function sliceFn(name) {
  const start = SRC.search(new RegExp(`^( *)function ${name}\\(`, "m"));
  assert.notEqual(start, -1, `the source lost its ${name}() function`);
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

const settings = sliceFn("renderSettings");
const menu = sliceFn("registerMenuCommands");

test("the settings page carries both diagnostic handles", () => {
  assert.match(settings, /id="wp-copy-diag"/);
  assert.match(settings, /id="wp-clear-diag"/);
});

test("the settings page shows how many entries are recorded", () => {
  assert.match(settings, /diagLog\.count\(\)/);
  assert.match(settings, /已记录 \$\{diagCount\} 条/);
  assert.match(settings, /还没有记录/);
});

test("an empty log leaves both buttons unusable", () => {
  // `diagCount` gates both `disabled` attributes, so a fresh install cannot
  // invite a click that can only produce 「还没有诊断日志」.
  assert.match(settings, /\$\{diagCount \? "" : "disabled"\}/);
  const gated = settings.match(/\$\{diagCount \? "" : "disabled"\}/g) || [];
  assert.equal(gated.length, 2, "both the copy and the clear button must be gated");
});

test("the settings page reserves a line for the result of an action", () => {
  // Without this there is nowhere to show 「已复制 N 条」: the bubble deliberately
  // stays away while the panel is open and an action-less message is pending.
  assert.match(settings, /inlineNoticeMarkup\(\)/);
});

test("copying goes through the shipped clipboard helper and keeps its fallback", () => {
  assert.match(settings, /diagLog\.text\(\)/);
  assert.match(settings, /copyText\(text\)/);
  assert.match(settings, /diagnostic\("诊断日志复制失败"/);
  assert.match(settings, /window\.prompt\(/);
});

test("clearing asks once and then really clears", () => {
  const confirmAt = settings.indexOf("window.confirm(");
  const clearAt = settings.indexOf("diagLog.clear()");
  assert.notEqual(confirmAt, -1, "clearing a trace that took days to catch needs a confirmation");
  assert.notEqual(clearAt, -1);
  assert.ok(confirmAt < clearAt, "the confirmation must come before the destructive call");
  assert.match(settings, /if \(!ok\) return;/);
});

test("the userscript menu no longer offers either diagnostic handle", () => {
  assert.doesNotMatch(menu, /复制诊断日志/);
  assert.doesNotMatch(menu, /清空诊断日志/);
  assert.doesNotMatch(menu, /diagLog/);
});

test("the userscript menu keeps the two entries a user actually needs", () => {
  assert.match(menu, /"继续一起看" : "开始一起看"/);
  assert.match(menu, /"屏蔽当前域名"/);
});
