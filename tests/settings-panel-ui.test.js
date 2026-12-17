import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Settings is a long-lived panel: polling must not rebuild its DOM every few
// seconds, or an expanded help section snaps shut and a scrolled allow-list
// jumps back to the top. Inline rules also bound the list height and the
// settings select uses a drawn chevron instead of the tiny text glyph, which
// rendered at inconsistent sizes across platforms.

const SRC = readFileSync(new URL("../userscript/watch-party.user.js", import.meta.url), "utf8");

function sliceFn(name) {
  const start = SRC.search(new RegExp(`^( *)function ${name}\\(`, "m"));
  assert.notEqual(start, -1, `found ${name}`);
  const bodyStart = SRC.indexOf("{", start);
  let depth = 0;
  for (let i = bodyStart; i < SRC.length; i += 1) {
    if (SRC[i] === "{") depth += 1;
    else if (SRC[i] === "}") {
      depth -= 1;
      if (depth === 0) return SRC.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced braces while slicing ${name}()`);
}

function slicePanelMethod(name) {
  const match = SRC.match(new RegExp(`^( +)${name}\\([^\\n]*\\) \\{`, "m"));
  assert.ok(match, `found panelUi.${name}`);
  const close = match[1] + "}";
  const lines = SRC.slice(match.index).split("\n");
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i] === close) return lines.slice(0, i + 1).join("\n");
  }
  throw new Error(`could not find the end of ${name}`);
}

const settings = sliceFn("renderSettings");

test("the allowed-sites list is height-bounded and scrolls with a thin scrollbar", () => {
  assert.match(
    SRC,
    /#wp-panel \.wp-blocked-list \{[^}]*max-height: 156px;[^}]*overflow-y: auto;[^}]*overscroll-behavior: contain;[^}]*scrollbar-width: thin;/s
  );
  assert.match(SRC, /#wp-panel \.wp-blocked-list::-webkit-scrollbar \{ width: 5px; \}/);
  assert.match(SRC, /#wp-panel \.wp-blocked-list::-webkit-scrollbar-track \{ background: transparent; \}/);
  assert.match(SRC, /#wp-panel \.wp-blocked-row:last-child \{ border-bottom: 0; \}/);
});

test("the allowed-sites rows live inside the scrolling list container", () => {
  assert.match(settings, /<div class="wp-blocked-list">\$\{allowedSites/);
  assert.match(settings, /\.join\(""\)\}<\/div>`/);
  // The empty state is still its own hint, not an empty scrolling box.
  assert.match(settings, /暂无已允许域名/);
});

test("the settings select draws its chevron as an inline SVG", () => {
  assert.match(
    SRC,
    /\.wp-chev \{[^}]*display: inline-flex;[^}]*align-items: center;[^}]*justify-content: center;[^}]*width: 14px;[^}]*height: 14px;[^}]*flex: 0 0 auto;/s
  );
  assert.match(SRC, /\.wp-chev svg \{ display: block; width: 14px; height: 14px; \}/);
  assert.match(
    settings,
    /<span class="wp-chev" aria-hidden="true"><svg viewBox="0 0 24 24"[^>]*><path d="M6 9l6 6 6-6"\/><\/svg><\/span>/
  );
  assert.doesNotMatch(settings, /wp-chev">▾/, "the font-dependent glyph is gone");
});

test("renderSettings reads open/scroll state before rebuilding and restores it after", () => {
  const innerAt = settings.indexOf("body.innerHTML = `");
  const restoreAt = settings.indexOf("nextBlockedList.scrollTop = prevBlockedScrollTop;");
  assert.ok(innerAt > 0 && restoreAt > innerAt, "restoration must happen after the markup is replaced");
  assert.match(
    settings,
    /const prevHelpOpen = Boolean\(body\.querySelector\("\.wp-menu-help\[open\]"\)\);/
  );
  assert.match(
    settings,
    /const prevBlockedList = body\.querySelector\("\.wp-blocked-list"\);\s*const prevBlockedScrollTop = prevBlockedList \? prevBlockedList\.scrollTop : 0;/
  );
  assert.match(settings, /<details class="wp-menu-help"\$\{prevHelpOpen \? " open" : ""\}>/);
  assert.ok(settings.indexOf("prevHelpOpen") < innerAt);
  assert.ok(settings.indexOf("prevBlockedScrollTop") < innerAt);
  assert.match(
    settings,
    /const nextBlockedList = body\.querySelector\("\.wp-blocked-list"\);\s*if \(nextBlockedList && prevBlockedScrollTop\) \{\s*nextBlockedList\.scrollTop = prevBlockedScrollTop;\s*\}/
  );
});

test("periodic room updates do not rebuild the open settings panel", () => {
  const body = slicePanelMethod("onRoomUpdate");
  assert.match(
    body,
    /if \(panel\.classList\.contains\("open"\) && !settingsOpen\) \{[\s\S]*?\brender\(\);/,
    "a poll must not replace the settings DOM out from under the user"
  );
  assert.match(body, /updatePill\(roomState\);/);
  assert.match(body, /renderToast\(\);/);
  // The settings branch still re-renders when the user explicitly asks for it.
  assert.match(SRC, /if \(settingsOpen\) \{\s*renderSettings\(\);/);
});

test("setting an unchanged connection state does not force a rebuild", () => {
  // onRoomUpdate calls setConnectionState("online") before its settings guard;
  // without a change check that call re-rendered the settings panel every poll.
  const calls = [];
  const setState = new Function(
    "render",
    `
      let connectionState = "online";
      const root = {};
      const panel = { classList: { contains: () => true } };
      ${sliceFn("setConnectionState")}
      return (next) => { setConnectionState(next); return connectionState; };
    `
  )(() => calls.push("render"));

  assert.equal(setState("online"), "online");
  assert.equal(calls.length, 0, "the same state must be a no-op");
  assert.equal(setState("offline"), "offline");
  assert.equal(calls.length, 1, "a real transition repaints");
  assert.equal(setState("offline"), "offline");
  assert.equal(calls.length, 1, "repeating the same offline state must not repaint either");
  assert.equal(setState("online"), "online");
  assert.equal(calls.length, 2);
});

test("the forced-sync info card's cancel button casts a blue shadow, not the orange mismatch shadow", () => {
  assert.match(
    SRC,
    /#wp-mismatch-bar\.info button \{ box-shadow: 0 6px 16px rgba\(43,108,255,\.18\),\s*inset 0 1px 0 rgba\(255,255,255,\.34\); \}/
  );
  assert.match(
    SRC,
    /#wp-mismatch-bar\.info button:hover \{ box-shadow: 0 8px 18px rgba\(43,108,255,\.24\),\s*inset 0 1px 0 rgba\(255,255,255,\.38\); \}/
  );
});
