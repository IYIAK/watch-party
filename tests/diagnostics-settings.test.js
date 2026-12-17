import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// ---------------------------------------------------------------------------
// The diagnostic log is a support tool, so its two handles belong in the
// settings page, not in the userscript menu.
//
// A menu entry is visible to every user on every page, while 「导出诊断日志」 is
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
  assert.match(settings, /id="wp-export-diag"[^>]*>导出</);
  assert.match(settings, /id="wp-clear-diag"/);
  assert.doesNotMatch(settings, /wp-copy-diag/, "the old copy button is gone");
  assert.doesNotMatch(settings, />复制</, "the diagnostic button no longer says 复制");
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

test("exporting writes a text file through the shipped helper, never the clipboard", () => {
  assert.match(settings, /diagLog\.text\(\)/);
  assert.match(settings, /diagnosticFileName\(\)/);
  assert.match(settings, /downloadTextFile\(text, filename\)/);
  assert.match(settings, /已导出 \$\{count\} 条诊断日志/);
  assert.match(settings, /diagnostic\("诊断日志导出失败"/);
  // The export path must not reach for the clipboard or prompt fallback.
  const exportAt = settings.indexOf("wp-export-diag");
  const exportBlock = settings.slice(settings.indexOf('querySelector("#wp-export-diag")'));
  const clearAt = exportBlock.indexOf("wp-clear-diag");
  const handler = clearAt === -1 ? exportBlock : exportBlock.slice(0, clearAt);
  assert.ok(exportAt !== -1);
  assert.doesNotMatch(handler, /copyText/);
  assert.doesNotMatch(handler, /GM_setClipboard/);
  assert.doesNotMatch(handler, /navigator\.clipboard/);
  assert.doesNotMatch(handler, /window\.prompt/);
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
  assert.doesNotMatch(menu, /导出诊断日志/);
  assert.doesNotMatch(menu, /清空诊断日志/);
  assert.doesNotMatch(menu, /diagLog/);
});

test("the userscript menu keeps the two entries a user actually needs", () => {
  assert.match(menu, /"继续一起看" : "开始一起看"/);
  assert.match(menu, /"屏蔽当前域名"/);
});

// ---- executed behaviour of the export helpers (not just source patterns) ----

const helpers = `${sliceFn("diagnosticFileName")}\n${sliceFn("downloadTextFile")}`;

test("the export filename is local-time, sortable and ends in .txt", () => {
  const fn = new Function("when", `${helpers}\nreturn diagnosticFileName(when);`);
  const when = new Date(2026, 11, 15, 9, 5, 7);
  assert.equal(fn(when), "watch-party-diag-20261215-090507.txt");
  assert.match(fn(new Date()), /^watch-party-diag-\d{8}-\d{6}\.txt$/);
  assert.match(fn(new Date("not a date")), /^watch-party-diag-\d{8}-\d{6}\.txt$/);
});

test("diagnostic entry timestamps are rendered in local time, with milliseconds", () => {
  const fn = new Function(
    "value",
    `${sliceFn("formatLocalTimestamp")}\nreturn formatLocalTimestamp(value);`
  );
  const when = new Date(2026, 11, 17, 0, 37, 8, 973);
  // Stored entries are UTC ISO strings; they must still display as the local
  // clock the user saw when the line was recorded (and match the local filename).
  assert.equal(fn(when.toISOString()), "2026-12-17 00:37:08.973");
  assert.equal(fn(when), "2026-12-17 00:37:08.973");
  assert.equal(fn("not-a-date"), "not-a-date");
});

test("exported lines use the local timestamp renderer instead of stripping the Z", () => {
  assert.match(SRC, /const stamp = formatLocalTimestamp\(entry\.t\);/);
  assert.doesNotMatch(SRC, /String\(entry\.t \|\| ""\)\.replace\("T", " "\)\.replace\("Z", ""\)/);
});

test("downloadTextFile clicks a temporary anchor pointing at the full text", () => {
  const created = [];
  const revoked = [];
  const appended = [];
  const removed = [];
  let clicked = 0;
  const doc = {
    body: { appendChild: (el) => appended.push(el) },
    createElement: (tag) => ({
      tag,
      style: {},
      href: "",
      download: "",
      click() {
        clicked += 1;
        assert.equal(this.tag, "a");
        assert.equal(this.download, "watch-party-diag-20261215-090507.txt");
        assert.match(this.href, /^blob:/);
      },
      remove() {
        removed.push(this);
      },
    }),
  };
  let blobParts = null;
  let blobType = "";
  const timers = [];
  class FakeBlob {
    constructor(parts, opts) {
      blobParts = parts;
      blobType = opts && opts.type;
    }
  }
  const fakeURL = {
    createObjectURL: (blob) => {
      assert.ok(blob instanceof FakeBlob);
      return "blob:test-1";
    },
    revokeObjectURL: (url) => revoked.push(url),
  };
  const fn = new Function(
    "document",
    "URL",
    "Blob",
    "setTimeout",
    "text",
    "filename",
    `${helpers}\nreturn downloadTextFile(text, filename);`
  );
  const result = fn(doc, fakeURL, FakeBlob, (cb) => { timers.push(cb); return 1; }, "日志第一行\n第二行", "watch-party-diag-20261215-090507.txt");
  assert.deepEqual(result, { ok: true, method: "blob" });
  assert.equal(clicked, 1, "the anchor must actually be clicked");
  assert.deepEqual(blobParts, ["日志第一行\n第二行"], "the whole log is written untouched");
  assert.match(blobType, /text\/plain/);
  assert.equal(appended.length, 1);
  assert.equal(appended[0].href, "blob:test-1");
  assert.equal(removed.length, 1);
  assert.equal(revoked.length, 0, "the blob URL survives until the download has started");
  timers.forEach((t) => t());
  assert.deepEqual(revoked, ["blob:test-1"], "and is revoked afterwards");
});

test("empty text is refused and a broken blob path reports failure", () => {
  const make = () => new Function(
    "document",
    "URL",
    "Blob",
    "text",
    "filename",
    `${helpers}\nreturn downloadTextFile(text, filename);`
  );
  assert.deepEqual(make()({}, {}, class {}, "", "f.txt"), { ok: false, method: "empty" });
  const result = make()({}, {}, class { constructor() { throw new Error("blocked"); } }, "x", "f.txt");
  assert.deepEqual(result, { ok: false, method: "blob" });
});
