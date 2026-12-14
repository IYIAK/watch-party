#!/usr/bin/env node
// One-command release: build -> test -> commit -> deploy -> verify -> push.
//
// Why this exists: every release used to be retyped by hand (tar, scp, ssh,
// curl), so the same Windows traps were paid for again on every version
// (key ACLs, PowerShell quoting, multi-line bash). It also kept trusting old
// notes in HANDOFF.md that were no longer true. Measured facts behind the
// choices below (2026-11-21, this machine):
//
//   node site/build.mjs .......... 0.1 s
//   npm test (238) ............... 3.7 s
//   tar the repo ................. 0.1 s
//   scp to the server ............ 1 s
//   ssh round trip ............... 1 s
//   verify on the server ......... 1 s
//   wrangler deploy, two in parallel .. ~11 s
//
// So a normal release is ~20 s of real work. Two rules follow from that:
//
//   1. Verify from the production server, not from this laptop. A full 320 KB
//      pull here manages ~0.7 KB/s and stalls (the same URL takes 1 s from the
//      server). Never compare against the CDN's ETag either: it identifies the
//      cached object, not the bytes in site/dist.
//   2. Use the wrangler binary directly instead of `npx wrangler`, which spends
//      9-60 s resolving the package on every call (`spawn EPERM` is long gone).
//
// Usage:
//   node scripts/release.mjs                 build, test, commit, deploy, verify, push
//   node scripts/release.mjs --dry-run       build + test only; no git or prod
//   node scripts/release.mjs --only=home     one target (home|guide|backend)
//   node scripts/release.mjs --backend       also sync the self-hosted server
//   node scripts/release.mjs --verify-only   just re-check what is live
//   node scripts/release.mjs --skip-tests    trust an already-green suite
//   node scripts/release.mjs --force         allow re-releasing the same version
//
// Anything the release cannot prove (a failed hash, a missing credential, a
// non-200) stops it. A release that cannot be verified is not a release.
//
// Git is part of the release, not an optional chore someone remembers later:
// source is committed locally before deploying, and pushed to origin/main only
// after every live URL has been verified byte-for-byte. A failed deploy keeps
// the commit local; a failed push leaves the stamp updated so a rerun only
// retries the push. See scripts/release-git.mjs and AGENTS.md.

import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { commitReleaseChanges, pushRelease } from "./release-git.mjs";

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const flag = (name) => process.argv.includes(`--${name}`);
const opt = (name, fallback = "") => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};

const DRY_RUN = flag("dry-run");
const SKIP_TESTS = flag("skip-tests");
const VERIFY_ONLY = flag("verify-only");
const FORCE = flag("force");
const SERIAL = flag("serial");
const ONLY = opt("only");

if (flag("help") || flag("h")) {
  console.log(readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(20, 34).join("\n"));
  process.exit(0);
}

const timings = [];
let current = null;

const tty = process.stdout.isTTY;
const paint = (code, s) => (tty ? `\u001b[${code}m${s}\u001b[0m` : s);
const ok = (s) => paint("32", s);
const warn = (s) => paint("33", s);
const bad = (s) => paint("31", s);
const dim = (s) => paint("2", s);

function step(label) {
  current = { label, at: Date.now() };
  process.stdout.write(`\n${paint("36", "▸")} ${label}\n`);
}

function done(detail = "") {
  if (!current) return;
  const ms = Date.now() - current.at;
  timings.push({ label: current.label, ms });
  process.stdout.write(`  ${ok("✓")} ${dim(`${(ms / 1000).toFixed(1)}s`)}${detail ? ` ${detail}` : ""}\n`);
  current = null;
}

function note(msg) {
  process.stdout.write(`  ${dim(msg)}\n`);
}

// process.exit() skips the promise chain's .finally, so every failure path would
// otherwise leave a copy of the SSH key behind in %TEMP%. Clean up here, not
// only on the happy path.
function die(msg, hint = "") {
  process.stdout.write(`\n${bad("✗ " + msg)}\n`);
  if (hint) process.stdout.write(`  ${dim(hint)}\n`);
  cleanupTemp();
  process.exit(1);
}

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const short = (hex) => hex.slice(0, 16);
const kb = (n) => `${(n / 1024).toFixed(1)} KB`;

