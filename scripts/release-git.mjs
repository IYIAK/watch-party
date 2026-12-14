// Git side of a release. Kept separate from release.mjs so the commit/push
// policy can be exercised against throwaway repositories without deploying.
//
// Rules enforced here:
//   - only project source is committed; private deployment files stay
//     ignored, and tracked or unignored private files or out-of-scope
//     staged changes abort;
//   - commits are already on main before deploy, but stay local until
//     production has been deployed and verified;
//   - push is a plain fast-forward push to origin/main, then read back through
//     ls-remote so success means GitHub actually points at our commit.

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

export const RELEASE_FILES = [".gitignore", "AGENTS.md", "README.md", "package.json"];
export const RELEASE_DIRS = [
  "docs",
  "fixtures",
  "scripts",
  "server",
  "site",
  "tests",
  "userscript",
  "worker",
];
export const RELEASE_PATHS = [...RELEASE_FILES, ...RELEASE_DIRS];

// These may exist on a maintainer's machine but must never be tracked. Keys
// live outside the repo (1.pem is a sibling), so they are not listed here.
export const PRIVATE_PATHS = [
  ".comate",
  ".wrangler",
  ".wrangler-run",
  "worker/wrangler.toml",
  "worker/.wrangler",
  "site/wrangler.toml",
  "site/wrangler.home.toml",
  "site/config.json",
  "HANDOFF.md",
  ".workbuddy",
  "server/node_modules",
  "server/data",
  "site/dist",
];

export function isReleasePath(path) {
  const p = String(path).replaceAll("\\", "/");
  if (PRIVATE_PATHS.some((privatePath) => p === privatePath || p.startsWith(`${privatePath}/`))) {
    return false;
  }
  return RELEASE_FILES.includes(p) || RELEASE_DIRS.some((dir) => p.startsWith(`${dir}/`));
}

export function commitMessage(version, { release = true } = {}) {
  return release ? `release: v${version}` : `chore: sync v${version} project files`;
}

function git(root, args) {
  return spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function failure(result) {
  if (result.error) return `无法执行 git：${result.error.message}`;
  return `${result.stderr || result.stdout || ""}`.trim() || `git 退出码 ${result.status}`;
}

function run(root, args) {
  const result = git(root, args);
  if (result.status !== 0) throw new Error(failure(result));
  return result.stdout;
}

function names(root, args) {
  return run(root, args).split("\0").filter(Boolean);
}

function assertMain(root) {
  const result = git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const branch = result.status === 0 ? result.stdout.trim() : "";
  if (branch !== "main") {
    throw new Error(`自动发版只在 main 分支上提交/推送（当前：${branch || "detached HEAD"}）`);
  }
}

function assertNoPrivateFilesTracked(root) {
  const tracked = names(root, ["ls-files", "-z", "--", ...PRIVATE_PATHS]);
  if (tracked.length) {
    throw new Error(`私有/本地产物已被 Git 跟踪，拒绝自动提交：${tracked.join("、")}`);
  }
}

function assertPrivatePathsIgnored(root) {
  const loose = names(root, ["ls-files", "--others", "--exclude-standard", "-z", "--", ...PRIVATE_PATHS]);
  if (loose.length) {
    throw new Error(
      `私有/本地产物没有被 .gitignore 排除（请先恢复忽略规则）：${loose.slice(0, 8).join("、")}`,
    );
  }
}

function assertNothingUnexpectedStaged(root) {
  // Unrelated probes and notes may sit untracked in the working tree; the
  // allowlist simply never stages them. Something already staged outside the
  // allowlist, however, would ride along in the release commit: stop instead.
  const outside = names(root, ["diff", "--cached", "--name-only", "-z"]).filter(
    (path) => !isReleasePath(path),
  );
  if (outside.length) {
    throw new Error(`暂存区有不在自动提交范围内的文件，请先取消暂存：${outside.join("、")}`);
  }
}

/**
 * Stage and commit project source changes on main. Does not push.
 * @returns {{committed: boolean, sha: string, message: string|null, files: string[]}}
 */
export function commitReleaseChanges({ root, version, release = true }) {
  if (!version) throw new Error("缺少脚本版本号，无法生成提交信息");
  assertMain(root);
  assertNoPrivateFilesTracked(root);
  assertPrivatePathsIgnored(root);
  assertNothingUnexpectedStaged(root);

  // A fresh checkout may not contain every optional allowlisted path yet
  // (e.g. server/ before it was added); git add would reject a missing
  // pathspec, so only pass paths that actually exist on disk.
  const present = RELEASE_PATHS.filter((path) => existsSync(join(root, path)));
  // Private paths were verified above to be ignored, so git add skips them;
  // they are deliberately not passed as pathspecs (--exclude pathspecs for
  // ignored files make git refuse the whole add).
  run(root, ["add", "-A", "--", ...present]);
  const files = names(root, ["diff", "--cached", "--name-only", "-z"]);
  if (!files.length) {
    return { committed: false, sha: run(root, ["rev-parse", "HEAD"]).trim(), message: null, files: [] };
  }
  if (files.some((path) => !isReleasePath(path))) {
    throw new Error(`暂存区有不应随发布提交的文件：${files.filter((p) => !isReleasePath(p)).join("、")}`);
  }
  const message = commitMessage(version, { release });
  run(root, ["commit", "-m", message]);
  const sha = run(root, ["rev-parse", "HEAD"]).trim();
  const remaining = run(root, ["status", "--porcelain", "--", ...RELEASE_PATHS]).trim();
  if (remaining) {
    throw new Error(
      `提交 ${sha.slice(0, 7)} 后项目源码仍有未提交改动：${remaining.split(/\r?\n/).slice(0, 5).join("；")}`,
    );
  }
  return { committed: true, sha, message, files };
}

/**
 * Fast-forward main to origin/main. Safe to call when already in sync.
 * @returns {{pushed: boolean, sha: string, previous: string|null}}
 */
export function pushRelease({ root }) {
  assertMain(root);
  const head = run(root, ["rev-parse", "HEAD"]).trim();
  const remoteHead = () => {
    const out = run(root, ["ls-remote", "origin", "refs/heads/main"]).trim();
    return out ? out.split(/\s+/)[0] : "";
  };
  const before = remoteHead();
  if (before === head) return { pushed: false, sha: head, previous: before };

  const result = git(root, ["push", "origin", "main"]);
  if (result.status !== 0) throw new Error(`git push 失败：${failure(result)}`);
  const after = remoteHead();
  if (after !== head) {
    throw new Error(`推送后 origin/main 是 ${after.slice(0, 7) || "空"}，本地 HEAD 是 ${head.slice(0, 7)}`);
  }
  return { pushed: true, sha: head, previous: before || null };
}
