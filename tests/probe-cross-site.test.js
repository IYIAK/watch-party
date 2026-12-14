// End-to-end test for the cross-origin probe: two "tabs" on *different* sites,
// sharing only the userscript manager's storage.
//
// Why this exists: the probe was declared working twice while it could not work
// in the real case. First the BroadcastChannel only spans one origin, and a room
// routinely has one tab on www.bilibili.com and another on space.bilibili.com.
// Then a rewrite added the shared-mailbox path but handed the owner the raw
// stored string, so it answered nothing. Both versions passed every text-level
// assertion, because a text assertion cannot tell a working channel from a
// silent one.
//
// So this file runs the two real function bodies against a fake manager: one
// backing map plus change listeners, and no BroadcastChannel at all — which is
// exactly what "another origin" means.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const SRC = readFileSync(new URL("../userscript/watch-party.user.js", import.meta.url), "utf8");
const LINES = SRC.split("\n");

const ASK_KEY = "watch-party-probe-ask-v1";
const ANSWER_KEY = "watch-party-probe-v1-";

// Object-literal method: `      probeOwner(roomId, timeoutMs) {` … `      },`
function sliceMethod(header) {
  const start = LINES.findIndex((line) => line === header);
  assert.ok(start >= 0, `missing method header: ${header}`);
  for (let i = start + 1; i < LINES.length; i += 1) {
    if (LINES[i] === "      },") return LINES.slice(start, i + 1).join("\n");
  }
  throw new Error(`no end for ${header}`);
}

// Nested function: `    function answerProbe(mailbox) {` … `    }`
function sliceFn(header) {
  const start = LINES.findIndex((line) => line === header);
  assert.ok(start >= 0, `missing function header: ${header}`);
  for (let i = start + 1; i < LINES.length; i += 1) {
    if (LINES[i] === "    }") return LINES.slice(start, i + 1).join("\n");
  }
  throw new Error(`no end for ${header}`);
}

// A manager-like shared store: one backing map, listeners fired to every tab
// that subscribed. The two "tabs" below stand for two different origins.
function makeManager() {
  const data = new Map();
  const listeners = new Map();
  return {
    data,
    storage: {
      shared: true,
      get: (key, fallback) => (data.has(key) ? JSON.parse(data.get(key)) : fallback),
      set: (key, value) => {
        data.set(key, JSON.stringify(value));
        for (const fn of listeners.get(key) || []) fn();
      },
      del: (key) => {
        data.delete(key);
      },
    },
    listen(key, fn) {
      if (!listeners.has(key)) listeners.set(key, []);
      listeners.get(key).push(fn);
    },
  };
}

// Probe ids must be unique across *all* askers, exactly like `newId()` in the
// userscript. A per-call counter would hand both tabs the same id, and the first
// answer to arrive deletes the key the second tab is still waiting on.
let probeCounter = 0;

function ask(manager, roomId, timeoutMs = 900) {
  const probeWaiters = new Map();
  const body = sliceMethod("      probeOwner(roomId, timeoutMs) {");
  const build = new Function(
    "newId",
    "channel",
    "probeWaiters",
    "storage",
    "PROBE_ANSWER_KEY",
    "PROBE_ASK_KEY",
    "setInterval",
    "clearInterval",
    "setTimeout",
    "clearTimeout",
    `const owner = { ${body} };
     return owner.probeOwner;`
  );
  const probeOwner = build(
    () => `p${(probeCounter += 1)}`,
    null, // no BroadcastChannel: the tabs are on different origins
    probeWaiters,
    manager.storage,
    ANSWER_KEY,
    ASK_KEY,
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout
  );
  return probeOwner(roomId, timeoutMs);
}

function makeOwner(manager, { epoch, instanceId, ownsRoom }) {
  const body = sliceFn("    function answerProbe(mailbox) {");
  const build = new Function(
    "storage",
    "leaving",
    "ownsRecordedInstance",
    "epochOf",
    "instanceId",
    "answeredProbes",
    "PROBE_ANSWER_KEY",
    `const answeredProbesLocal = answeredProbes;
     ${body}
     return answerProbe;`
  );
  // `answeredProbes` is declared next to the function in the real file; pass the
  // same Set in through the closure the shipped code would have had.
  const answerProbe = build(
    manager.storage,
    false,
    (id) => Boolean(ownsRoom) && id === ownsRoom,
    () => epoch,
    instanceId,
    new Set(),
    ANSWER_KEY
  );
  // How the shipped code hears about a question: the manager fires a change
  // event, which arrives *asynchronously* and can coalesce two writes into one
  // delivery. Modelling that deliberately is what makes "two askers in the same
  // second" a real requirement instead of an accident: a mailbox that overwrites
  // loses the first question, and that tab then times out looking closed.
  let pendingRead = null;
  manager.listen(ASK_KEY, () => {
    if (pendingRead) return;
    pendingRead = setTimeout(() => {
      pendingRead = null;
      answerProbe(manager.storage.get(ASK_KEY, null));
    }, 0);
  });
  return answerProbe;
}

test("a question from another site is answered through the shared mailbox", async () => {
  const manager = makeManager();
  makeOwner(manager, { epoch: 4242, instanceId: "I1", ownsRoom: "R1" });
  const answer = await ask(manager, "R1");
  assert.equal(answer.alive, true, "the owner is alive and must be found");
  assert.equal(answer.epoch, 4242, "the answer has to carry the owner's generation");
  assert.equal(answer.instanceId, "I1");
});

test("a room whose owner is gone goes unanswered", async () => {
  const manager = makeManager();
  makeOwner(manager, { epoch: 4242, instanceId: "I1", ownsRoom: "R1" });
  const answer = await ask(manager, "R2");
  assert.equal(answer.alive, false, "a tab that does not own this room must stay silent");
});

test("two questions in the same second both get answered", async () => {
  // Two passive tabs of the same person can ask on the same beat. A mailbox that
  // overwrites leaves one unanswered, which reads exactly like a closed tab.
  const manager = makeManager();
  makeOwner(manager, { epoch: 7, instanceId: "I1", ownsRoom: "R1" });
  const [first, second] = await Promise.all([ask(manager, "R1"), ask(manager, "R1")]);
  assert.equal(first.alive, true);
  assert.equal(second.alive, true);
});

test("the answer key is cleaned up when the asker stops waiting", async () => {
  const manager = makeManager();
  makeOwner(manager, { epoch: 1, instanceId: "I1", ownsRoom: "R1" });
  await ask(manager, "R1");
  const leftovers = [...manager.data.keys()].filter((key) => key.startsWith(ANSWER_KEY));
  assert.deepEqual(leftovers, [], "a stale answer key would leak into the next probe");
});