function rel(path) {
  return relative(root, path).split(sep).join("/");
}

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...opts,
  });
}

function runQuiet(cmd, args) {
  try {
    return { code: 0, out: run(cmd, args, { stdio: ["ignore", "pipe", "pipe"] }) };
  } catch (err) {
    return {
      code: err.status ?? 1,
      out: `${err.stdout || ""}${err.stderr || ""}`,
    };
  }
}

/** Run a child process, streaming nothing but returning its combined output. */
function runAsync(cmd, args, { cwd = root, env = process.env } = {}) {
  return new Promise((resolvePromise) => {
    const child = spawn(cmd, args, { cwd, env, shell: false });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("error", (err) => resolvePromise({ code: 127, out: `${out}${err.message}` }));
    child.on("close", (code) => resolvePromise({ code: code ?? 1, out }));
  });
}

// ---------------------------------------------------------------------------
// Project facts (private config first, tracked template second — same rule as
// site/build.mjs, so a checkout without site/config.json still parses)
// ---------------------------------------------------------------------------

function readConfig() {
  for (const name of ["config.json", "config.example.json"]) {
    const path = join(root, "site", name);
    if (!existsSync(path)) continue;
    try {
      return JSON.parse(readFileSync(path, "utf8"));
    } catch {
      /* unreadable: try the next one */
    }
  }
  return {};
}

const config = readConfig();
const homeUrl = String(config.homeUrl || "").replace(/\/+$/, "");
const guideUrl = String(config.guideUrl || "").replace(/\/+$/, "");
if (!homeUrl || !guideUrl) die("site/config.json 缺少 homeUrl / guideUrl", "先照 config.example.json 建一份");

// SSH goes to the self-hosted box itself, which is the host inside apiUrl
// (`http://<ip>:8443`). config.apiHost is the Cloudflare Worker domain and does
// not accept SSH at all.
function sshHostFromConfig() {
  try {
    return new URL(String(config.apiUrl || "")).hostname;
  } catch {
    return "";
  }
}

const SSH_HOST = opt("host", process.env.WP_SSH_HOST || sshHostFromConfig() || String(config.apiHost || ""));
const SSH_USER = opt("user", process.env.WP_SSH_USER || "ubuntu");
const SSH_APP = opt("app", process.env.WP_SSH_APP || "/opt/watch-party");
const SSH_DB = opt("db", process.env.WP_SSH_DB || "/var/lib/watch-party/rooms.sqlite");
const SSH_SERVICE = opt("service", process.env.WP_SSH_SERVICE || "watch-party-api");
const SSH_KEY_SRC = opt(
  "key",
  process.env.WP_SSH_KEY || join(root, "..", "1.pem") // sibling of the repo, never inside it
);

// ---------------------------------------------------------------------------
// Local artifacts
// ---------------------------------------------------------------------------

const SCRIPT = join(root, "userscript", "watch-party.user.js");
const DIST = join(root, "site", "dist");
const scriptSource = readFileSync(SCRIPT, "utf8");
const version = (scriptSource.match(/^\/\/ @version\s+(\S+)/m) || [])[1] || "";
if (!version) die("userscript/watch-party.user.js 里找不到 @version");

// The pages a user actually loads, keyed by the URL that serves them.
const PAGES = [
  { url: `${homeUrl}/`, file: join(DIST, "home", "index.html") },
  { url: `${homeUrl}/changelog/`, file: join(DIST, "home", "changelog", "index.html") },
  { url: `${guideUrl}/`, file: join(DIST, "guide", "index.html") },
  { url: `${homeUrl}/watch-party.user.js`, file: join(DIST, "home", "watch-party.user.js") },
  { url: `${guideUrl}/watch-party.user.js`, file: join(DIST, "guide", "watch-party.user.js") },
];

