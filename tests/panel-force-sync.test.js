import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// 「强制同步」 only changes a setting; the tab that should follow must also own
// sync. The panel's mismatch card is shown to inactive members, so its force
// button has to activate (or resume) this tab. The closed-panel toast offers
// the same action and uses the same helper so it cannot remain a dead button.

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

function buildForce() {
  const updates = [];
  const calls = [];
  const force = new Function(
    "settings",
    "handlers",
    "setForceSync",
    `${sliceFn("forceSyncHere")}\nreturn forceSyncHere;`
  )(
    { update: (value) => updates.push(value) },
    {
      isActive: () => calls.includes("active"),
      activate: () => calls.push("activate")
    },
    (value) => calls.push(`setForceSync:${value}`)
  );
  return { force, updates, calls };
}

test("forcing sync from an inactive member tab activates it before following", () => {
  const h = buildForce();
  h.force();
  assert.deepEqual(h.updates, [{ forceSync: true }], "the setting is saved even while activation is async");
  assert.deepEqual(h.calls, ["activate", "setForceSync:true"], "activation is requested before the rerender");
});

test("forcing sync from the already active tab does not re-activate it", () => {
  const updates = [];
  const calls = [];
  const force = new Function(
    "settings",
    "handlers",
    "setForceSync",
    `${sliceFn("forceSyncHere")}\nreturn forceSyncHere;`
  )(
    { update: (value) => updates.push(value) },
    { isActive: () => true, activate: () => calls.push("activate") },
    (value) => calls.push(`setForceSync:${value}`)
  );
  force();
  assert.deepEqual(updates, [{ forceSync: true }]);
  assert.deepEqual(calls, ["setForceSync:true"]);
});

test("both the panel mismatch card and the toast force action use the shared helper", () => {
  assert.match(
    SRC,
    /force: \{ label: "强制同步", primary: false, run: \(\) => forceSyncHere\(\) \}/
  );
  assert.match(
    SRC,
    /const forceBtn = body\.querySelector\("#wp-force"\);\s*if \(forceBtn\) forceBtn\.addEventListener\("click", \(\) => forceSyncHere\(\)\);/
  );
});
