import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// When host is transferred, the server changes this participant's role before
// the old host tab has polled. Requests that were already on their way still
// call themselves host, and the server now judges them as a participant.
//
// The payload therefore carries the participant credential alongside the host
// one whenever both exist, and the poll compares the server's role with the
// current stored record rather than the snapshot captured before the await.

const SRC = readFileSync(new URL("../userscript/watch-party.user.js", import.meta.url), "utf8");

function sliceFunction(name) {
  const start = SRC.search(new RegExp(`^    (?:async )?function ${name}\\(`, "m"));
  assert.ok(start >= 0, `found ${name}`);
  const rest = SRC.slice(start + 1);
  const end = rest.search(/^    (?:async )?function /m);
  return end < 0 ? rest : rest.slice(0, end);
}

test("a host-sent report carries its participant credential too", () => {
  const report = sliceFunction("reportNow");
  assert.match(report, /const sentAsHost = room\.role === "host";/);
  assert.match(report, /if \(sentAsHost && room\.hostToken\) payload\.hostToken = room\.hostToken;/);
  assert.match(
    report,
    /if \(room\.participantToken\) payload\.participantToken = room\.participantToken;/,
    "a report sent before the tab noticed the transfer must still authenticate as a participant"
  );
  assert.doesNotMatch(
    report,
    /room\.role !== "host" && room\.participantToken/,
    "the participant credential is no longer withheld from host tabs"
  );
  assert.match(
    report,
    /\(sentAsHost && err\.message === "Participant token required"\)/,
    "the old host's late credential rejection is recognised as stale after a transfer"
  );
});

test("the last-gasp report also sends the participant credential", () => {
  const idle = sliceFunction("announceIdle");
  assert.match(
    idle,
    /if \(room\.participantToken\) payload\.participantToken = room\.participantToken;/
  );
});

test("the poll compares the server role with the fresh local record", () => {
  const fetchBody = sliceFunction("fetchNow");
  assert.match(fetchBody, /if \(self && self\.role !== current\.role\) \{/);
  assert.match(fetchBody, /if \(self\.role === "participant" && current\.role === "host"\) \{/);
  assert.match(fetchBody, /\.\.\.current,\n\s+role: self\.role,/);
  assert.doesNotMatch(
    fetchBody,
    /\.\.\.room,\n\s+role: self\.role,/,
    "saving the polled role must not overwrite a concurrent change from the stale snapshot"
  );
});