const STAMP_DIR = join(root, ".workbuddy");
const STAMP_VERSION = join(STAMP_DIR, "last-release.json");
const STAMP_BACKEND = join(STAMP_DIR, "last-backend.json");

function readStamp(path, fallback = null) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback;
  }
}

function writeStamp(path, value) {
  mkdirSync(STAMP_DIR, { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

// ---------------------------------------------------------------------------
// Backend fingerprint
//
// One digest over every backend source file, so "did the server change?" is a
// string compare instead of a guess. Paths and content both feed it: a rename
// is a change even when the bytes are identical.
// ---------------------------------------------------------------------------

const BACKEND_DIRS = ["worker/src", "server/src", "server/deploy"];

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(path));
    else if (entry.isFile()) out.push(path);
  }
  return out;
}

function backendFingerprint() {
  const files = [];
  for (const dir of BACKEND_DIRS) {
    const abs = join(root, dir);
    if (existsSync(abs)) files.push(...walk(abs));
  }
  files.sort((a, b) => rel(a).localeCompare(rel(b)));
  const lines = files.map((f) => `${sha256(readFileSync(f))}  ${rel(f)}`).join("\n");
  return { digest: sha256(Buffer.from(`${lines}\n`, "utf8")), count: files.length };
}

// ---------------------------------------------------------------------------
// Wrangler
//
// `npx wrangler` spends 9-60 s resolving the package on every invocation. The
// binary is already on disk; use it. Preference order:
//   local node_modules  ->  npx cache (highest version)  ->  npx (slow, last)
// ---------------------------------------------------------------------------

function cmpVersion(a, b) {
  const pa = String(a).split(".").map(Number);
  const pb = String(b).split(".").map(Number);
  for (let i = 0; i < 3; i += 1) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}

function resolveWrangler() {
  const local = join(root, "node_modules", "wrangler", "bin", "wrangler.js");
  if (existsSync(local)) {
    const pkg = JSON.parse(readFileSync(join(root, "node_modules", "wrangler", "package.json"), "utf8"));
    return { cmd: process.execPath, prefix: [local], label: `local ${pkg.version}` };
  }

  const cacheRoot = join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "npm-cache", "_npx");
  if (existsSync(cacheRoot)) {
    let best = null;
    for (const entry of readdirSync(cacheRoot)) {
      const pkgPath = join(cacheRoot, entry, "node_modules", "wrangler", "package.json");
      const binPath = join(cacheRoot, entry, "node_modules", "wrangler", "bin", "wrangler.js");
      if (!existsSync(pkgPath) || !existsSync(binPath)) continue;
      const { version: v } = JSON.parse(readFileSync(pkgPath, "utf8"));
      if (!best || cmpVersion(v, best.v) > 0) best = { v, binPath };
    }
    if (best) return { cmd: process.execPath, prefix: [best.binPath], label: `npx cache ${best.v}` };
  }

  return { cmd: "npx", prefix: ["--yes", "wrangler@4"], label: "npx (slow — 建议 npm i -D wrangler@4)" };
}

// Wrangler reads proxies from the environment; a dead local proxy turns a
// working deploy into a DNS-looking failure.
function cleanEnv() {
  const env = { ...process.env };
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"]) {
    delete env[key];
  }
  return env;
}

// ---------------------------------------------------------------------------
// SSH
//
// OpenSSH refuses a key whose ACL is broader than the current user (the repo's
// 1.pem grants a sandbox group Modify). Copy it somewhere private, lock the
// copy down, and always clean it up — including the ACL that would otherwise
// make the file undeletable.
// ---------------------------------------------------------------------------

let keyPath = null;
let keyDir = null;
const tempFiles = [];

