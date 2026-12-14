import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { commitMessage, commitReleaseChanges, isReleasePath, pushRelease } from "../scripts/release-git.mjs";

const scriptsDir = dirname(fileURLToPath(import.meta.url));

function git(cwd, args) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    windowsHide: true,
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

function put(root, path, text) {
  const target = join(root, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text, "utf8");
}

const IGNORE = [
  "HANDOFF.md",
  ".workbuddy/",
  "site/dist/",
  "site/config.json",
  "server/node_modules/",
  "server/data/",
  "_probe-*/",
  "_notes-*.txt",
  "",
].join("\n");

function makeRepo(t) {
  const base = mkdtempSync(join(tmpdir(), "wp-release-git-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const remote = join(base, "remote.git");
  const repo = join(base, "work");
  git(base, ["init", "--bare", "--initial-branch=main", remote]);
  git(base, ["init", "--initial-branch=main", repo]);
  git(repo, ["config", "user.name", "Test"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["config", "commit.gpgsign", "false"]);

  put(repo, ".gitignore", IGNORE);
  put(repo, "package.json", '{"name":"fixture","version":"1.0.0"}\n');
  put(repo, "userscript/watch-party.user.js", "// @version 1.0.0\n");
  put(repo, "tests/old.test.js", "// old\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", "initial"]);
  git(repo, ["remote", "add", "origin", remote]);
  git(repo, ["push", "-u", "origin", "main"]);
  return { base, remote, repo };
}

test("versioned release commit message", () => {
  assert.equal(commitMessage("2.3.13"), "release: v2.3.13");
  assert.equal(commitMessage("2.3.13", { release: false }), "chore: sync v2.3.13 project files");
});

test("source allowlist includes tooling and AGENTS.md, excludes private paths", () => {
  assert.equal(isReleasePath("AGENTS.md"), true);
  assert.equal(isReleasePath("scripts/release-git.mjs"), true);
  assert.equal(isReleasePath("server/src/app.js"), true);
  assert.equal(isReleasePath("site/config.json"), false);
  assert.equal(isReleasePath("site/dist/home/index.html"), false);
  assert.equal(isReleasePath("worker/wrangler.toml"), false);
  assert.equal(isReleasePath("_probe-danmu/dbg.mjs"), false);
  assert.equal(isReleasePath("_notes-b51.txt"), false);
});

test("commits all project source and leaves private files and probes untracked", (t) => {
  const { repo } = makeRepo(t);
  put(repo, "AGENTS.md", "# rules\n");
  put(repo, "tests/new.test.js", "// new\n");
  put(repo, "scripts/new.mjs", "export const x = 1;\n");
  put(repo, "userscript/watch-party.user.js", "// @version 2.3.13\n");
  put(repo, "HANDOFF.md", "private host\n");
  put(repo, "site/config.json", '{"apiHost":"private"}\n');
  put(repo, ".workbuddy/memory/MEMORY.md", "private\n");
  put(repo, "_probe-danmu/dbg.mjs", "// scratch\n");
  put(repo, "_notes-b51.txt", "scratch\n");

  const result = commitReleaseChanges({ root: repo, version: "2.3.13" });
  assert.equal(result.committed, true);
  assert.equal(result.message, "release: v2.3.13");
  assert.equal(result.sha, git(repo, ["rev-parse", "HEAD"]));
  for (const file of ["AGENTS.md", "tests/new.test.js", "scripts/new.mjs", "userscript/watch-party.user.js"]) {
    assert.ok(result.files.includes(file), `missing ${file}`);
  }
  for (const file of ["HANDOFF.md", "site/config.json", "_probe-danmu/dbg.mjs", "_notes-b51.txt"]) {
    assert.equal(result.files.includes(file), false, `private file committed: ${file}`);
  }
  assert.equal(git(repo, ["status", "--porcelain"]), "");
  const committed = git(repo, ["show", "--name-only", "--format=", "HEAD"]).split(/\r?\n/);
  assert.equal(committed.includes("HANDOFF.md"), false);
  assert.equal(committed.includes(".workbuddy/memory/MEMORY.md"), false);
  assert.equal(readFileSync(join(repo, "HANDOFF.md"), "utf8"), "private host\n");
});

test("no source changes is a no-op with the same HEAD", (t) => {
  const { repo } = makeRepo(t);
  const before = git(repo, ["rev-parse", "HEAD"]);
  const result = commitReleaseChanges({ root: repo, version: "2.3.13" });
  assert.equal(result.committed, false);
  assert.equal(result.sha, before);
  assert.equal(git(repo, ["rev-parse", "HEAD"]), before);
});

test("push updates origin/main and verifies the remote ref", (t) => {
  const { repo, remote } = makeRepo(t);
  put(repo, "userscript/watch-party.user.js", "// @version 2.3.13\n");
  const commit = commitReleaseChanges({ root: repo, version: "2.3.13" });
  const pushed = pushRelease({ root: repo });
  assert.equal(pushed.pushed, true);
  assert.equal(pushed.sha, commit.sha);
  assert.equal(git(remote, ["rev-parse", "refs/heads/main"]), commit.sha);
  const again = pushRelease({ root: repo });
  assert.equal(again.pushed, false);
});

test("refuses to commit or push outside main", (t) => {
  const { repo } = makeRepo(t);
  git(repo, ["checkout", "-b", "feature"]);
  put(repo, "userscript/watch-party.user.js", "// @version 2.3.13\n");
  const before = git(repo, ["rev-parse", "HEAD"]);
  assert.throws(() => commitReleaseChanges({ root: repo, version: "2.3.13" }), /main 分支/);
  assert.throws(() => pushRelease({ root: repo }), /main 分支/);
  assert.equal(git(repo, ["rev-parse", "HEAD"]), before);
});

test("refuses when a private file is tracked", (t) => {
  const { repo } = makeRepo(t);
  put(repo, "HANDOFF.md", "private\n");
  git(repo, ["add", "-f", "HANDOFF.md"]);
  git(repo, ["commit", "-m", "bad: track private file"]);
  put(repo, "userscript/watch-party.user.js", "// @version 2.3.13\n");
  const before = git(repo, ["rev-parse", "HEAD"]);
  assert.throws(() => commitReleaseChanges({ root: repo, version: "2.3.13" }), /私有/);
  assert.equal(git(repo, ["rev-parse", "HEAD"]), before);
});

test("refuses when private files are no longer ignored", (t) => {
  const { repo } = makeRepo(t);
  put(repo, "site/config.json", '{"apiHost":"private"}\n');
  put(repo, ".gitignore", IGNORE.replace("site/config.json", ""));
  const before = git(repo, ["rev-parse", "HEAD"]);
  assert.throws(() => commitReleaseChanges({ root: repo, version: "2.3.13" }), /忽略/);
  assert.equal(git(repo, ["rev-parse", "HEAD"]), before);
});

test("refuses when an out-of-scope file is already staged", (t) => {
  const { repo } = makeRepo(t);
  put(repo, "scratch/note.txt", "do not commit\n");
  git(repo, ["add", "scratch/note.txt"]);
  put(repo, "userscript/watch-party.user.js", "// @version 2.3.13\n");
  const before = git(repo, ["rev-parse", "HEAD"]);
  assert.throws(() => commitReleaseChanges({ root: repo, version: "2.3.13" }), /暂存区/);
  assert.equal(git(repo, ["rev-parse", "HEAD"]), before);
});

test("failed push keeps the local commit and does not claim success", (t) => {
  const { base, repo, remote } = makeRepo(t);
  put(repo, "userscript/watch-party.user.js", "// @version 2.3.13\n");
  const commit = commitReleaseChanges({ root: repo, version: "2.3.13" });

  const other = join(base, "other");
  git(base, ["clone", remote, other]);
  git(other, ["config", "user.name", "Other"]);
  git(other, ["config", "user.email", "other@example.com"]);
  put(other, "userscript/watch-party.user.js", "// @version 2.3.14\n");
  git(other, ["add", "-A"]);
  git(other, ["commit", "-m", "release: v2.3.14"]);
  git(other, ["push", "origin", "main"]);
  const remoteBefore = git(remote, ["rev-parse", "refs/heads/main"]);

  assert.throws(() => pushRelease({ root: repo }), /git push 失败/);
  assert.equal(git(repo, ["rev-parse", "HEAD"]), commit.sha);
  assert.equal(git(remote, ["rev-parse", "refs/heads/main"]), remoteBefore);
});

test("release pipeline commits before deploy and pushes only after live verification", () => {
  const release = readFileSync(join(scriptsDir, "..", "scripts", "release.mjs"), "utf8");
  const main = release.slice(release.indexOf("async function main()"));
  const commitAt = main.indexOf("stageGitCommit();");
  const deployAt = main.indexOf("await stageDeployPages(artifacts)");
  const verifyAt = main.indexOf("await stageVerify(artifacts)");
  const pushAt = main.lastIndexOf("stageGitPush()");
  assert.ok(commitAt > 0 && deployAt > 0 && verifyAt > 0 && pushAt > 0);
  assert.ok(commitAt < deployAt, "commit must happen before deploy");
  assert.ok(deployAt < verifyAt, "verify must happen after deploy");
  assert.ok(verifyAt < pushAt, "push must happen after verification");

  const dryRunAt = main.indexOf("if (DRY_RUN)");
  const earlyCommit = main.indexOf("stageGitCommit();", dryRunAt);
  assert.ok(dryRunAt > 0 && dryRunAt < earlyCommit, "dry-run must return before any commit");
});