function cleanupTemp() {
  for (const path of tempFiles.slice().reverse()) {
    try {
      rmSync(path, { force: true });
      continue;
    } catch {
      /* restricted ACL: fall through and widen it first */
    }
    if (process.platform === "win32") {
      runQuiet("icacls", [path, "/grant:r", `${process.env.USERNAME}:(F)`]);
      try {
        rmSync(path, { force: true });
      } catch {
        process.stdout.write(`  ${warn("!")} 无法删除临时文件 ${path}（可手动删）\n`);
      }
    }
  }
  tempFiles.length = 0;
  // The key lives in its own directory; leaving an empty one behind is still
  // litter (and a hint about where keys usually sit).
  if (keyDir) {
    try {
      rmSync(keyDir, { recursive: true, force: true });
    } catch {
      if (process.platform === "win32") {
        runQuiet("icacls", [keyDir, "/grant:r", `${process.env.USERNAME}:(F)`]);
        try {
          rmSync(keyDir, { recursive: true, force: true });
        } catch {
          /* best effort: the file itself is already gone */
        }
      }
    }
    keyDir = null;
  }
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    cleanupTemp();
    process.exit(130);
  });
}

function requireKey() {
  if (keyPath) return keyPath;
  if (!SSH_HOST) die("不知道服务器地址", "site/config.json 的 apiHost，或 --host=<ip>");
  if (!existsSync(SSH_KEY_SRC)) die(`找不到 SSH 私钥：${SSH_KEY_SRC}`, "用 --key=<path> 或设置 WP_SSH_KEY");
  const dir = join(process.env.TEMP || process.env.TMP || homedir(), `wp-release-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  keyDir = dir; // recorded before the copy so a failed ACL still gets cleaned up
  const dest = join(dir, "deploy.pem");
  copyFileSync(SSH_KEY_SRC, dest);
  tempFiles.push(dest);
  if (process.platform === "win32") {
    const acl = runQuiet("icacls", [dest, "/inheritance:r", "/grant:r", `${process.env.USERNAME}:(R)`]);
    if (acl.code !== 0) die(`无法收紧私钥权限：${acl.out.trim()}`);
  } else {
    execFileSync("chmod", ["600", dest]);
  }
  keyPath = dest;
  return dest;
}

// Options must come before the destination; the remote command comes after it.
function sshOptions() {
  return [
    "-i",
    requireKey(),
    "-o",
    "StrictHostKeyChecking=no",
    "-o",
    "ConnectTimeout=15",
    "-o",
    "LogLevel=ERROR",
  ];
}

function scpOptions() {
  return [
    "-i",
    requireKey(),
    "-o",
    "StrictHostKeyChecking=no",
    "-o",
    "ConnectTimeout=15",
    "-o",
    "LogLevel=ERROR",
  ];
}

function ssh(command) {
  const result = runQuiet("ssh", [...sshOptions(), `${SSH_USER}@${SSH_HOST}`, command]);
  if (result.code !== 0) {
    die(`ssh 失败：${command}`, result.out.trim().split("\n").slice(-6).join("\n"));
  }
  return result.out;
}

/** Ship a shell script and run it. Inline multi-line bash through the Windows
 *  command line mangles quotes and `$(...)`, so the script always travels as a
 *  file. */
function remoteScript(name, body) {
  const local = join(process.env.TEMP || homedir(), `wp-${name}-${process.pid}.sh`);
  writeFileSync(local, `#!/bin/bash\nset -u\n${body}\n`, { encoding: "utf8" });
  tempFiles.push(local);
  const remote = `/tmp/${name}.sh`;
  const copy = runQuiet("scp", [
    "-i",
    requireKey(),
    "-o",
    "StrictHostKeyChecking=no",
    "-o",
    "LogLevel=ERROR",
    local,
    `${SSH_USER}@${SSH_HOST}:${remote}`,
  ]);
  if (copy.code !== 0) die(`scp 脚本失败：${name}`, copy.out.trim());
  const out = ssh(`bash ${remote}; rc=$?; rm -f ${remote}; exit $rc`);
  return out;
}

// ---------------------------------------------------------------------------
// Stages
// ---------------------------------------------------------------------------

async function stageBuild() {
  step("构建 site/dist");
  const out = run(process.execPath, [join(root, "site", "build.mjs")]);
  for (const line of out.trim().split("\n")) note(line);
  for (const page of PAGES) {
    if (!existsSync(page.file)) die(`构建缺少 ${rel(page.file)}`);
  }
  const a = readFileSync(join(DIST, "home", "watch-party.user.js"));
  const b = readFileSync(join(DIST, "guide", "watch-party.user.js"));
  if (!a.equals(b)) die("两份 watch-party.user.js 字节不同");
  done(`v${version} · ${kb(a.length)} · ${short(sha256(a))}`);
  return { bytes: a.length, sha: sha256(a) };
}

async function stageTest() {
  step("运行测试");
  if (SKIP_TESTS) {
    note("按 --skip-tests 跳过");
    done();
    return;
  }
  const result = await runAsync(process.execPath, ["--test", "tests/*.test.js"]);
  const pass = (result.out.match(/^# pass (\d+)$/m) || [])[1];
  const fail = (result.out.match(/^# fail (\d+)$/m) || [])[1];
  if (result.code !== 0 || fail !== "0") {
    const tail = result.out.trim().split("\n").slice(-25).join("\n");
    die(`测试未通过（pass=${pass} fail=${fail}）`, tail);
  }
  done(`${pass} pass / 0 fail`);
}

async function stageGuard(artifacts) {
  step("版本闸门");
  const last = readStamp(STAMP_VERSION, null);
  const changed = !last || last.sha !== artifacts.sha;
  if (!changed) {
    if (!FORCE) {
      note("产物与上次发布完全一致，无需重发");
      done();
      process.stdout.write(`\n${ok("已经是最新版")} v${version}（内容未变）\n`);
      return false;
    }
    // --force: the caller wants the pipeline exercised anyway.
    note(warn("产物与上次发布一致（--force：照常重发）"));
    done();
    return true;
  }
  if (last && last.version === version) {
    // Monkey script hosts only publish when @version grows, so the same version
    // with different bytes would ship invisibly.
    const msg = `@version 仍是 ${version}，但内容变了（上次 ${short(last.sha)} → 现在 ${short(artifacts.sha)}）`;
    if (!FORCE) die(msg, "升 @version 后重跑；确实要覆盖同版本请加 --force");
    note(warn(`${msg}（--force 放行）`));
  }
  done(last ? `v${last.version} → v${version}` : "首次发布记录");
  return true;
}

function stageGitCommit({ release = true } = {}) {
  step("提交源码到本地 Git");
  try {
    const result = commitReleaseChanges({ root, version, release });
    if (!result.committed) {
      note("源码没有新改动，无需提交");
      done();
      return result;
    }
    done(`${result.sha.slice(0, 7)} · ${result.message} · ${result.files.length} 个文件`);
    return result;
  } catch (err) {
    die("Git 提交未完成", `${err.message}\n  未部署、未推送。处理后可重跑 npm run release`);
  }
}

function stageGitPush() {
  step("推送 main 到 GitHub");
  try {
    const result = pushRelease({ root });
    if (!result.pushed) {
      note("origin/main 已经指向本地 HEAD，无需推送");
      done();
      return result;
    }
    done(`origin/main → ${result.sha.slice(0, 7)}`);
    return result;
  } catch (err) {
    die(
      "线上核对已通过，但源码未推送到 GitHub",
      `${err.message}\n  本地提交已保留；修复后重跑 npm run release，产物未变时只会补推，不会重复部署`,
    );
  }
}

function deployTargets() {
  const targets = [];
  if (!ONLY || ONLY === "home") {
    targets.push({ name: "home", label: "首页 watch-party.sceneee.xyz", config: "site/wrangler.home.toml" });
  }
  if (!ONLY || ONLY === "guide") {
    targets.push({ name: "guide", label: "教程页 watch-party-guide", config: "site/wrangler.toml" });
  }
  return targets;
}

async function deployOne(wrangler, target) {
  const args = [...wrangler.prefix, "deploy", "--config", target.config];
  if (DRY_RUN) args.push("--dry-run");
  const started = Date.now();
  const result = await runAsync(wrangler.cmd, args, { env: cleanEnv() });
  const ms = Date.now() - started;
  if (result.code !== 0) {
    die(`${target.name} 部署失败`, result.out.trim().split("\n").slice(-20).join("\n"));
  }
  const versionId = (result.out.match(/Current Version ID:\s*([0-9a-f-]+)/i) || [])[1] || "";
  const uploaded = (result.out.match(/Uploaded\s+(\d+)\s+new assets?/i) || [])[1];
  return {
    ...target,
    ms,
    versionId,
    uploaded,
    dry: DRY_RUN,
  };
}

async function stageDeployPages(artifacts) {
  const targets = deployTargets();
  if (!targets.length) return { pages: [] };

  step(DRY_RUN ? "预演两个静态页（--dry-run）" : "部署两个静态页");
  const wrangler = resolveWrangler();
  note(`wrangler: ${wrangler.label}`);

  let pages;
  if (SERIAL || targets.length === 1) {
    pages = [];
    for (const target of targets) pages.push(await deployOne(wrangler, target));
  } else {
    pages = await Promise.all(targets.map((t) => deployOne(wrangler, t)));
  }

  for (const page of pages) {
    note(
      `${page.name.padEnd(5)} ${dim(`${(page.ms / 1000).toFixed(1)}s`)} ` +
        (page.dry ? dim("dry-run") : `Version ${page.versionId || "?"}`) +
        (page.uploaded ? dim(` · ${page.uploaded} 个新资源`) : "")
    );
  }
  if (!DRY_RUN && pages.some((p) => !p.versionId)) {
    die("部署成功但没有 Version ID，无法确认到底发了哪一版");
  }
  done();
  return { pages, version: version };
}

function shouldSyncBackend() {
  if (ONLY && ONLY !== "backend") return false;
  if (ONLY === "backend" || flag("backend")) return true;
  // Default: sync only when the backend fingerprint moved since the last one
  // that actually went out.
  const stamp = readStamp(STAMP_BACKEND, null);
  const now = backendFingerprint();
  return !stamp || stamp.digest !== now.digest;
}

function makeTarball() {
  const file = join(process.env.TEMP || homedir(), `watch-party-${process.pid}.tgz`);
  tempFiles.push(file);
  const excludes = [
    "node_modules",
    "server/node_modules",
    ".git",
    "site/dist",
    "server/data",
    ".workbuddy",
    ".comate",
    ".wrangler",
    "worker/.wrangler",
    "HANDOFF.md",
    "site/config.json",
    "worker/wrangler.toml",
    "site/wrangler.toml",
    "site/wrangler.home.toml",
    ".wrangler-run",
  ].map((p) => `--exclude=./${p}`);
  run("tar", [...excludes, "-czf", file, "."]);
  return file;
}

async function stageBackend() {
  step(DRY_RUN ? "预演自建服务器（--dry-run）" : "同步自建服务器");
  const local = backendFingerprint();
  note(`后端指纹 ${short(local.digest)}（${local.count} 个文件）`);

  if (DRY_RUN) {
    note(dim("--dry-run：不打包、不上传、不重启"));
    done();
    return { synced: false, digest: local.digest };
  }

  // 1. Database backup first: the restart is the only irreversible step here.
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");
  const backup = remoteScript(
    "wp-backup",
    `sudo cp -a ${SSH_DB} "${SSH_DB}.bak-${stamp}" && sudo ls -l "${SSH_DB}.bak-${stamp}"`
  );
  note(`数据库备份 ${dim(`${SSH_DB}.bak-${stamp}`)}`);

  // 2. Ship and unpack.
  const tarball = makeTarball();
  const bytes = statSync(tarball).size;
  const remoteTar = `/tmp/watch-party-${process.pid}.tgz`;
  const copy = runQuiet("scp", [
    "-i",
    requireKey(),
    "-o",
    "StrictHostKeyChecking=no",
    "-o",
    "LogLevel=ERROR",
    tarball,
    `${SSH_USER}@${SSH_HOST}:${remoteTar}`,
  ]);
  if (copy.code !== 0) die("scp 上传失败", copy.out.trim());
  note(`上传 ${kb(bytes)}`);

  // 3. Extract, restart, and prove the service came back.
  const deploy = ssh(
    `sudo tar -xzf ${remoteTar} -C ${SSH_APP} && ` +
      `sudo chown -R root:root ${SSH_APP} && ` +
      `sudo systemctl restart ${SSH_SERVICE} && ` +
      `sleep 1 && systemctl is-active ${SSH_SERVICE} && ` +
      `rm -f ${remoteTar}`
  );
  const active = deploy.trim().split("\n").pop();
  if (active !== "active") die(`服务没有回到 active（得到 ${active}）`, deploy.trim().slice(-400));

  // 4. The files on disk must be the files we built, byte for byte.
  const remoteDigest = remoteBackendDigest();
  if (remoteDigest !== local.digest) {
    die("服务器上的后端文件与本地不一致", `本地 ${local.digest}\n  远端 ${remoteDigest}`);
  }

  writeStamp(STAMP_BACKEND, { digest: local.digest, at: new Date().toISOString(), version });
  done(`重启完成 · ${active} · 指纹一致`);
  return { synced: true, digest: local.digest, backup };
}

function remoteBackendDigest() {
  const dirs = BACKEND_DIRS.join(" ");
  const out = ssh(
    `cd ${SSH_APP} && find ${dirs} -type f | sort | xargs sha256sum | sha256sum | cut -d' ' -f1`
  );
  return out.trim();
}

// Verification runs on the server: this laptop's path to the CDN stalls around
// 65 KB no matter how long the timeout is, while the same pull from the server
// finishes in about a second.
async function stageVerify(artifacts) {
  if (DRY_RUN) {
    step("核对线上");
    note(dim("--dry-run：跳过"));
    done();
    return { verified: false };
  }

  step("核对线上（从生产服务器拉取）");
  // Fetch in parallel: each request busts the CDN cache, so they cannot be
  // served from the edge and the serial version spent ~4s per address.
  const urls = PAGES.map((p) => p.url);
  const list = urls.map((u, i) => `U${i}='${u}'`).join("\n");
  const body = `
UA='Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
${list}
D=$(mktemp -d)
for i in $(seq 0 ${urls.length - 1}); do
  eval "url=\\$U$i"
  (
    code=$(curl -sL --max-time 40 -A "$UA" -o "$D/$i.bin" -w '%{http_code}' "$url?cb=$(date +%s%N)" || echo 000)
    if [ "$code" != "200" ]; then
      echo "FAIL $code $url" > "$D/$i.out"
    else
      printf 'OK %s %s %s\\n' "$url" "$(wc -c < "$D/$i.bin" | tr -d ' ')" "$(sha256sum "$D/$i.bin" | cut -c1-16)" > "$D/$i.out"
    fi
  ) &
done
wait
for i in $(seq 0 ${urls.length - 1}); do cat "$D/$i.out"; done
rm -rf "$D"
`;
  const out = remoteScript("wp-verify", body);

  const remote = new Map();
  for (const line of out.trim().split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts[0] === "OK") remote.set(parts[1], { bytes: Number(parts[2]), sha: parts[3] });
    else if (parts[0] === "FAIL") remote.set(parts[2], { error: parts[1] });
  }

  let failures = 0;
  for (const page of PAGES) {
    const localBuf = readFileSync(page.file);
    const want = { bytes: localBuf.length, sha: short(sha256(localBuf)) };
    const got = remote.get(page.url);
    if (!got) {
      note(bad(`?    ${page.url} 没有返回结果`));
      failures += 1;
      continue;
    }
    if (got.error) {
      note(bad(`HTTP ${got.error}  ${page.url}`));
      failures += 1;
      continue;
    }
    if (got.bytes === want.bytes && got.sha === want.sha) {
      note(ok(`✓ ${String(want.bytes).padStart(7)} ${want.sha}  ${page.url}`));
    } else {
      note(
        bad(
          `✗ ${page.url} 期望 ${want.bytes}/${want.sha}，实际 ${got.bytes}/${got.sha}`
        )
      );
      failures += 1;
    }
  }

  if (failures) {
    die(`${failures} 个地址与 site/dist 不一致`, "CDN 可能还没刷新；稍后重跑 --verify-only 再看");
  }

  // Prove the live script really is the version we claim.
  const liveScript = remote.get(`${homeUrl}/watch-party.user.js`);
  if (liveScript) {
    note(dim(`线上脚本 ${kb(liveScript.bytes)} · v${version}`));
  }
  done(`${PAGES.length} 个地址逐字节一致`);
  return { verified: true };
}

function stageSummary(artifacts, pages, backend) {
  const total = timings.reduce((sum, t) => sum + t.ms, 0);
  process.stdout.write(`\n${paint("1", "发布汇总")}\n`);
  process.stdout.write(`  版本     ${version}\n`);
  process.stdout.write(`  脚本     ${artifacts.bytes} 字节 · ${short(artifacts.sha)}\n`);
  for (const page of pages || []) {
    process.stdout.write(
      `  ${page.name.padEnd(7)} ${page.dry ? "dry-run" : `Version ${page.versionId}`}\n`
    );
  }
  if (backend) {
    process.stdout.write(
      `  后端     ${backend.synced ? "已同步并重启" : DRY_RUN ? "dry-run 未同步" : "无改动"}` +
        ` · ${short(backend.digest)}\n`
    );
  }
  process.stdout.write(`\n  ${dim(timings.map((t) => `${t.label} ${(t.ms / 1000).toFixed(1)}s`).join(" · "))}\n`);
  process.stdout.write(`  ${dim(`合计 ${(total / 1000).toFixed(1)}s`)}\n`);

  if (!DRY_RUN) {
    writeStamp(STAMP_VERSION, {
      version,
      sha: artifacts.sha,
      bytes: artifacts.bytes,
      pages: (pages || []).map((p) => ({ name: p.name, versionId: p.versionId })),
      at: new Date().toISOString(),
    });
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  if (VERIFY_ONLY) {
    const distScript = join(DIST, "home", "watch-party.user.js");
    if (!existsSync(distScript)) die("site/dist 不存在", "先跑 node scripts/release.mjs（或 npm run site:build）");
    const buf = readFileSync(distScript);
    await stageVerify({ bytes: buf.length, sha: sha256(buf) });
    stageSummary({ bytes: buf.length, sha: sha256(buf) }, [], null);
    return;
  }

  process.stdout.write(`${paint("1", `发布 v${version}`)}${DRY_RUN ? warn(" — dry-run，不会碰线上") : ""}\n`);

  const artifacts = await stageBuild();
  await stageTest();
  const changed = await stageGuard(artifacts);

  if (DRY_RUN) {
    step("Git 同步");
    note("--dry-run：不提交、不推送、不部署");
    done();
    return;
  }
  if (!changed) {
    // Artifact is already live (or a previous run deployed and recorded its
    // stamp, then failed to push). Commit source-only changes (docs, tests,
    // tooling) and push whatever is pending, without redeploying.
    stageGitCommit({ release: false });
    stageGitPush();
    return;
  }

  stageGitCommit();
  const { pages } = await stageDeployPages(artifacts);

  let backend = null;
  if (shouldSyncBackend()) backend = await stageBackend();
  else {
    step("自建服务器");
    note("后端源码指纹未变，跳过");
    done();
  }

  await stageVerify(artifacts);
  stageSummary(artifacts, pages, backend);

  if (!DRY_RUN) {
    const pushed = stageGitPush();
    process.stdout.write(
      `\n${ok("发布完成。")}源码已在 GitHub（${pushed.sha.slice(0, 7)}），油猴会在下次检查更新时升到 v${version}，` +
        `或让用户去 ${homeUrl} 重装。\n`
    );
  }
}

main()
  .catch((err) => {
    die(err && err.message ? err.message : String(err));
  })
  .finally(() => cleanupTemp());
