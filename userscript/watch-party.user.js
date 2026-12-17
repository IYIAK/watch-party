// ==UserScript==
// @name         一起看 · 视频同步
// @namespace    https://github.com/IYIAK/watch-party
// @version      2.3.16
// @description  安静地和朋友同步播放进度，并可选择跟随房主。
// @author       IYIAK
// @match        *://*/*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @grant        GM_registerMenuCommand
// @grant        GM_unregisterMenuCommand
// @grant        GM_addStyle
// @grant        GM_addValueChangeListener
// @grant        GM_xmlhttpRequest
// @grant        GM_setClipboard
// @connect      your-worker.example.workers.dev
// @connect      your-site.example.com
// @connect      127.0.0.1
// @icon         {{HOME_URL}}/favicon.svg
// Where a manager should look for updates: the site that publishes this script
// (the build replaces this placeholder with the real host, so the repository
// never carries the deployment address). Bump @version on every published change
// or managers will see the same version and skip it.
// @updateURL    https://your-site.example.com/watch-party.user.js
// @downloadURL  https://your-site.example.com/watch-party.user.js
// @run-at       document-idle
// @noframes     false
// ==/UserScript==

(function () {
  "use strict";

  // Diagnostics go to the console *and* into a small on-disk ring buffer. The
  // console copy is for whoever has devtools open right now; the ring buffer is
  // for the bug nobody can reproduce on demand — the user reproduces it days
  // later, presses one menu item, and we get the whole story. The sink is
  // installed further down (after `storage` exists); until then this is just the
  // console line it always was.
  let diagnosticSink = null;

  function diagnostic(...args) {
    const rendered = args.map((value) => {
      if (value === undefined) return "undefined";
      if (value === null || typeof value !== "object") return value;
      try { return JSON.stringify(value); } catch { return String(value); }
    });
    console.info("[一起看][诊断]", ...rendered);
    if (diagnosticSink) {
      // Logging must never be able to break the page it is describing.
      try { diagnosticSink(args); } catch { /* ignore */ }
    }
  }

  // Browsers refuse `play()` for reasons that have nothing to do with us — most
  // often "this tab never had a gesture", which is the normal state of a member's
  // background tab. The rejection used to be swallowed, so "成员一直是暂停的"
  // looked exactly like "我们根本没叫它播". Log it once per distinct reason, and
  // let `syncEngine` turn the one case a user can act on into a visible hint.
  let lastPlayBlocked = "";
  let playBlockedHandler = null;
  function notePlayBlocked(err) {
    const name = (err && err.name) || "unknown";
    const message = (err && err.message) || "";
    const key = name + "|" + message;
    if (key !== lastPlayBlocked) {
      lastPlayBlocked = key;
      diagnostic("播放指令被浏览器拒绝", { name, message });
    }
    if (playBlockedHandler) playBlockedHandler(name, message);
  }

  // ---------------------------------------------------------------------------
  // Config (tunable constants near the top, per design)
  // ---------------------------------------------------------------------------
  const CONFIG = {
    // Two URLs so a local Worker can be used during development.
    // `site/build.mjs` substitutes the published copy with the real backend URL,
    // so the repository itself never carries anyone's deployment address. The
    // value is a *full* URL — scheme and port included — because a self-hosted
    // backend is addressed as http://<ip>:<port>.
    workerUrlLocal: "http://127.0.0.1:8787",
    workerUrlRemote: "{{API_URL}}",
    useLocalWorker: false,

    reportIntervalMs: 3000,
    // Playback speed. A member used to be left at 1× while the host ran 1.5×,
    // so the host pulled ahead half a second per second and the drift check
    // yanked the member back every few seconds. Matching the rate removes the
    // cause instead of correcting the symptom — the alignment stops firing at
    // all, which is what "not jumping" looks like.
    followRate: true,
    // The rate is written straight to <video>.playbackRate, so the player's own
    // rate-change event fires and cannot tell ours from the user's by origin.
    // A window after our own write is how we recognise it (same idea as
    // manualSeekGraceMs).
    rateApplyGraceMs: 1200,
    // A member who deliberately picks another speed gets to keep it for a while,
    // then the host's rate wins again. Without this the panel and the user's own
    // choice fight each other once per poll.
    rateFollowProtectionMs: 8000,
    // Below this the two speeds are the same speed; B站 exposes 0.5/0.75/1/1.25/
    // 1.5/1.75/2, and comparing floats needs a floor of its own.
    rateMatchTolerance: 0.01,
    // Alone in the room there is nobody to keep in sync, so the heartbeat drops
    // to this. Someone joining forces an immediate report (see fetchNow), so the
    // slow beat costs nothing in freshness.
    reportIntervalSoloMs: 30000,
    // Polling is adaptive: only a follower that can actually be pulled
    // somewhere polls fast, everyone else stays cheap (see nextFetchDelayMs).
    fetchIntervalIdleMs: 5000, // in a room but neither host nor following
    fetchIntervalActiveMs: 1500, // following a host: notice play/pause quickly
    // The host's poll is how it notices a member stalling, a member's seek
    // request, a new joiner and its own panel refresh. Under the old free tier
    // this was 5s to save requests; on a self-hosted box a request costs nothing,
    // so it can match the follower rate.
    fetchIntervalHostMs: 1500,
    // Alone in the room the only thing that can change is somebody joining, so
    // this is slower than the host rate but still quick enough to see them appear.
    fetchIntervalSoloMs: 4000,
    // Long polling: the server holds the GET open and answers the moment the room
    // changes, so a member learns about a pause in one round trip instead of
    // waiting for the next tick. Members only — the host's own view is fed by its
    // own fetches, so holding its request starves its panel and heartbeat.
    useLongPoll: true,
    longPollSeconds: 20, // how long the server is asked to hold
    longPollTimeoutMs: 26000, // client cap; must exceed longPollSeconds
    longPollRestartMs: 150, // floor between two held requests, guards a hot loop
    driftThresholdSec: 2,
    resumeAlignSec: 1,
    reportAgeMaxSec: 20, // cap on extrapolation, guards against bad timestamps
    // How far a follow target may be extrapolated past the host's last report.
    // A host that stopped playing without saying so (a player swap, a stall the
    // client has not noticed yet) would otherwise be extrapolated 10-20s ahead and
    // dragged the member forward. Reports arrive every 3s, so a fresh answer is
    // never clipped by this.
    followExtrapolateMaxSec: 3.5,
    // The label threshold is NOT the follow threshold, and conflating the two was
    // a real bug: reports are `reportIntervalMs` (3s) apart, so
    // `followExtrapolateMaxSec` (3.5s) leaves 0.5s of margin against one slow
    // round-trip. Every slightly late heartbeat therefore flipped the panel to
    // 「未同步」 for a host who was playing normally. 3 report periods, so a single
    // lost or throttled report stays quiet.
    playbackLabelStaleMs: 10000,
    // A row that still claims a player but has not refreshed its position for a
    // whole minute is debris: the tab that published it is gone and nobody wrote
    // anything on the way out. Without this the panel keeps a closed tab's last
    // position alive and calls it 「延迟」 forever — it can never reach 「未同步」,
    // because that needs `adapter === "no-video"` and a closed tab writes nothing.
    // 60s, not 90s: the presence window is 90s, so this must land before 「已离线」.
    playbackIdleFallbackMs: 60000,
    // How stale the syncing tab's lock has to be before a passive tab starts
    // asking whether it is still open. Its heartbeat rewrites `at` every
    // `lockHeartbeatMs` (3s) while it lives, so ten seconds means "a few beats
    // missed" — long enough not to wake up over one throttled background tick,
    // short enough to feel immediate. Waiting for `ownerStaleMs` (3 min) here
    // would reproduce exactly the delay this probe exists to remove.
    ownerProbeStaleMs: 10000,
    // How long to wait for the owner to answer. Same-origin BroadcastChannel
    // delivery is sub-millisecond; this is slack for a busy main thread.
    ownerProbeTimeoutMs: 1200,
    manualSeekProtectionMs: 10000, // a member's own drag is not overridden for this long
    manualSeekGraceMs: 600, // a seeked event this soon after ours is ours, not the user's
    // A seek into a part of the video that is not buffered can take seconds to
    // land. Inside this window the event is recognised by *where it landed*
    // instead of by how long it took — the time window alone misread slow seeks
    // as a user drag and froze following for the whole protection period.
    manualSeekMaxWaitMs: 5000,
    manualSeekMatchSec: 1, // how close the landed position must be to count as ours
    seekRequestTtlMs: 20000, // how long a "please jump us here" request stays meaningful
    seekRequestMatchSec: 1, // the host counts as "accepted" when this close to the request
    seekRequestMinDriftSec: 5, // smaller drags are not worth the host's attention
    seekDebounceMs: 400, // let the user preview a few positions before publishing the last one
    stallMs: 2500, // not paused, but the position has not moved for this long
    stallStartupGraceMs: 1500, // allow a player a moment to resume before calling it stalled
    stallSampleMs: 1000, // how often we check our own playback for a stall
    stallAdvanceSec: 0.25, // position movement that counts as "still playing"
    stallFreshSec: 10, // a stall signal older than this is ignored (tab may be gone)
    // Which tab is allowed to report. The user picks it explicitly with
    // 「同步当前视频」; nothing ever takes the job automatically. The old design
    // tried to infer "is another tab still alive" from probes and heartbeats,
    // which cannot work: Chrome throttles hidden tabs to about one timer per
    // minute, so a perfectly healthy background tab looks dead.
    ownerKey: "watch-party-sync-owner-v1",
    lockHeartbeatMs: 3000, // how often the owner stamps its record (local writes only)
    ownerStaleMs: 180000, // 3 min: generous, because hidden-tab timers are throttled
    // How long a loading tab waits to hear whether another live tab already holds
    // its tab id (see syncOwner.confirmTabIdentity). A same-origin broadcast round
    // trip is ~1ms; this only has to cover a busy tab.
    tabProbeMs: 120,
    // How long the first real request waits for the transport race to settle.
    // Bounded on purpose: the winner is whichever answers first, so this is only
    // ever as slow as the faster of the two probes.
    transportWaitMs: 1500,
    requestTimeoutMs: 15000,
    // One-shot handoff for 「跳转到一起看的视频」: the tab we open for the shared
    // video is the one the user meant, so it may take over. A plain new tab never
    // matches it and stays passive.
    handoffKey: "watch-party-handoff-v1",
    handoffSessionKey: "watch-party-handoff-session-v1",
    autoNavigationKey: "watch-party-auto-navigation-v1",
    handoffTtlMs: 60000,
    mismatchSteadyPolls: 2, // polls that must agree before the mismatch UI changes
    // 5s was too short to read a two-line sentence at the top of a video page
    // while also deciding whether to click it — several of these bubbles ask for
    // exactly that ("点一下这个标签页", "你和大家不在同一个视频"). Long enough to
    // read twice, short enough that it is gone before it feels like a wall.
    toastMs: 9000, // how long a bubble stays before it hides itself
    hostJumpFreshMs: 8000, // a "the host jumped" notice older than this is ignored
    // One window, not two. How long somebody may go without a single word —
    // neither a playback report nor a presence ping — before they stop counting as
    // present. The roster says 「已离线」 at this point and the follower stops
    // following at this same point, because they are one question: "we have heard
    // nothing for this long". Two numbers here is what once let the panel call
    // somebody offline while the follower was still following them.
    //
    // 90s, not 60s. A hidden, paused tab has its timers throttled to at most one
    // call a minute, so 60 would leave no margin at all — the observer already
    // sees that minute plus ~0.5s of transit plus up to 1.5s until the next panel
    // refresh, so ~62s before the absence can even be rendered. 90 gives that
    // worst case close to 50% headroom, which absorbs one callback the browser
    // dropped. Not longer: nothing is deleted on the server for being quiet (only
    // an explicit leave or a 移除 does that), so a late verdict buys no extra
    // protection — it only mirrors an unchanged `paused` flag for longer while
    // the panel is visibly wrong.
    presenceWindowMs: 90000,
    // Presence heartbeat for tabs that are not driving the player. Must be well
    // under `presenceWindowMs` so somebody idly watching the panel is not
    // declared offline.
    pingIntervalMs: 10000,
    // Minimum spacing between automatic "our row is gone, re-register it"
    // attempts. A host pressing 「移除」 is deliberate, so the very next report
    // should recover the row instead of surfacing 「参与者不存在」; but a server
    // that keeps refusing must not be retried on every heartbeat.
    participantRecoveryCooldownMs: 120000,
    // Minimum spacing between "this host credential is refused, claim a new one"
    // attempts made by the presence heartbeat. The ping itself runs every 10s; a
    // room that keeps answering 409 (somebody else is still hosting) must not be
    // asked on every beat, but the retry has to stay well inside
    // `presenceWindowMs` or the row is called offline before the fix lands.
    hostClaimCooldownMs: 20000,
    // How long the panel waits after the pointer leaves it before sliding away.
    // Fixed at three seconds on purpose: one number, one behaviour. While the
    // pointer is over the panel the countdown does not run at all — reading the
    // roster or the settings must never race a timer.
    panelAutoCollapseMs: 3000,
    // How many requests in a row have to fail before the panel says the network
    // is in trouble. One dropped poll is routine — a tab waking from sleep, a
    // laptop moving between Wi-Fi and a hotspot, a request losing a race with
    // `visibilitychange` — and a warning for each of those is noise the user
    // learns to ignore. Three in a row is the first count that means something:
    // the host reports every 3s and polls at a similar rate, so it is reached in
    // roughly 6–9s, and a member who is following polls every 1.5s.
    transportFailureThreshold: 3,
    // While the outage lasts, repeat the warning this often instead of saying it
    // once and going quiet. A message that fires only at the start of a
    // ten-minute outage is invisible to whoever comes back to the screen later.
    transportRepeatNoticeMs: 60000,
    // The black box. A console line dies with its tab, and the bug we keep
    // hearing about ("成员侧偶尔多开一个标签页") is exactly the kind nobody can
    // reproduce on demand, so the last few hundred diagnostic lines are kept in
    // the userscript manager's storage — the one channel that spans tabs and
    // origins. 300 entries is roughly 60–90 KB: enough for several minutes of a
    // real session, small enough to read.
    diagnosticKey: "watch-party-diag-v1",
    diagnosticLimit: 300,
    // One jump at a time, across every tab. Two member tabs both decide the host
    // changed video; without a shared claim each one navigates and the user sees
    // "跳了，而且后台那个也跳了". The window is short on purpose — it only has to
    // cover the gap between "I decided" and "the navigation started".
    navClaimKey: "watch-party-nav-claim-v1",
    navClaimTtlMs: 10000,

    storageKey: "watch-party-state-v1",
    settingsKey: "watch-party-settings-v1",
    // A room id that will never exist: the warm-up request is a cheap 404 that
    // still does the expensive part (connect to the edge, reach the Worker).
    warmupRoomId: "WARMUP"
  };

  // The build replaces these placeholders in the published copy. Keeping them
  // here means a repository checkout never contains the deployment address.
  const SCRIPT_VERSION = "{{VERSION}}";
  const SCRIPT_UPDATE_URL = "https://your-site.example.com/watch-party.user.js";
  const SCRIPT_HOME_URL = "{{HOME_URL}}";
  const SCRIPT_GUIDE_URL = "{{GUIDE_URL}}";
  const SCRIPT_CHANGELOG_URL = "{{CHANGELOG_URL}}";

  function workerBaseUrl() {
    return CONFIG.useLocalWorker ? CONFIG.workerUrlLocal : CONFIG.workerUrlRemote;
  }

  // A plain-http backend is unreachable from an https page: the browser blocks
  // the request as mixed content before it ever leaves. GM_xmlhttpRequest is a
  // privileged request and is not subject to that rule, so on such a backend it
  // is the only usable channel — probing `fetch` too would just add a doomed
  // request to every page load.
  function fetchBlockedByMixedContent() {
    return location.protocol === "https:" && /^http:\/\//i.test(workerBaseUrl());
  }

  // Frames forward video state to the top window via postMessage instead of
  // running the full UI. The top window owns the room, sync, and panel.
  const IS_TOP = window.top === window.self;

  // ===========================================================================
  // Module: storage shims (Tampermonkey GM_* with graceful fallback)
  // ===========================================================================
  const storage = (() => {
    const hasGM = typeof GM_getValue === "function" && typeof GM_setValue === "function";
    function get(key, fallback) {
      try {
        if (hasGM) {
          const raw = GM_getValue(key, null);
          return raw == null ? fallback : JSON.parse(raw);
        }
        const raw = localStorage.getItem(key);
        return raw == null ? fallback : JSON.parse(raw);
      } catch {
        return fallback;
      }
    }
    function set(key, value) {
      const raw = JSON.stringify(value);
      try {
        if (hasGM) GM_setValue(key, raw);
        else localStorage.setItem(key, raw);
      } catch {
        /* ignore quota / privacy-mode errors */
      }
    }
    function del(key) {
      try {
        if (hasGM && typeof GM_deleteValue === "function") GM_deleteValue(key);
        else localStorage.removeItem(key);
      } catch {
        /* ignore */
      }
    }
    return { get, set, del, shared: hasGM };
  })();

  // Copy text to the clipboard, module level so *both* the panel and the manager
  // menu can use it. It used to live inside the panel's closure only, and the
  // menu callback referenced it from outside — which threw ReferenceError inside
  // a callback the manager swallows, so "复制诊断日志" silently did nothing.
  //
  // Three channels, most privileged first: the manager's clipboard API works
  // without a user gesture and regardless of document focus, `navigator.clipboard`
  // is the browser's own way but needs a live gesture in some builds, and the
  // textarea trick is the last resort (deprecated, and unreliable in newer
  // Chromium). Returns how it went so callers can tell the user the truth.
  function copyText(text) {
    const value = String(text == null ? "" : text);
    if (!value) return { ok: false, method: "empty" };
    try {
      if (typeof GM_setClipboard === "function") {
        GM_setClipboard(value, "text");
        return { ok: true, method: "gm" };
      }
    } catch {
      /* fall through to the next channel */
    }
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        navigator.clipboard.writeText(value).catch(() => {});
        return { ok: true, method: "async" };
      }
    } catch {
      /* fall through */
    }
    try {
      const area = document.createElement("textarea");
      area.value = value;
      area.setAttribute("readonly", "");
      area.style.cssText = "position:fixed;left:-9999px;top:0";
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand("copy");
      area.remove();
      return { ok: Boolean(ok), method: "exec" };
    } catch {
      return { ok: false, method: "exec" };
    }
  }

  // A readable local filename for an exported diagnostic trace:
  // watch-party-diag-YYYYMMDD-HHmmss.txt (local time, so it matches the clock
  // in the panel and sorts chronologically in a downloads folder).
  function diagnosticFileName(when = new Date()) {
    const pad = (n) => String(n).padStart(2, "0");
    const d = when instanceof Date && !Number.isNaN(when.getTime()) ? when : new Date();
    return `watch-party-diag-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(
      d.getHours()
    )}${pad(d.getMinutes())}${pad(d.getSeconds())}.txt`;
  }

  // Entries are stored as UTC ISO strings (stable across time zones and ready for
  // `new Date()`), but the exported file is read by a person sitting in local time
  // next to a filename that is already local. Rendering the raw ISO text truncated
  // the Z without converting, so in UTC+8 every line looked eight hours earlier
  // (and, around midnight, one day earlier) than the export filename.
  function formatLocalTimestamp(value) {
    const d = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(d.getTime())) {
      return String(value == null ? "" : value).replace("T", " ").replace("Z", "");
    }
    const pad = (n, width = 2) => String(n).padStart(width, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(
      d.getHours()
    )}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
  }

  // Save text as a file the user can hand to a developer. Unlike copyText this
  // never touches the clipboard: a diagnostic trace is a file attachment, not a
  // snippet to paste. Module level (like copyText) so tests can execute it
  // without booting the panel, and it returns how it went so the caller can
  // tell the user the truth.
  function downloadTextFile(text, filename) {
    const value = String(text == null ? "" : text);
    if (!value) return { ok: false, method: "empty" };
    try {
      const blob = new Blob([value], { type: "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = String(filename || "download.txt");
      anchor.style.display = "none";
      (document.body || document.documentElement).appendChild(anchor);
      anchor.click();
      anchor.remove();
      // Give the browser a moment to start the download before the URL dies.
      setTimeout(() => {
        try {
          URL.revokeObjectURL(url);
        } catch {
          /* ignore */
        }
      }, 1000);
      return { ok: true, method: "blob" };
    } catch {
      return { ok: false, method: "blob" };
    }
  }

  // ===========================================================================
  // Module: diagLog (the black box)
  // ===========================================================================
  // A ring buffer of diagnostics, mirrored into the userscript manager's storage
  // so it survives the tab that produced it. This exists because the interesting
  // bugs are the ones we cannot reproduce: "偶尔多开一个标签页" happens once in
  // a few dozen navigations, in a tab nobody is watching with devtools open.
  // Every entry says which tab wrote it, whether that tab was visible, and how
  // many copies of the panel were mounted at the time — that last one is the
  // question we cannot answer any other way.
  const diagLog = (() => {
    const pending = [];
    let dirty = false;
    let flushTimer = null;
    // Filled in once `syncOwner` exists; a diagnostic written before then simply
    // carries empty ids instead of failing.
    let identity = () => ({ tab: "", inst: "" });

    function trim(list) {
      while (list.length > CONFIG.diagnosticLimit) list.shift();
      return list;
    }

    function readStored() {
      const out = [];
      try {
        const stored = storage.get(CONFIG.diagnosticKey, []);
        if (!Array.isArray(stored)) return out;
        for (const entry of stored) {
          if (entry && typeof entry === "object" && typeof entry.msg === "string") {
            out.push(entry);
          }
        }
      } catch {
        /* a corrupt buffer must not stop the page from starting */
      }
      return trim(out);
    }

    function mergedEntries() {
      return trim(readStored().concat(pending));
    }

    function mountedCopies() {
      try {
        return document.querySelectorAll("#wp-root").length;
      } catch {
        return -1;
      }
    }

    function record(args) {
      const [first, ...rest] = args;
      let ids = { tab: "", inst: "" };
      try { ids = identity() || ids; } catch { /* ignore */ }
      let data = null;
      if (rest.length === 1) data = rest[0];
      else if (rest.length > 1) data = rest;
      pending.push({
        t: new Date().toISOString(),
        tab: String(ids.tab || ""),
        inst: String(ids.inst || ""),
        vis: (() => { try { return document.visibilityState; } catch { return "?"; } })(),
        url: (() => { try { return location.href; } catch { return ""; } })(),
        copies: mountedCopies(),
        msg: String(first == null ? "" : first),
        data
      });
      trim(pending);
      dirty = true;
      requestFlush();
    }

    function flush() {
      if (!dirty) return;
      dirty = false;
      try {
        const merged = mergedEntries();
        storage.set(CONFIG.diagnosticKey, merged);
        pending.length = 0;
      } catch {
        /* quota / privacy mode: the console copy is still there */
      }
    }

    function requestFlush() {
      if (flushTimer) return;
      flushTimer = setTimeout(() => {
        flushTimer = null;
        flush();
      }, 1000);
      // A background tab can have its timers stretched to a minute. That is fine
      // for a periodic write, but the page must not go away mid-second without
      // the last lines landing on disk, so those two moments flush at once.
      if (!requestFlush.installed) {
        requestFlush.installed = true;
        const flushNow = () => { try { flush(); } catch { /* ignore */ } };
        try { window.addEventListener("pagehide", flushNow); } catch { /* ignore */ }
        try {
          document.addEventListener("visibilitychange", () => {
            if (document.visibilityState === "hidden") flushNow();
          });
        } catch { /* ignore */ }
      }
    }

    function text() {
      return mergedEntries().map((entry) => {
        const stamp = formatLocalTimestamp(entry.t);
        const who = `${entry.tab || "?"}/${entry.inst || "?"}`;
        const data = entry.data == null ? "" : " " + (() => {
          try { return JSON.stringify(entry.data); } catch { return String(entry.data); }
        })();
        return `[${stamp}] ${who} vis=${entry.vis || "?"} copies=${entry.copies} ${entry.msg}${data}`;
      }).join("\n");
    }

    function clear() {
      pending.length = 0;
      dirty = false;
      try {
        storage.set(CONFIG.diagnosticKey, []);
      } catch {
        /* ignore */
      }
    }

    return {
      record,
      text,
      clear,
      flush,
      count: () => mergedEntries().length,
      setIdentity(fn) {
        if (typeof fn === "function") identity = fn;
      }
    };
  })();

  diagnosticSink = (args) => diagLog.record(args);

  // ===========================================================================
  // Module: settings
  // ===========================================================================
  const settings = (() => {
    const defaults = {
      autoFollowProgress: true,
      followPlayPause: true,
      displayMode: "pill", // quiet | pill | pinned
      displayName: "",
      seekRequestAutoAccept: false, // host: accept member drags without asking
      forceSync: false, // member: follow the host even on a different video page
      showFloatingBall: true,
      floatingHintShown: false,
      autoOpenHostVideo: true,
      allowedSites: []
    };
    let current = { ...defaults, ...storage.get(CONFIG.settingsKey, {}) };

    return {
      get: () => ({ ...current }),
      update(patch) {
        current = { ...current, ...patch };
        storage.set(CONFIG.settingsKey, current);
        return { ...current };
      }
    };
  })();

  // ===========================================================================
  // Module: siteMatch (which domains are allowed for automatic activation)
  // ---------------------------------------------------------------------------
  // The script installs with `@match *://*/*`. It stays quiet until a video is
  // detected or the user explicitly chooses 「开始一起看」. Users can block
  // domains where they never want automatic activation.
  // ===========================================================================
  const siteMatch = (() => {
    function normalizeHost(host) {
      return String(host || "")
        .trim()
        .toLowerCase()
        .replace(/:\d+$/, "")
        .replace(/\.+$/, "");
    }

    // A blocked entry covers itself and every subdomain of it.
    function entryMatches(host, entry) {
      const h = normalizeHost(host);
      const e = normalizeHost(entry);
      if (!h || !e) return false;
      return h === e || h.endsWith("." + e);
    }

    function allowedSites() {
      const cfg = settings.get();
      const list = Array.isArray(cfg.allowedSites) ? cfg.allowedSites : [];
      return list.map(normalizeHost).filter(Boolean);
    }

    function currentHost() {
      return normalizeHost(location.hostname);
    }
    function isBlocked(host) {
      const h = normalizeHost(host || currentHost());
      const list = allowedSites();
      return list.length > 0 && !list.some((entry) => entryMatches(h, entry));
    }
    function block(entry) {
      const e = normalizeHost(entry);
      if (!e || allowedSites().some((entry) => entryMatches(e, entry))) return false;
      settings.update({ allowedSites: [...allowedSites(), e] });
      return true;
    }
    function unblock(entry) {
      const e = normalizeHost(entry);
      const list = allowedSites();
      const next = list.filter((h) => h !== e);
      if (next.length === list.length) return false;
      settings.update({ allowedSites: next });
      return true;
    }
    function referrerHost() {
      try {
        return document.referrer ? normalizeHost(new URL(document.referrer).hostname) : "";
      } catch {
        return "";
      }
    }
    function listAll() {
      return { allowed: allowedSites() };
    }

    return {
      normalizeHost,
      entryMatches,
      listAll,
      currentHost,
      isBlocked,
      block,
      unblock,
      // A frame only forwards video state when it belongs to a matched site —
      // its own host, or the page that embedded it. Unrelated pages therefore
      // stay quiet inside their iframes too.
      frameShouldReport() {
        if (!isBlocked(currentHost())) return true;
        const ref = referrerHost();
        return Boolean(ref && !isBlocked(ref));
      }
    };
  })();

  // Two ages, because they answer two different questions — and conflating them
  // is what broke both.
  //
  //   playbackAgeSec  — how old the reported *playback* is. Read from the
  //                     `sampledAt` the report itself carries, so a presence ping
  //                     can never make an old position look fresh.
  //   presenceAgeSec   — how long since we heard *anything* from this row. Read
  //                     from `updatedAt`, which both reports and pings refresh.
  //
  // The old single function preferred `sampledAt` for both, so somebody who
  // reported playback once and then only sent heartbeats still aged from that one
  // report and was eventually declared offline while their tab was wide open.
  //
  // Deliberately NOT capped by any window: the callers compare the result against
  // a window, and clamping it to that same window first turned 「远超」 into
  // 「恰好等于」, which made the offline verdict unreachable. Extrapolation caps
  // its own arithmetic where it needs to.
  //
  // Both are measured on server timestamps only — `serverTime` and `updatedAt`
  // both come from the Worker, so a client clock minutes off can never leak in.
  // Anything unparseable falls back to 0, i.e. "fresh", which is also the safe
  // direction: it disables extrapolation instead of producing a wild guess.
  function playbackAgeSec(roomState, participant) {
    const serverNow = Date.parse((roomState && roomState.serverTime) || "");
    const sampledAt = Date.parse((participant && participant.state && participant.state.sampledAt) || "");
    if (!Number.isFinite(serverNow) || !Number.isFinite(sampledAt)) return 0;
    const age = (serverNow - sampledAt) / 1000;
    return age > 0 ? age : 0;
  }

  function presenceAgeSec(roomState, participant) {
    const serverNow = Date.parse((roomState && roomState.serverTime) || "");
    const reportedAt = Date.parse((participant && participant.updatedAt) || "");
    if (!Number.isFinite(serverNow) || !Number.isFinite(reportedAt)) return 0;
    const age = (serverNow - reportedAt) / 1000;
    return age > 0 ? age : 0;
  }

  function responseTransitSec(roomState) {
    const rtt = Number(roomState && roomState.__clientRttMs);
    return Number.isFinite(rtt) && rtt > 0 ? Math.min(rtt / 2000, CONFIG.reportAgeMaxSec) : 0;
  }

  // ===========================================================================
  // Module: roomStore (local participant identity + room membership)
  // ===========================================================================
  const roomStore = (() => {
    const lastKey = "watch-party-last-room-v1";
    const leaveEventKey = "watch-party-room-leave-v1";
    const leaveSender = Math.random().toString(36).slice(2) + Date.now().toString(36);
    const leaveListeners = new Set();
    const leaveChannel = typeof BroadcastChannel === "function"
      ? new BroadcastChannel("watch-party-room-events-v1")
      : null;
    let state = storage.get(CONFIG.storageKey, null); // includes participantToken/recoveryToken

    function dispatchLeave(value) {
      if (!value || value.sender === leaveSender) return;
      for (const listener of leaveListeners) {
        try { listener(value); } catch { /* one tab must not stop the others */ }
      }
    }
    if (leaveChannel) {
      try {
        leaveChannel.addEventListener("message", (event) => dispatchLeave(event.data));
      } catch { /* BroadcastChannel is optional */ }
    }
    if (typeof GM_addValueChangeListener === "function") {
      try {
        // Another tab (any origin) saved a different role, token or room record.
        // Do not filter on the manager's `remote` flag for the same reason as
        // syncOwner below: some managers report a cross-origin write with
        // remote=false. Re-read the shared value instead of trusting the callback
        // payload so a delayed echo of our own earlier write cannot win.
        GM_addValueChangeListener(CONFIG.storageKey, () => {
          try {
            const parsed = storage.get(CONFIG.storageKey, null);
            state = parsed && typeof parsed === "object" ? { ...parsed } : null;
          } catch { /* ignore */ }
        });
      } catch { /* manager listener is optional */ }
      try {
        GM_addValueChangeListener(leaveEventKey, (_name, _old, value) => {
          try { dispatchLeave(typeof value === "string" ? JSON.parse(value) : value); } catch { /* ignore */ }
        });
      } catch { /* manager listener is optional */ }
    }

    return {
      get: () => (state ? { ...state } : null),
      inRoom: () => Boolean(state && state.roomId && state.participantId),
      save(next) {
        state = next ? { ...next } : null;
        if (state) { storage.set(CONFIG.storageKey, state); storage.set(lastKey, state); }
        else storage.del(CONFIG.storageKey);
        return state ? { ...state } : null;
      },
      clear() {
        state = null;
        storage.del(CONFIG.storageKey);
      },
      announceLeave(roomId, participantId) {
        if (!roomId || !participantId) return;
        const event = { type: "room-left", roomId, participantId, sender: leaveSender, at: Date.now() };
        try { leaveChannel && leaveChannel.postMessage(event); } catch { /* ignore */ }
        try { storage.set(leaveEventKey, event); } catch { /* ignore */ }
      },
      onLeave(listener) {
        if (typeof listener !== "function") return () => {};
        leaveListeners.add(listener);
        return () => leaveListeners.delete(listener);
      },
      last: () => storage.get(lastKey, null),
      clearLast() {
        storage.del(lastKey);
      },
    };
  })();

  // ===========================================================================
  // Module: apiClient
  // ===========================================================================
  const apiClient = (() => {
    let lastWarnAt = 0;
    let warned = false;
    let serverClockOffsetMs = null;
    // One console line per failure burst: when sync goes unavailable, this is the
    // only place that shows *why* (blocked by CSP, refused by the manager, DNS,
    // timeout, HTTP status — plus which transport was used and how long it took).
    function warn(detail, url) {
      warned = true;
      const now = Date.now();
      if (now - lastWarnAt < 5000) return;
      lastWarnAt = now;
      try {
        console.warn("[一起看] 同步请求失败:", detail, "→", url);
      } catch {
        /* ignore */
      }
    }

    function networkError(url, reason, silent) {
      if (!silent) warn(reason || "network", url);
      const error = new Error("sync-unavailable");
      error.kind = "network";
      return error;
    }

    function noteServerTime(serverTime, startedAt, receivedAt) {
      const serverMs = Date.parse(serverTime || "");
      if (!Number.isFinite(serverMs)) return;
      const start = Number.isFinite(startedAt) ? startedAt : Date.now();
      const end = Number.isFinite(receivedAt) ? receivedAt : Date.now();
      serverClockOffsetMs = serverMs - (start + end) / 2;
    }

    function serverTimestamp() {
      if (!Number.isFinite(serverClockOffsetMs)) return null;
      return new Date(Date.now() + serverClockOffsetMs).toISOString();
    }

    function gmRequest(url, init, timeoutMs) {
      return new Promise((resolve, reject) => {
        GM_xmlhttpRequest({
          method: init.method,
          url,
          headers: init.headers,
          data: init.body,
          timeout: timeoutMs || CONFIG.requestTimeoutMs,
          onload: (r) =>
            resolve({ ok: r.status >= 200 && r.status < 300, status: r.status, text: r.responseText || "" }),
          onerror: () => reject(new Error("onerror")),
          ontimeout: () => reject(new Error("timeout"))
        });
      });
    }

    // ---- transport selection -------------------------------------------------
    // Chrome gives the *page* a warm connection pool and Happy Eyeballs. A
    // userscript manager's own HTTP stack gets neither, so on a flaky route
    // GM_xmlhttpRequest can spend a minute on an unreachable address while the
    // very same URL opens instantly from the address bar. So both paths are
    // tried once and the first one that answers wins — a working `fetch` is
    // adopted within a few hundred ms even if the manager's stack hangs.
    let transport = typeof GM_xmlhttpRequest === "function" ? "gm" : "fetch";
    let transportSettled = false;
    // Consecutive failures per transport. The preference only moves after two in
    // a row, so a single flaky request cannot cost us the fast path.
    const failStreak = { gm: 0, fetch: 0 };
    // Callers waiting for the race to pick a transport (see transportReady).
    let settleWaiters = [];

    // Resolves once the race has chosen, or after `capMs` — whichever comes first.
    // Without this the first requests of a page went out on the default transport,
    // and when the manager's stack is slow (seconds per request) that made creating
    // or joining a room feel broken. The cap means a dead probe can never hold a
    // request up.
    function transportReady(capMs) {
      if (transportSettled) return Promise.resolve();
      return new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          resolve();
        };
        settleWaiters.push(finish);
        setTimeout(finish, capMs);
      });
    }

    function measureTransports() {
      if (transportSettled || typeof GM_xmlhttpRequest !== "function") return;
      // No race to run: `fetch` cannot reach a plain-http backend from an https
      // page, so the answer is already known.
      if (fetchBlockedByMixedContent()) {
        transportSettled = true;
        transport = "gm";
        const waiters = settleWaiters;
        settleWaiters = [];
        for (const wake of waiters) wake();
        return;
      }
      const url = workerBaseUrl() + `/rooms/${CONFIG.warmupRoomId}/state`;
      // Probe with the *exact shape of real traffic* — a JSON POST. A plain GET is
      // not representative: a page's Content-Security-Policy or a blocking
      // extension can let a simple GET through and still reject a preflighted POST,
      // which would make this race pick a transport that then fails on every
      // report. The room id cannot exist, so the 404 it gets costs nothing.
      const init = {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}"
      };
      const settle = (name, ms, ok) => {
        if (!ok || transportSettled) return;
        transportSettled = true;
        transport = name;
        try {
          // Fact only: the other one may simply have been slower, not broken.
          console.info(
            `[一起看] 通道测速：${name === "fetch" ? "fetch" : "GM_xmlhttpRequest"} 先通（${ms}ms），采用它`
          );
        } catch {
          /* ignore */
        }
        // Let any request that is waiting for this decision go ahead.
        for (const wake of settleWaiters) wake();
        settleWaiters = [];
      };
      const a = Date.now();
      gmRequest(url, init).then(
        () => settle("gm", Date.now() - a, true),
        () => settle("gm", Date.now() - a, false)
      );
      const b = Date.now();
      fetch(url, init).then(
        () => settle("fetch", Date.now() - b, true),
        () => settle("fetch", Date.now() - b, false)
      );
    }

    async function fetchRequest(url, init, timeoutMs) {
      const controller = typeof AbortController === "function" ? new AbortController() : null;
      const timer = controller
        ? setTimeout(() => controller.abort(), timeoutMs || CONFIG.requestTimeoutMs)
        : null;
      try {
        const raw = await fetch(url, controller ? { ...init, signal: controller.signal } : init);
        return { ok: raw.ok, status: raw.status, text: await raw.text() };
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    async function request(method, path, body, opts) {
      const silent = Boolean(opts && opts.silent);
      const timeoutMs = (opts && opts.timeoutMs) || CONFIG.requestTimeoutMs;
      const started = Date.now();
      const query = opts && opts.query;
      const url =
        workerBaseUrl() + path + (query ? "?" + new URLSearchParams(query).toString() : "");
      const init = { method, headers: {} };
      if (body !== undefined) {
        init.headers["Content-Type"] = "application/json";
        init.body = JSON.stringify(body);
      }
      // Give the race a moment to pick a transport before the first real request
      // goes out. Without this the first requests of a page ran on the default
      // (the manager's stack), and when that is slow — seconds per request on some
      // setups — creating or joining a room felt broken even though the fast path
      // was available. Bounded, so a dead probe cannot hold the request up.
      // The last-gasp report opts out: the page is already going away and the
      // manager's stack is the transport it wants anyway.
      if (!(opts && opts.preferGm)) await transportReady(CONFIG.transportWaitMs);
      // Try the chosen transport first, then the other one. Between them one
      // works on essentially any site: `fetch` rides the page's own (fast, warm)
      // connection pool but is governed by the site's `connect-src` CSP, while
      // the manager's stack ignores CSP but can sit for a minute on a dead
      // address. A transport has to fail twice in a row before the preference
      // moves, so one transient hiccup does not give up the fast path.
      const gmAvailable = typeof GM_xmlhttpRequest === "function";
      // `preferGm` is for the one request that is sent while the page is being
      // torn down: `fetch` has to finish its CORS preflight before it even starts,
      // and nothing that slow survives a closing tab, whereas the manager's stack
      // hands the request to another process immediately.
      const gmFirst = transport === "gm" || Boolean(opts && opts.preferGm);
      const order = (gmFirst || !gmAvailable ? ["gm", "fetch"] : ["fetch", "gm"]).filter(
        (t) => t !== "fetch" || !fetchBlockedByMixedContent()
      );
      let res = null;
      let used = transport;
      let lastFail = null;
      for (const t of order) {
        if (t === "gm" && !gmAvailable) continue;
        const t0 = Date.now();
        try {
          if (t === "gm") {
            res = await gmRequest(url, init, timeoutMs);
          } else {
            res = await fetchRequest(url, init, timeoutMs);
          }
          used = t;
          failStreak[t] = 0;
          break;
        } catch (err) {
          res = null;
          lastFail = { t, ms: Date.now() - t0, err };
          failStreak[t] = (failStreak[t] || 0) + 1;
        }
      }
      if (!res) {
        const other = used === "gm" ? "fetch" : "gm";
        if (failStreak[used] >= 2 && (other !== "gm" || gmAvailable)) transport = other;
        const detail = lastFail
          ? `${lastFail.t === "gm" ? "GM_xmlhttpRequest" : "fetch"} 失败（${lastFail.ms}ms: ${
              (lastFail.err && lastFail.err.message) || lastFail.err
            }）`
          : "没有可用的请求通道";
        throw networkError(url, detail, silent);
      }
      // Only a *real* fallback is worth a line: the preferred transport of this very
      // request failed and another one covered it. The preference can also move for
      // reasons that have nothing to do with this request — the transport race
      // settling late, or two earlier failures — and reporting that as "X failed"
      // was simply wrong (it claimed a failure that never happened, and blamed the
      // transport that actually worked).
      if (lastFail && lastFail.t === transport && used !== transport) {
        if (!silent) {
          const name = (t) => (t === "gm" ? "GM_xmlhttpRequest" : "fetch");
          warn(
            `${name(lastFail.t)} 失败（${lastFail.ms}ms，${(lastFail.err && lastFail.err.name) || "Error"}: ${
              (lastFail.err && lastFail.err.message) || lastFail.err
            }），本次改用 ${name(used)}`,
            url
          );
        }
      }
      // Move the preference once a transport has failed twice in a row (this
      // request may have been the second), so the next one starts on the winner.
      if (used !== transport && failStreak[transport] >= 2) transport = used;
      // A slow request is the whole story behind "creating a room takes ten
      // seconds", and it is invisible otherwise: the request succeeds, just late.
      // A held long poll is supposed to be slow, so it never logs here.
      const elapsed = Date.now() - started;
      const heldByServer = Boolean(opts && opts.longPoll);
      if (elapsed > 1500 && !heldByServer) {
        const label = (opts && opts.tag) || `${method} ${path}`;
        try {
          console.info(`[一起看] ${label} 用了 ${elapsed}ms（${used === "gm" ? "GM_xmlhttpRequest" : "fetch"}）`);
        } catch {
          /* ignore */
        }
      }
      let data = {};
      try {
        data = res.text ? JSON.parse(res.text) : {};
      } catch {
        data = {};
      }
      if (!res.ok) {
        const error = new Error(data.error || `HTTP ${res.status}`);
        error.kind = "http";
        error.status = res.status;
        if (!silent) warn(`HTTP ${res.status} ${data.error || ""}`.trim(), url);
        throw error;
      }
      if (warned) {
        warned = false;
        try {
          console.info("[一起看] 同步已恢复:", url);
        } catch {
          /* ignore */
        }
      }
      return data;
    }

    return {
      createRoom: (displayName) => request("POST", "/rooms", { displayName }),
      joinRoom: (roomId, displayName) =>
        request("POST", `/rooms/${encodeURIComponent(roomId)}/join`, { displayName }),
      resumeRoom: (roomId, recoveryToken) =>
        request("POST", `/rooms/${encodeURIComponent(roomId)}/resume`, { recoveryToken }),
      transferHost: (roomId, hostToken, targetParticipantId) =>
        request("POST", `/rooms/${encodeURIComponent(roomId)}/transfer`, { hostToken, targetParticipantId }),
      claimHost: (roomId, participantId, participantToken) =>
        request("POST", `/rooms/${encodeURIComponent(roomId)}/claim-host`, { participantId, participantToken }),
      // Presence only. Unlike reportState this must never carry playback state:
      // all tabs of one person share a single participant row, so a background
      // tab doing a normal report would overwrite the position its syncing
      // sibling just published.
      ping: (roomId, participantId, hostToken, participantToken) =>
        request(
          "POST",
          `/rooms/${encodeURIComponent(roomId)}/ping`,
          { participantId, ...(hostToken ? { hostToken } : {}), ...(participantToken ? { participantToken } : {}) },
          { silent: true }
        ),
      // Host-only: delete a participant row that has already gone. The id travels
      // in the path because the caller is the host, not that participant — the
      // server would otherwise have no way to tell which row is meant.
      removeParticipant: (roomId, participantId, hostToken) =>
        request(
          "POST",
          `/rooms/${encodeURIComponent(roomId)}/participants/${encodeURIComponent(participantId)}/remove`,
          { hostToken }
        ),
      // Tell the server we are gone, so coming back does not leave an "offline
      // ghost" of ourselves in the roster. Best effort: leaving must not depend on
      // the network, and the server also drops long-silent participants anyway.
      leaveRoom: (roomId, participantId, hostToken, participantToken) =>
        request(
          "POST",
          `/rooms/${encodeURIComponent(roomId)}/leave`,
          { participantId, ...(hostToken ? { hostToken } : {}), ...(participantToken ? { participantToken } : {}) },
          { silent: true }
        ),
      // `opts` carries `silent` and a shorter timeout for the last-gasp report
      // that a closing tab sends (see announceIdle).
      reportState: (roomId, payload, opts) =>
        request("POST", `/rooms/${encodeURIComponent(roomId)}/state`, payload, opts),
      // `opts` carries the long-poll query (wait/v/p) and its longer timeout.
      fetchState: (roomId, opts) =>
        request("GET", `/rooms/${encodeURIComponent(roomId)}/state`, undefined, opts),
      noteServerTime,
      serverTimestamp,
      // Fire-and-forget: measures both transports and warms the winner, so the
      // user's first click does not pay for a cold connection.
      warmup: () => {
        measureTransports();
      }
    };
  })();

  // ===========================================================================
  // Module: versionChecker
  // Checks the published userscript header without blocking room startup.
  // ===========================================================================
  const versionChecker = (() => {
    const CACHE_KEY = "watch-party-version-check-v1";
    function today() {
      const now = new Date();
      return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    }

    function versionParts(value) {
      const match = String(value || "").trim().replace(/^v/i, "").match(/^\d+(?:\.\d+){0,3}/);
      return match ? match[0].split(".").map((part) => Number(part)) : null;
    }

    function compareVersions(a, b) {
      const left = versionParts(a);
      const right = versionParts(b);
      if (!left || !right) return 0;
      for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
        const delta = (left[i] || 0) - (right[i] || 0);
        if (delta) return delta > 0 ? 1 : -1;
      }
      return 0;
    }

    function readPublishedText(url) {
      const requestUrl = `${url}${url.includes("?") ? "&" : "?"}check=${encodeURIComponent(SCRIPT_VERSION)}`;
      if (typeof GM_xmlhttpRequest === "function") {
        return new Promise((resolve, reject) => {
          GM_xmlhttpRequest({
            method: "GET",
            url: requestUrl,
            timeout: CONFIG.requestTimeoutMs,
            onload: (response) => {
              if (response.status >= 200 && response.status < 300) resolve(response.responseText || "");
              else reject(new Error(`HTTP ${response.status}`));
            },
            onerror: () => reject(new Error("network")),
            ontimeout: () => reject(new Error("timeout"))
          });
        });
      }

      const controller = typeof AbortController === "function" ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), CONFIG.requestTimeoutMs) : null;
      return fetch(requestUrl, {
        cache: "no-store",
        ...(controller ? { signal: controller.signal } : {})
      })
        .then((response) => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          return response.text();
        })
        .finally(() => {
          if (timer) clearTimeout(timer);
        });
    }

    async function check(force = false) {
      const current = versionParts(SCRIPT_VERSION) ? SCRIPT_VERSION : "";
      if (!current) return null;

      const cached = storage.get(CACHE_KEY, null);
      if (
        !force &&
        cached &&
        cached.current === current &&
        cached.date === today()
      ) {
        return cached.latest && compareVersions(cached.latest, current) > 0
          ? { current, latest: cached.latest, url: SCRIPT_UPDATE_URL }
          : null;
      }

      try {
        const text = await readPublishedText(SCRIPT_UPDATE_URL);
        const match = text.match(/^\/\/\s*@version\s+(\S+)/m);
        const latest = match && match[1] ? match[1] : "";
        storage.set(CACHE_KEY, { current, latest, date: today() });
        return latest && compareVersions(latest, current) > 0
          ? { current, latest, url: SCRIPT_UPDATE_URL }
          : null;
      } catch {
        // Version checking is advisory. A failed check must never affect sync.
        return null;
      }
    }

    return { check, current: () => SCRIPT_VERSION };
  })();

  // ===========================================================================
  // Module: videoIdentity
  // Decides whether two participants are watching the "same video", using URL
  // normalization first and a duration+title fingerprint as a fallback.
  // computeVideoKey returns either a stable "real" key (e.g. bili:BV...) or a
  // "feat:" fallback key when no reliable URL identity can be derived.
  // ===========================================================================
  const videoIdentity = (() => {
    function biliKey(href) {
      const bv = href.match(/BV[0-9A-Za-z]+/);
      if (bv) {
        const part = href.match(/[?&]p=(\d+)/);
        return `bili:${bv[0]}${part ? "#p" + part[1] : ""}`;
      }
      const ep = href.match(/\/play\/(ep\d+)/) || href.match(/[?&](?:ep_id|epid)=(\d+)/);
      if (ep) return `bili:ep${String(ep[1]).replace(/^ep/, "")}`;
      const ss = href.match(/\/play\/(ss\d+)/);
      if (ss) return `bili:${ss[1]}`;
      return "";
    }

    // Normalize host+pathname for generic sites (drop query/hash + trailing /).
    // Returns "" for hostless URLs (about:blank, blob:, file:) so callers fall
    // back to the duration+title fingerprint instead of a meaningless key.
    function genericKey(href) {
      try {
        const u = new URL(href);
        if (!u.hostname) return "";
        const path = u.pathname.replace(/\/+$/, "");
        return `url:${u.hostname}${path}`;
      } catch {
        return "";
      }
    }

    function featKey(state) {
      const dur = state && Number.isFinite(state.duration) ? Math.round(state.duration) : 0;
      const title = (state && state.title ? state.title : "").slice(0, 40);
      if (!dur && !title) return "";
      return `feat:${dur}:${title}`;
    }

    function computeVideoKey(href, state) {
      const h = String(href || "");
      let key = "";
      if (/bilibili\.com/.test(h)) key = biliKey(h);
      if (!key) key = genericKey(h);
      if (!key) key = featKey(state);
      return key;
    }

    function isFeatKey(key) {
      return typeof key === "string" && key.startsWith("feat:");
    }

    // Both sides carry a URL-derived key, so the answer cannot flap and needs no
    // debounce. Anything else falls back to the duration+title fingerprint, which
    // is built from metadata that can still be arriving.
    function reliableComparison(localState, hostState) {
      const lk = localState && localState.videoKey;
      const hk = hostState && hostState.videoKey;
      return Boolean(lk && hk && !isFeatKey(lk) && !isFeatKey(hk));
    }

    // Compare local vs host. Returns true when we believe it's the same video,
    // and intentionally errs toward true when host info is insufficient so we
    // never wrongly stop following.
    function isSameVideo(localState, hostState) {
      if (!hostState) return true;
      const localKey = localState && localState.videoKey;
      const hostKey = hostState.videoKey;
      if (!hostKey) return true; // host gave us nothing to compare against

      if (reliableComparison(localState, hostState)) {
        return localKey === hostKey;
      }

      // Fallback: duration (±2s) + exact title.
      const ld = localState && Number.isFinite(localState.duration) ? localState.duration : null;
      const hd = Number.isFinite(hostState.duration) ? hostState.duration : null;
      if (ld == null || hd == null) return true;
      const sameDur = Math.abs(ld - hd) <= 2;
      const sameTitle = (localState.title || "") === (hostState.title || "");
      return sameDur && sameTitle;
    }

    return { computeVideoKey, isSameVideo, isFeatKey, reliableComparison };
  })();

  // ===========================================================================
  // Module: syncOwner (which browser tab is allowed to report for the room)
  // ---------------------------------------------------------------------------
  // Deliberately dumb: the *user* picks the syncing tab with 「同步当前视频」, and
  // nothing ever takes the job automatically. The previous design tried to infer
  // "is another tab still alive" from probes and heartbeats, which cannot work —
  // Chrome throttles hidden tabs to roughly one timer per minute (and freezes
  // them entirely), so a perfectly healthy background tab looks dead and a second
  // tab starts reporting too. That is what made several tabs sync at once and
  // what made the room's video flap between them.
  //
  // The ownership record lives in the userscript manager's storage, because that
  // is the only channel shared by tabs on *different* sites. The per-tab id lives
  // in sessionStorage: a reload keeps it (so F5 goes on syncing, as asked), while
  // a newly opened tab gets a fresh one and therefore never inherits the job.
  // ===========================================================================
  const syncOwner = (() => {
    const KEY = CONFIG.ownerKey;
    const TAB_KEY = "watch-party-tab-id";

    function newId() {
      return Math.random().toString(36).slice(2) + Date.now().toString(36);
    }

    function newEpoch() {
      // A monotonic-enough generation lets the server reject an old request that
      // was sent by the previous syncing tab but arrived after a handoff.
      return Date.now() * 1000 + Math.floor(Math.random() * 1000);
    }

    // Same page ignoring query/hash: the jump handoff records a URL and the new
    // tab compares it with whatever it ended up loading.
    function samePage(a, b) {
      try {
        const x = new URL(a);
        const y = new URL(b);
        if (/bilibili\.com$/i.test(x.hostname) && /bilibili\.com$/i.test(y.hostname)) {
          const xKey = videoIdentity.computeVideoKey(x.href, {});
          const yKey = videoIdentity.computeVideoKey(y.href, {});
          if (xKey && yKey) return xKey === yKey;
        }
        // Bilibili may add or remove the trailing slash during a navigation.
        // It is the same video page, so do not reject the handoff for that
        // harmless URL spelling difference.
        const path = (value) => value.replace(/\/{2,}/g, "/").replace(/\/$/, "") || "/";
        return x.origin === y.origin && path(x.pathname) === path(y.pathname);
      } catch {
        return false;
      }
    }

    let tabId = "";
    // A duplicated tab copies sessionStorage and therefore copies tabId, but it
    // cannot copy this in-memory instance token. The owner record uses both so a
    // duplicate can never silently become a second syncing tab.
    const instanceId = newId();
    try {
      tabId = sessionStorage.getItem(TAB_KEY) || "";
    } catch {
      /* sessionStorage can be unavailable; a per-load id is then used */
    }
    if (!tabId) {
      tabId = newId();
      try {
        sessionStorage.setItem(TAB_KEY, tabId);
      } catch {
        /* ignore */
      }
    }

    // ---- is this tab really the one that was chosen? -------------------------
    // A duplicated tab ("duplicate tab", a same-origin ctrl+click, window.open from
    // a page) inherits a *copy* of sessionStorage, so it would believe it is the tab
    // the user picked — and then two tabs report for the room, which is exactly the
    // mess this whole module exists to prevent. Ask whether a live tab already holds
    // this id: if one answers, this page is a copy, and it takes a fresh id, which
    // also makes it passive.
    const CHANNEL = "watch-party-tabs-v1";
    // One key per question, so answers cannot collide: the asker writes nothing
    // but reads this key, the owner writes it. Shared through the userscript
    // manager, which is the only channel that spans *different* sites — a
    // BroadcastChannel never leaves its origin, and a room routinely has one tab
    // on www.bilibili.com and another on space.bilibili.com.
    const PROBE_ANSWER_KEY = "watch-party-probe-v1-";
    // The question itself goes into one mailbox key: the asker overwrites it and
    // the owning tab hears the write through the manager's change event. One key
    // rather than one per probe keeps the listener count at one.
    const PROBE_ASK_KEY = "watch-party-probe-ask-v1";
    const channel = typeof BroadcastChannel === "function" ? new BroadcastChannel(CHANNEL) : null;
    let settled = false; // done asking, so it is safe to answer other tabs
    let leaving = false; // unloading: must not answer, or our own reload looks like a copy
    let onDuplicate = null;
    let ownerLeavingHandler = null;
    // Probes waiting for an answer to "is the recorded owner tab still there?".
    // A closed tab cannot answer; see probeOwner.
    const probeWaiters = new Map();

    if (channel) {
      try {
        channel.addEventListener("message", (ev) => {
          const msg = ev.data;
          if (!msg) return;
          // A tab that was driving the player is unloading. Its own last-ditch
          // report can be lost (the page is already being torn down), so any other
          // tab of the same person may deliver the same message on its behalf:
          // they share one participant row and one set of credentials, and this
          // channel only spans one origin anyway.
          if (msg.type === "owner-leaving") {
            if (ownerLeavingHandler) ownerLeavingHandler(msg);
            return;
          }
          // "Is the tab that claims this room still alive?" — asked by a tab that
          // is *not* syncing, when the server's record still looks like somebody
          // is. A closed tab cannot answer, which is the whole point: its last-gasp
          // report may have been lost, and the server would otherwise keep its last
          // position alive until the fallback timer expires.
          if (msg.type === "who-owns") {
            if (!msg.roomId || leaving) return;
            if (!ownsRecordedInstance(msg.roomId)) return;
            try {
              channel.postMessage({
                type: "still-here",
                roomId: msg.roomId,
                probeId: msg.probeId,
                tabId,
                instanceId,
                epoch: epochOf(msg.roomId)
              });
            } catch {
              /* ignore */
            }
            return;
          }
          if (msg.type === "still-here") {
            if (!msg.probeId) return;
            const waiter = probeWaiters.get(msg.probeId);
            if (waiter) waiter(msg);
            return;
          }
          if (msg.tabId !== tabId) return;
          if (msg.type === "who-has") {
            // Only a settled, still-loaded tab may answer: one that is itself still
            // asking has not taken this id for real, and one that is unloading would
            // make its own reload look like a duplicate.
            const room = roomStore.get();
            if ((settled || ownsRecordedInstance(room && room.roomId)) && !leaving) {
              channel.postMessage({ type: "have", tabId, instanceId });
            }
          } else if (msg.type === "have" && msg.instanceId !== instanceId && onDuplicate) {
            onDuplicate();
          }
        });
      } catch {
        /* ignore */
      }
    }

    // Resolves true when the id is really ours (a reload), false when another live
    // tab already holds it (we are a copy, and our id has been replaced).
    function confirmTabIdentity(timeoutMs) {
      if (settled || !channel) {
        settled = true;
        return Promise.resolve(true);
      }
      return new Promise((resolve) => {
        let done = false;
        const finish = (mine) => {
          if (done) return;
          done = true;
          onDuplicate = null;
          settled = true;
          resolve(mine);
        };
        onDuplicate = () => {
          if (done) return;
          tabId = newId();
          try {
            sessionStorage.setItem(TAB_KEY, tabId);
          } catch {
            /* ignore */
          }
          finish(false);
        };
        try {
          channel.postMessage({ type: "who-has", tabId });
        } catch {
          /* ignore */
        }
        setTimeout(() => finish(true), timeoutMs);
      });
    }

    window.addEventListener("pagehide", (ev) => {
      // Parked in the back/forward cache: still alive, keep answering. Leaving for
      // real: stop, so a reload of this very tab is not mistaken for a copy.
      if (ev && ev.persisted) return;
      leaving = true;
    });
    window.addEventListener("pageshow", (ev) => {
      if (ev && ev.persisted) leaving = false;
    });

    let heartbeatTimer = null;
    let onChanged = () => {};

    function read() {
      const rec = storage.get(KEY, null);
      return rec && typeof rec === "object" ? rec : null;
    }
    function write(rec) {
      storage.set(KEY, rec);
    }
    function ownerOf(roomId) {
      const rec = read();
      if (!rec || rec.roomId !== roomId) return null;
      return rec.ownerTabId || null;
    }
    function isOwner(roomId) {
      const rec = read();
      if (!roomId || !rec || rec.roomId !== roomId || rec.ownerTabId !== tabId) return false;
      // The stable tab id lets a reload re-confirm ownership. The in-memory
      // instance check below is used for heartbeats and release operations.
      return true;
    }
    function ownsRecordedInstance(roomId) {
      const rec = read();
      if (!roomId || !rec || rec.roomId !== roomId || rec.ownerTabId !== tabId) return false;
      return !rec.ownerInstanceId || rec.ownerInstanceId === instanceId;
    }
    function epochOf(roomId) {
      const rec = read();
      return rec && rec.roomId === roomId && Number.isFinite(Number(rec.epoch)) ? Number(rec.epoch) : 0;
    }

    // The same question also arrives through the shared mailbox when the asker is
    // on another site. Answering is cheap and idempotent: the asker only reads its
    // own answer key and deletes it when it stops waiting. The mailbox holds a few
    // questions at once (two passive tabs can ask in the same second), and each of
    // them has its own answer key.
    const answeredProbes = new Set();
    function answerProbe(mailbox) {
      const list = Array.isArray(mailbox) ? mailbox : mailbox ? [mailbox] : [];
      if (leaving) return;
      for (const question of list) {
        if (!question || !question.roomId || !question.probeId) continue;
        if (answeredProbes.has(question.probeId)) continue;
        if (!ownsRecordedInstance(question.roomId)) continue;
        answeredProbes.add(question.probeId);
        try {
          storage.set(PROBE_ANSWER_KEY + question.probeId, {
            roomId: question.roomId,
            epoch: epochOf(question.roomId),
            instanceId
          });
        } catch {
          /* ignore */
        }
      }
      // Old answers are useless: the asker deletes its own key when it stops
      // waiting, and this set only needs to cover questions in flight.
      if (answeredProbes.size > 32) answeredProbes.clear();
    }

    // Stamp the record so other tabs can tell "the owner is still around" from
    // "the owner was closed". Purely informational: it never claims anything, and
    // the threshold that reads it is deliberately generous (see ownerStaleMs).
    function startHeartbeat(roomId) {
      stopHeartbeat();
      const bump = () => {
        const rec = read();
        // Only our own record: another tab may have taken over meanwhile.
        if (!rec || rec.roomId !== roomId || !ownsRecordedInstance(roomId)) {
          stopHeartbeat();
          return;
        }
        write({ ...rec, at: Date.now() });
      };
      bump();
      heartbeatTimer = setInterval(bump, CONFIG.lockHeartbeatMs);
    }
    function stopHeartbeat() {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }

    return {
      tabId,
      // The in-memory token described above. Exported so the black box can name
      // the exact tab instance that wrote a line — two entries with the same
      // `tabId` but different `instanceId` are the signature of a duplicated tab.
      instanceId,
      isOwner,
      ownerOf,
      current: read,
      ownerEpoch: epochOf,
      // See confirmTabIdentity: a duplicated tab has to notice it is a copy before
      // it may inherit anything.
      confirmTabIdentity,
      // Explicit takeover: from now on this tab reports, and every other tab
      // (any origin) sees it and stands down.
      claim(roomId) {
        write({
          roomId,
          ownerTabId: tabId,
          ownerInstanceId: instanceId,
          epoch: newEpoch(),
          at: Date.now(),
          // The tab channel only spans one origin, so a probe from another site
          // can never be answered. Recording where the owner lives is what lets a
          // passive tab tell "nobody answered" from "I asked the wrong room".
          origin: location.origin
        });
        startHeartbeat(roomId);
      },
      // Give the job up. The room id stays in the record so latecomers can tell
      // "nobody is syncing this room" from "this is somebody else's room".
      release(roomId) {
        if (roomId && ownsRecordedInstance(roomId)) {
          write({ roomId, ownerTabId: null, at: Date.now() });
        }
        stopHeartbeat();
      },
      // 「跳转到一起看的视频」: record which URL the tab we are about to open will
      // land on, then let go. Only a tab that actually lands there may take over.
      handOff(roomId, url) {
        if (roomId) write({ roomId, ownerTabId: null, at: Date.now() });
        stopHeartbeat();
        storage.set(CONFIG.handoffKey, { roomId, url, token: newId(), at: Date.now() });
      },
      takeHandoff(roomId, url) {
        const rec = storage.get(CONFIG.handoffKey, null);
        if (!rec || !rec.token || rec.roomId !== roomId || !rec.url) return false;
        if (Date.now() - (Number(rec.at) || 0) > CONFIG.handoffTtlMs) return false;
        if (!samePage(rec.url, url)) {
          diagnostic("新标签页接管失败：目标地址不匹配", { expected: rec.url, actual: url });
          return false;
        }
        diagnostic("新标签页接管成功", { roomId, expected: rec.url, actual: url });
        storage.del(CONFIG.handoffKey);
        return true;
      },
      // Announce, on the same-origin tab channel, that the tab which was driving
      // the player is going away. This is how a *live* sibling tab learns it may
      // deliver the last-gasp report on this tab's behalf: the video page may have
      // no other tab open, and the group-extensions stack on some sites (e.g. a
      // player on its own origin) cannot reach the API at all.
      announceLeaving(message) {
        if (!channel) return false;
        try {
          channel.postMessage({ ...message, type: "owner-leaving" });
          return true;
        } catch {
          return false;
        }
      },
      onOwnerLeaving(fn) {
        ownerLeavingHandler = fn;
      },
      // Ask, on the same-origin tab channel, whether the tab recorded as the owner
      // of this room is still open. Resolves `{ alive: true, epoch }` when it
      // answers, `{ alive: false }` when nobody does within `timeoutMs`.
      //
      // This is the piece the closing-tab announcement cannot cover: a page that is
      // already being torn down often fails to deliver its last-gasp report, and
      // nothing is written on the way out. A *live* tab can ask instead, and it can
      // ask repeatedly — which is why this is the dependable half of the pair.
      // Only same-origin tabs can hear it, so a room driven from another site still
      // relies on the fallback timer.
      probeOwner(roomId, timeoutMs) {
        if (!roomId) return Promise.resolve({ alive: false, unsupported: true });
        const probeId = newId();
        return new Promise((resolve) => {
          let done = false;
          let pollTimer = null;
          let listenTimer = null;
          const finish = (result) => {
            if (done) return;
            done = true;
            probeWaiters.delete(probeId);
            if (pollTimer) clearInterval(pollTimer);
            if (listenTimer) clearTimeout(listenTimer);
            // Remove the question so the owner's tab stops looking at it.
            try {
              storage.del(PROBE_ANSWER_KEY + probeId);
            } catch {
              /* ignore */
            }
            resolve(result);
          };
          probeWaiters.set(probeId, (msg) =>
            finish({ alive: true, epoch: Number(msg.epoch) || 0, instanceId: msg.instanceId })
          );
          // Same-origin tabs are reachable directly, and that is the fast path.
          if (channel) {
            try {
              channel.postMessage({ type: "who-owns", roomId, probeId });
            } catch {
              /* ignore: the shared-storage path below still works */
            }
          }
          // Another *origin* cannot hear a BroadcastChannel, so the answer also
          // travels through the extension's shared storage: the owner watches for
          // questions and writes its answer to a key named after the probe. A
          // manager that has no shared storage at all cannot cross origins either
          // way, so fall back to the channel alone.
          if (!storage.shared) {
            if (!channel) finish({ alive: false, unsupported: true });
            else setTimeout(() => finish({ alive: false }), timeoutMs);
            return;
          }
          try {
            // A mailbox holds a few questions at once: two passive tabs of the
            // same person can ask in the same second, and overwriting would leave
            // one of them unanswered — which reads exactly like a closed tab.
            const pending = storage.get(PROBE_ASK_KEY, []);
            const keep = Array.isArray(pending) ? pending.slice(-3) : [];
            keep.push({ roomId, probeId, at: Date.now() });
            storage.set(PROBE_ASK_KEY, keep);
          } catch {
            /* ignore: the channel above may still get through */
          }
          listenTimer = setTimeout(() => finish({ alive: false }), timeoutMs);
          pollTimer = setInterval(() => {
            let answer = null;
            try {
              answer = storage.get(PROBE_ANSWER_KEY + probeId, null);
            } catch {
              answer = null;
            }
            if (answer && answer.roomId === roomId) {
              finish({
                alive: true,
                epoch: Number(answer.epoch) || 0,
                instanceId: answer.instanceId
              });
            }
          }, 150);
        });
      },
      // Another tab changed the record (any origin, when the manager provides the
      // shared storage channel). Deliberately *not* filtered on the `remote` flag:
      // that flag is a manager implementation detail, and dropping the event when a
      // manager reports remote=false for a cross-origin write silently breaks the
      // stand-down (two tabs then keep syncing). Our own write can arrive here too;
      // the handler re-reads the record, so it is a no-op.
      onChange(fn) {
        onChanged = fn;
        const hasChangeEvents = typeof GM_addValueChangeListener === "function";
        if (hasChangeEvents) {
          try {
            GM_addValueChangeListener(KEY, (_name, _old, value, remote) => {
              if (!value) return;
              onChanged({ via: "gm", remote: Boolean(remote) });
            });
          } catch {
            /* ignore */
          }
          // A tab on another site cannot reach our BroadcastChannel, so it asks
          // through the shared mailbox instead. Only the recorded owner answers.
          // The value handed to the listener is the raw stored string, so re-read
          // it through `storage` rather than using it directly.
          try {
            GM_addValueChangeListener(PROBE_ASK_KEY, (_name, _old, value) => {
              if (value) answerProbe(storage.get(PROBE_ASK_KEY, null));
            });
          } catch {
            /* the poll below covers it */
          }
        }
        // Fallback for managers without the shared storage channel: same-origin
        // tabs still coordinate, cross-origin ones do not (which is why the GM
        // path is preferred).
        window.addEventListener("storage", (ev) => {
          if (ev.key === KEY) onChanged({ via: "storage" });
          if (ev.key === PROBE_ASK_KEY) answerProbe(storage.get(PROBE_ASK_KEY, null));
        });
        if (storage.shared && !hasChangeEvents) {
          // This manager has shared storage but no change events, so re-read the
          // single mailbox key on a slow beat. One key is cheap, and a question is
          // only useful for a second or two.
          setInterval(() => {
            if (!leaving) answerProbe(storage.get(PROBE_ASK_KEY, null));
          }, 1000);
        }
      },
      // True when the recorded owner has not checked in for a long time. Used
      // only to *tell* the user their sync tab may be gone — taking over stays a
      // manual decision, because a throttled (or frozen) hidden tab looks exactly
      // like a closed one.
      looksAbandoned() {
        const rec = read();
        if (!rec || !rec.ownerTabId) return false;
        return Date.now() - (Number(rec.at) || 0) > CONFIG.ownerStaleMs;
      }
    };
  })();

  // The black box names its writer from this point on. Both ids exist by now.
  diagLog.setIdentity(() => ({ tab: syncOwner.tabId, inst: syncOwner.instanceId }));

  // ===========================================================================
  // Module: navigation claim (one jump at a time, across every tab)
  // ===========================================================================
  // Two member tabs both notice "the host changed video" and both navigate. The
  // old guard lived in sessionStorage, which is per-tab storage by definition —
  // two tabs literally cannot see each other's record, so it never fired for the
  // case it was written for. What is needed is a claim every tab of every origin
  // can read, which is the userscript manager's storage.
  //
  // The claim is deliberately short-lived: it only has to cover the gap between
  // "I decided to jump" and "the navigation began". A claim that outlived that
  // would start blocking legitimate jumps the user asked for.
  const navigationClaim = (() => {
    function sameNavPage(a, b) {
      try {
        const x = new URL(a);
        const y = new URL(b);
        const path = (value) => value.replace(/\/{2,}/g, "/").replace(/\/$/, "") || "/";
        return x.origin === y.origin && path(x.pathname) === path(y.pathname);
      } catch {
        return false;
      }
    }

    // Returns { ok: true } when this tab may jump, or
    // { ok: false, reason, by } when another tab got there first.
    function claim(input) {
      const now = Date.now();
      const roomId = input && input.roomId ? String(input.roomId) : "";
      const url = input && input.url ? String(input.url) : "";
      const videoKey = input && input.videoKey ? String(input.videoKey) : "";
      let previous = null;
      try {
        previous = storage.get(CONFIG.navClaimKey, null);
      } catch {
        previous = null;
      }
      if (previous && previous.roomId === roomId && Number.isFinite(Number(previous.at))) {
        const fresh = now - Number(previous.at) < CONFIG.navClaimTtlMs;
        const sameTarget =
          (videoKey && previous.videoKey && previous.videoKey === videoKey) ||
          (url && previous.url && sameNavPage(previous.url, url));
        if (fresh && sameTarget) {
          return { ok: false, reason: "claimed-by-other", by: previous.by || "" };
        }
      }
      try {
        storage.set(CONFIG.navClaimKey, {
          roomId,
          url,
          videoKey,
          at: now,
          by: syncOwner.instanceId
        });
      } catch {
        /* storage is best effort; a failed claim must not block the jump */
      }
      return { ok: true };
    }

    // No release(): the claim is meant to outlive the tab that made it. It covers
    // the instant between "this page starts navigating" and "its siblings notice",
    // and it expires on its own a few seconds later. A release on the way out
    // would reopen exactly the window it exists to close.

    return { claim, sameNavPage };
  })();

  const videoAdapters = (() => {
    const CHANGE_EVENTS = ["play", "pause", "seeked", "ratechange", "loadedmetadata", "emptied"];

    // Pick the most likely "main" video element in this document.
    function pickMainVideo() {
      const videos = [...document.querySelectorAll("video")];
      if (!videos.length) return null;
      const scored = videos
        .map((v) => ({ v, score: scoreVideo(v) }))
        .filter((x) => x.score > -Infinity)
        .sort((a, b) => b.score - a.score);
      return scored.length ? scored[0].v : null;
    }

    function scoreVideo(v) {
      const rect = v.getBoundingClientRect();
      const visible =
        rect.width > 0 &&
        rect.height > 0 &&
        getComputedStyle(v).visibility !== "hidden" &&
        getComputedStyle(v).display !== "none";
      const area = rect.width * rect.height;
      const hasDuration = Number.isFinite(v.duration) && v.duration > 0;
      // Ignore tiny preview/ad players.
      if (area < 60 * 40 && !hasDuration) return -Infinity;
      let score = area;
      if (visible) score += 1_000_000;
      if (hasDuration) score += 500_000;
      return score;
    }

    function sourceId(v) {
      return v.currentSrc || v.src || location.pathname || "video";
    }

    // ---- Generic <video> adapter ----
    function genericVideoAdapter(name) {
      let el = null;
      let changeCb = null;
      const listeners = [];
      let lastTime = null;
      let lastAdvanceAt = Date.now();
      let startupGraceUntil = 0;
      let hasAdvancedSincePlay = false;
      // Last position we actually managed to read. Swapping episodes (`emptied`)
      // or attaching to a freshly inserted <video> reports NaN for a moment, and
      // publishing that as 0 used to overwrite the room's position and drag
      // everybody back to the start of the video.
      let lastGoodTime = null;

      function bind(video) {
        if (el === video) return;
        unbind();
        el = video;
        lastTime = null;
        lastAdvanceAt = Date.now();
        startupGraceUntil = 0;
        hasAdvancedSincePlay = Boolean(video && !video.paused);
        if (!el) return;
        for (const type of CHANGE_EVENTS) {
          // The event type lets listeners tell "the user dragged the bar" from
          // "playback started".
          const fn = (ev) => {
            if (ev && ev.type === "play") {
              // The old timestamp may come from when this element was bound,
              // which can be many seconds before the user actually pressed
              // play. Start stall detection from the real playback transition.
              lastAdvanceAt = Date.now();
              lastTime = Number.isFinite(el.currentTime) ? el.currentTime : null;
              startupGraceUntil = lastAdvanceAt + CONFIG.stallStartupGraceMs;
              hasAdvancedSincePlay = false;
            }
            if (changeCb) changeCb(ev && ev.type);
          };
          el.addEventListener(type, fn);
          listeners.push([type, fn]);
        }
      }
      function unbind() {
        if (el) {
          for (const [type, fn] of listeners) el.removeEventListener(type, fn);
        }
        listeners.length = 0;
      }

      // "Not paused, but the position stopped moving" is what a stall looks like
      // from the outside. It is measured instead of event-driven on purpose:
      // every seek also fires a `waiting` event, so a flag would cry wolf.
      function noteAdvance() {
        if (!el || !Number.isFinite(el.currentTime)) return;
        if (lastTime === null || Math.abs(el.currentTime - lastTime) >= CONFIG.stallAdvanceSec) {
          lastAdvanceAt = Date.now();
          if (!el.paused) hasAdvancedSincePlay = true;
        }
        lastTime = el.currentTime;
      }
      function isBuffering() {
        if (!el || el.paused) return false;
        if (Date.now() < startupGraceUntil) return false;
        // A player that has not advanced even once is still starting or
        // seeking. Only call it buffering after playback has actually begun
        // and then stopped moving.
        if (!hasAdvancedSincePlay) return false;
        return Date.now() - lastAdvanceAt > CONFIG.stallMs;
      }

      return {
        name: name || "generic-video",
        detect() {
          const found = pickMainVideo();
          if (found) bind(found);
          return Boolean(found);
        },
        getState() {
          if (!el || !el.isConnected) {
            const refreshed = pickMainVideo();
            if (refreshed) bind(refreshed);
          }
          if (!el) return null;
          noteAdvance();
          const now = el.currentTime;
          const known = typeof now === "number" && Number.isFinite(now);
          if (known) lastGoodTime = now;
          return {
            // `null` means "position not known yet" — never a real 0. A real 0
            // (the user seeked to the very start) is finite and passes through.
            currentTime: known ? now : lastGoodTime,
            duration: Number.isFinite(el.duration) ? el.duration : 0,
            paused: Boolean(el.paused),
            buffering: isBuffering(),
            // Playback speed. Without it a follower extrapolates at 1×, so a host
            // watching at 1.5× keeps pulling ahead and gets yanked back every few
            // seconds — and nothing about that looks like "the host is on 1.5×".
            rate: Number.isFinite(el.playbackRate) && el.playbackRate > 0 ? el.playbackRate : 1,
            url: location.href,
            title: (document.title || "").slice(0, 160),
            source: sourceId(el),
            adapter: this.name
          };
        },
        seek(time) {
          if (el && Number.isFinite(time)) {
            try {
              el.currentTime = time;
            } catch {
              /* some players block direct seeks */
            }
          }
        },
        play() {
          if (!el) {
            // Never silent: "members stay paused" has to be distinguishable from
            // "we never asked the player to start".
            diagnostic("播放指令未执行：当前没有绑定播放器");
            return;
          }
          const p = el.play();
          diagnostic("已向播放器发出播放指令", { paused: Boolean(el.paused), currentTime: el.currentTime });
          if (p && typeof p.catch === "function") {
            p.catch((err) => notePlayBlocked(err));
          }
        },
        pause() {
          if (el) el.pause();
        },
        // Playback speed, written straight to the element. Returns whether a
        // write actually happened, so the caller only arms its "that was us"
        // window when the player really changed something. B站's own menu does
        // not follow this — the panel badge is the only place it shows.
        setRate(next) {
          if (!el) return false;
          const value = Number(next);
          if (!Number.isFinite(value) || value <= 0) return false;
          if (Math.abs(el.playbackRate - value) < 0.001) return false;
          try {
            el.playbackRate = value;
            return true;
          } catch {
            /* some players reject an unsupported speed */
            return false;
          }
        },
        onChange(cb) {
          changeCb = cb;
        }
      };
    }

    // ---- Bilibili adapter: same controls, just a distinct name + selector hint.
    function bilibiliAdapter() {
      const base = genericVideoAdapter("bilibili");
      const originalDetect = base.detect.bind(base);
      base.detect = () => {
        // Prefer the main player container's video; fall back to generic pick.
        const inPlayer = document.querySelector(
          ".bpx-player-video-wrap video, #bilibiliPlayer video, .bilibili-player-video video"
        );
        if (inPlayer) {
          // Reuse generic binding by temporarily exposing it.
          base.getState(); // ensures lazy bind path is harmless
        }
        return originalDetect();
      };
      return base;
    }

    // ---- iframe handling ----
    // In a frame: forward state to top. In top: collect best frame state.
    const FRAME_MSG = "watch-party-frame-v1";

    function startFrameReporter() {
      const adapter = genericVideoAdapter("iframe-video");
      function report() {
        if (!adapter.detect()) return;
        const s = adapter.getState();
        if (!s) return;
        try {
          window.top.postMessage({ __wp: FRAME_MSG, dir: "up", state: s }, "*");
        } catch {
          /* cross-origin top — nothing we can do */
        }
      }
      // Respond to control commands from the top window.
      window.addEventListener("message", (ev) => {
        const d = ev.data;
        if (!d || d.__wp !== FRAME_MSG || d.dir !== "down") return;
        // Only the page that embeds this frame may drive it.
        if (ev.source !== window.parent) return;
        if (!adapter.detect()) return;
        if (d.cmd === "seek") adapter.seek(d.time);
        else if (d.cmd === "play") adapter.play();
        else if (d.cmd === "pause") adapter.pause();
        else if (d.cmd === "rate") adapter.setRate(d.rate);
      });
      adapter.onChange(report);
      setInterval(report, 2000);
      report();
    }

    function iframeAggregatorAdapter() {
      let latest = null; // {state, at}
      let changeCb = null;

      window.addEventListener("message", (ev) => {
        const d = ev.data;
        if (!d || d.__wp !== FRAME_MSG || d.dir !== "up" || !d.state) return;
        latest = { state: d.state, at: Date.now() };
        if (changeCb) changeCb();
      });

      function fresh() {
        return latest && Date.now() - latest.at < 6000 ? latest.state : null;
      }
      function broadcast(cmd, arg) {
        for (const frame of document.querySelectorAll("iframe")) {
          try {
            frame.contentWindow &&
              frame.contentWindow.postMessage(
                cmd === "rate"
                  ? { __wp: FRAME_MSG, dir: "down", cmd, rate: arg }
                  : { __wp: FRAME_MSG, dir: "down", cmd, time: arg },
                "*"
              );
          } catch {
            /* ignore */
          }
        }
      }

      return {
        name: "iframe-video",
        detect: () => Boolean(fresh()),
        getState() {
          const s = fresh();
          if (!s) return null;
          return { ...s, url: location.href, title: document.title.slice(0, 160), adapter: this.name };
        },
        seek: (time) => broadcast("seek", time),
        play: () => broadcast("play"),
        pause: () => broadcast("pause"),
        setRate: (rate) => {
          broadcast("rate", rate);
          // The frame owns the element; the reply is the only proof of a write,
          // and it is not awaited here. Report "maybe" so the caller still arms
          // its grace window: a mis-armed window only costs one poll.
          return true;
        },
        onChange: (cb) => {
          changeCb = cb;
        }
      };
    }

    // Choose the active adapter for the top window: prefer a direct page video,
    // otherwise fall back to whatever the iframes report.
    function resolveTopAdapter() {
      const host = location.hostname;
      const pageAdapter = host.includes("bilibili.com") ? bilibiliAdapter() : genericVideoAdapter();
      const frameAdapter = iframeAggregatorAdapter();

      return {
        name: "auto",
        _active: null,
        detect() {
          if (pageAdapter.detect()) {
            this._active = pageAdapter;
            return true;
          }
          if (frameAdapter.detect()) {
            this._active = frameAdapter;
            return true;
          }
          this._active = null;
          return false;
        },
        getState() {
          return this._active ? this._active.getState() : null;
        },
        seek(t) {
          pageAdapter.seek(t);
          frameAdapter.seek(t);
        },
        play() {
          pageAdapter.play();
          frameAdapter.play();
        },
        pause() {
          pageAdapter.pause();
          frameAdapter.pause();
        },
        setRate(rate) {
          const pageWrote = pageAdapter.setRate(rate);
          const frameWrote = frameAdapter.setRate(rate);
          return pageWrote || frameWrote;
        },
        onChange(cb) {
          pageAdapter.onChange(cb);
          frameAdapter.onChange(cb);
        }
      };
    }

    return { resolveTopAdapter, startFrameReporter };
  })();

  // Inside a frame: only the lightweight reporter runs, and only when this
  // frame belongs to a matched site (its own host, or the embedding page).
  // Everything below this point is top-window only.
  if (!IS_TOP) {
    if (siteMatch.frameShouldReport()) videoAdapters.startFrameReporter();
    return;
  }

  // ===========================================================================
  // Module: syncEngine
  // ===========================================================================
  const syncEngine = (() => {
    const adapter = videoAdapters.resolveTopAdapter();
    // A member's tab is usually backgrounded and has never been clicked, so the
    // browser refuses `play()` with NotAllowedError. The refusal is a promise
    // rejection, not an exception: before v2.3.7 it was swallowed and the member
    // simply stayed paused while position seeks kept working — which reads as
    // "sync is broken", not as "click me".
    //
    // True while the browser refuses to start playback in this tab. It is a
    // standing condition, not an event: the tab keeps refusing until it gets a
    // real user activation, so the panel has to keep saying so. A successful
    // start is the only proof that the block is gone.
    let autoplayBlocked = false;
    // Retrying on the next gesture is what actually recovers: the tab stays in
    // the same blocked state until a real user activation arrives.
    let gestureRetryArmed = false;
    // The host may have paused while we waited. Acting on a stale "playing"
    // would start audio in a room that has stopped, so the retry re-checks the
    // same freshness rule applyFollow uses before touching the player.
    function hostLooksPlayingNow() {
      const host = hostEntry(lastRoomState);
      if (!host || !host.state || host.state.paused !== false) return false;
      if (host.state.adapter === "no-video") return false;
      const rawAgeSec = playbackAgeSec(lastRoomState, host) + responseTransitSec(lastRoomState);
      const signal = followSignalState(
        rawAgeSec,
        Math.min(CONFIG.followExtrapolateMaxSec, rawAgeSec),
        presenceAgeSec(lastRoomState, host),
        CONFIG
      );
      return signal !== "offline";
    }
    function clearAutoplayBlock(reason) {
      if (!autoplayBlocked) return;
      autoplayBlocked = false;
      diagnostic("自动播放限制已解除", { reason });
      onUpdate(lastRoomState);
    }
    function retryPlayOnGesture() {
      if (gestureRetryArmed) return;
      gestureRetryArmed = true;
      const retry = () => {
        document.removeEventListener("pointerdown", retry, true);
        document.removeEventListener("keydown", retry, true);
        gestureRetryArmed = false;
        if (!running) return;
        if (!hostLooksPlayingNow()) {
          // The gesture still counts: the browser has lifted the restriction
          // whether or not the host happens to be playing, so the hint is no
          // longer actionable and must not outlive its cause.
          clearAutoplayBlock("用户与页面交互");
          return;
        }
        diagnostic("用户与页面交互，重试播放");
        adapter.play();
      };
      document.addEventListener("pointerdown", retry, true);
      document.addEventListener("keydown", retry, true);
    }
    playBlockedHandler = (name) => {
      if (name === "NotAllowedError") retryPlayOnGesture();
      if (name !== "NotAllowedError") return;
      const firstTime = !autoplayBlocked;
      autoplayBlocked = true;
      if (firstTime) onUpdate(lastRoomState);
      // Deliberately NOT also sent through onNotice. The panel's own bar says
      // this same sentence for as long as the block lasts, and a bubble beside
      // it is the same message twice: the first screenshot of v2.3.7 showed two
      // identical boxes stacked. One surface per fact.
    };
    let reportTimer = null;
    let fetchTimer = null; // setTimeout handle: polling re-schedules itself each round
    let stallTimer = null;
    // Passive tab: polls for the panel but never reports (see startPassivePoll).
    let passiveTimer = null;
    let running = false;
    let lastManualSeekAt = 0;
    // Our own seeks: when, where to, and whether the player has already told us
    // it arrived. Used to tell "we moved it" from "the user dragged it".
    let lastProgrammaticSeekAt = 0;
    let lastProgrammaticSeekTarget = null;
    let programmaticSeekSettled = true;
    // Playback speed: when we last wrote one, and what we wrote. A ratechange
    // event arriving inside the grace window is recognised as ours; outside it,
    // the user picked a speed and keeps it for the protection window.
    let lastProgrammaticRateAt = 0;
    let lastAppliedRate = null;
    let lastManualRateAt = 0;
    let lastRoomState = null;
    let lastPublishedState = null;
    let mismatchHost = null; // host state when local video differs, else null
    let mismatchVotes = { same: 0, diff: 0 }; // hysteresis for the mismatch verdict
    let lastHostVideoSig = "";
    let lastAutoOpenedHostSig = "";
    // Co-op state: a member's pending "jump us here" ask, the requests the host
    // already answered, who the room is currently waiting for, and the host's
    // "stop waiting" override.
    let pendingRequest = null;
    let handledRequestIds = new Set();
    let announcedRequestId = "";
    let waitingFor = null;
    // The last reason `applyFollow` bailed out before touching the player. Only
    // changes are logged: a reason that repeats every poll is a state, not news,
    // and printing it 40 times a minute would bury the one line that matters.
    let lastFollowBail = "";
    function noteFollowBail(reason) {
      if (reason === lastFollowBail) return;
      lastFollowBail = reason;
      diagnostic("跟随未生效", { reason });
    }
    let pausedForWait = false;
    let skipWaitActive = false;
    let lastBuffering = false;
    let fetchSeq = 0; // guards against a slow earlier fetch overwriting a newer one
    let lastParticipantCount = 0; // used to notice someone joining (see fetchNow)
    let pendingJumpId = ""; // host: "I moved the timeline", announced once
    let lastHostJumpId = ""; // member: the last host jump we told the user about
    let seekReportTimer = null; // coalesce rapid timeline drags into one report
    let onUpdate = () => {};
    let onError = () => {};
    let onMismatch = () => {};
    let onHostVideoChange = () => {};
    let onSeekRequest = () => {};
    let onNotice = () => {};
    let visibilityHandler = null;
    let lastSeekReportAt = 0;

    // Two questions, two answers, one counter.
    //
    // *Whether* the panel may mention the network at all: a single dropped
    // request is routine — a tab waking from sleep, a laptop moving between
    // Wi-Fi and a hotspot, a request cancelled by `visibilitychange` — and a
    // warning for each of those is noise the user learns to ignore. So the
    // warning waits for `transportFailureThreshold` failures in a row.
    //
    // *When* it speaks again: announcing an outage once and then falling silent
    // is worse than not announcing it, because whoever comes back to the screen
    // ten minutes later sees a panel that looks fine. The repeat runs on its own
    // slow clock rather than on the failure count, so a dead server cannot turn
    // every poll into a bubble.
    let transportFailures = 0;
    let lastTransportNoticeAt = 0;

    function noteTransportFailure() {
      transportFailures += 1;
      if (transportFailures < CONFIG.transportFailureThreshold) return;
      const now = Date.now();
      if (lastTransportNoticeAt && now - lastTransportNoticeAt < CONFIG.transportRepeatNoticeMs) {
        return;
      }
      lastTransportNoticeAt = now;
      onError("sync-unavailable");
    }

    // Any answered request proves the link is back, so both halves of the
    // traffic call this, not just the poll loop.
    function noteTransportSuccess() {
      if (!transportFailures) return;
      transportFailures = 0;
      lastTransportNoticeAt = 0;
    }

    function localState() {
      adapter.detect();
      const state = adapter.getState();
      if (state) state.videoKey = videoIdentity.computeVideoKey(location.href, state);
      return state;
    }

    function watchManualSeeks() {
      adapter.onChange((type) => {
        // A "ratechange" we did not write is the user picking a speed. It is not
        // a seek and must not arm the seek protection — it only means "leave my
        // speed alone for a while" (see rateWritable). It is also published at
        // once: waiting for the 3s heartbeat would leave members playing at the
        // old speed for a beat, and rate changes are the one thing a heartbeat
        // cannot smooth out.
        if (type === "ratechange") {
          if (noteRateChange()) reportNow().catch(() => {});
          return;
        }
        // A "seeked" event we did not start is the user dragging the timeline.
        if (type === "seeked" && !isOurSeek()) {
          markManualSeek();
          try {
            const local = adapter.getState();
            const landed = local && Number.isFinite(local.currentTime) ? local.currentTime : null;
            const drift =
              landed !== null && lastProgrammaticSeekTarget !== null
                ? Math.round((landed - lastProgrammaticSeekTarget) * 10) / 10
                : null;
            // Kept on purpose: this is how a "members are late" report becomes a
            // fact about which path fired, instead of a guess.
            console.info(
              `[一起看] 判定为用户拖动（距上次自动跳转 ${Date.now() - lastProgrammaticSeekAt}ms` +
                `${drift === null ? "" : `，落点差 ${drift}s`}）`
            );
          } catch {
            /* ignore */
          }
          const room = roomStore.get();
          if (room && room.role === "host") {
            // The host is the timeline: their drag is the new truth, so just
            // announce it (and let the co-op field below tell the members).
            markManualSeek();
            pendingJumpId = newRequestId();
            onNotice("已更新进度，成员将会同步", "info");
          } else {
            const before = pendingRequest;
            requestHostSeek();
            // Protection exists so a member can look around while the host decides
            // on their request. It is armed only when this drag really produced a
            // request — a nudge the host will ignore anyway, or an event we merely
            // failed to attribute, must never freeze following for ten seconds.
            if (pendingRequest && pendingRequest !== before) markManualSeek();
          }
          // Publish the first meaningful seek immediately. If the user keeps
          // dragging, hold the burst for a quiet window and publish only the
          // final position. This keeps a single jump responsive without making
          // members chase every preview position.
          const now = Date.now();
          if (!seekReportTimer && now - lastSeekReportAt >= CONFIG.seekDebounceMs) {
            lastSeekReportAt = now;
            reportNow().catch(() => {});
          } else {
            if (seekReportTimer) clearTimeout(seekReportTimer);
            seekReportTimer = setTimeout(() => {
              seekReportTimer = null;
              lastSeekReportAt = Date.now();
              reportNow().catch(() => {});
            }, CONFIG.seekDebounceMs);
          }
          return;
        }
        // This seeked event was ours; the player has arrived.
        if (type === "seeked") programmaticSeekSettled = true;
        reportNow().catch(() => {});
      });
    }

    // Did this "seeked" event come from our own seekTo()?
    //
    // The old test was "within 600ms of ours". A seek into an unbuffered stretch
    // of the video can take seconds to land, and every late event was read as the
    // user dragging — which armed the 10s protection and made a member ignore the
    // host for ten seconds. With a host dragging repeatedly that stacks into the
    // "tens of seconds" delay. So the primary test is now *where it landed*; the
    // time window only remains as a fallback for players that report no position.
    // Did this "seeked" event come from our own seekTo()?
    //
    // Two ways to claim it, and *no* way to deny it:
    //   1. it arrived within the grace window — this is the original rule, and it
    //      is right even when the player snaps the position to a keyframe;
    //   2. it arrived late, but the player is sitting where we asked.
    // An earlier version used (2) to *deny* ownership when the landing position
    // differed, which misread every keyframe-snapped follow-seek as a user drag
    // and froze members in the 10s protection window.
    function isOurSeek() {
      if (programmaticSeekSettled) return false;
      const since = Date.now() - lastProgrammaticSeekAt;
      if (since > CONFIG.manualSeekMaxWaitMs) {
        programmaticSeekSettled = true;
        return false;
      }
      if (since <= CONFIG.manualSeekGraceMs) return true;
      const local = adapter.getState();
      if (local && Number.isFinite(local.currentTime) && lastProgrammaticSeekTarget !== null) {
        return Math.abs(local.currentTime - lastProgrammaticSeekTarget) <= CONFIG.manualSeekMatchSec;
      }
      return false;
    }

    // Every seek we issue ourselves goes through here, so that a later "seeked"
    // event can be attributed to us instead of to the user.
    function seekTo(time) {
      if (!Number.isFinite(time)) return;
      lastProgrammaticSeekAt = Date.now();
      lastProgrammaticSeekTarget = time;
      programmaticSeekSettled = false;
      adapter.seek(time);
    }

    function markManualSeek() {
      lastManualSeekAt = Date.now();
    }

    function inSeekProtection() {
      return Date.now() - lastManualSeekAt < CONFIG.manualSeekProtectionMs;
    }

    // ---- playback speed ----

    // Normalise a speed to the same 0..n shape the server uses. A missing or
    // nonsense value is 1×: the room must never inherit "0× forever" from one bad
    // report.
    function normalizeRateValue(value) {
      const rate = Number(value);
      if (!Number.isFinite(rate) || rate <= 0) return 1;
      return rate;
    }

    // Does the local player already run at the host's speed?
    function rateMatches(hostRate, localRate) {
      return Math.abs(normalizeRateValue(hostRate) - normalizeRateValue(localRate)) <=
        CONFIG.rateMatchTolerance;
    }

    // A ratechange is ours when it lands inside the window opened by our own
    // write; anything else is the user choosing a speed. Deliberately generous:
    // B站 may round the value it stores, so the event is matched on timing, not
    // on the exact number we asked for.
    function noteRateChange() {
      // A ratechange before we have ever written one (lastProgrammaticRateAt is
      // still 0) is the player restoring its own remembered speed — B站 does
      // exactly that on load. Treating it as "the user just picked a speed" would
      // park the member on a stale speed for the whole protection window for no
      // reason, so an unwritten state is never a manual pick.
      if (!lastProgrammaticRateAt) {
        lastProgrammaticRateAt = Date.now();
        return false;
      }
      if (Date.now() - lastProgrammaticRateAt <= CONFIG.rateApplyGraceMs) return false;
      lastManualRateAt = Date.now();
      try {
        console.info(
          `[一起看] 检测到手动倍速（距上次自动设置 ${Date.now() - lastProgrammaticRateAt}ms），` +
            `${CONFIG.rateFollowProtectionMs}ms 内不覆盖`
        );
      } catch {
        /* ignore */
      }
      return true;
    }

    // May this tab write the host's speed right now? Not while the member is
    // still inside their own protection window, and not on a tab that does not
    // own sync. Pure-ish, so it is mirrored in the tests.
    function rateWritable(now, lastManualAt, owning) {
      if (!owning) return false;
      return now - lastManualAt >= CONFIG.rateFollowProtectionMs;
    }

    // The local speed the rest of the room should be told about. While a member
    // is deliberately holding a different speed, publishing it would make the
    // host's extrapolation follow the member — the host is the timeline, so the
    // room keeps the host's own frame of reference.
    function publishableRate(localRate, hostRate, holdingOwnSpeed) {
      if (holdingOwnSpeed) return normalizeRateValue(hostRate);
      return normalizeRateValue(localRate);
    }

    function setRate(rate) {
      const value = normalizeRateValue(rate);
      const wrote = adapter.setRate(value);
      if (wrote) {
        lastProgrammaticRateAt = Date.now();
        lastAppliedRate = value;
      }
      return wrote;
    }

    function newRequestId() {
      return `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    }

    // Is a drag far enough from the host to be worth interrupting them for?
    function worthRequesting(hostTarget, localTime, minDriftSec) {
      if (!Number.isFinite(hostTarget) || !Number.isFinite(localTime)) return false;
      return Math.abs(hostTarget - localTime) >= minDriftSec;
    }

    // A member's drag is a request, not a fact: the host owns the timeline, so
    // the room only moves when the host says so. Tiny nudges are not worth
    // interrupting them for — and if we are on a different video entirely, our
    // timestamp means nothing to them, so we do not ask at all.
    function requestHostSeek() {
      const room = roomStore.get();
      if (!room || room.role === "host") return;
      const local = localState();
      if (!local || !Number.isFinite(local.currentTime)) return;
      const host = hostEntry(lastRoomState);
      if (!host || !host.state) return;
      // Cross-video asks are meaningless — unless the member forced sync, in
      // which case they are explicitly treating the two pages as one video.
      if (!settings.get().forceSync && !videoIdentity.isSameVideo(local, host.state)) return;
      const target = hostPositionAt(
        host.state,
        Math.min(
          CONFIG.followExtrapolateMaxSec,
          playbackAgeSec(lastRoomState, host) + responseTransitSec(lastRoomState)
        )
      );
      if (!worthRequesting(target, local.currentTime, CONFIG.seekRequestMinDriftSec)) return;
      pendingRequest = { id: newRequestId(), time: local.currentTime, at: Date.now() };
    }

    // Guards against piling up requests: when the link is slow, a fixed polling
    // interval would start a new request every few seconds while the old ones are
    // still in flight, and the whole room drowns. One at a time, always.
    let reportInFlight = false;
    let reportDirty = false;
    // When the last automatic "my row was removed, re-register it" recovery was
    // attempted. Without it a room that keeps rejecting the recovery token would
    // be retried on every heartbeat.
    let participantRecoveredAt = 0;

    async function reportNow() {
      if (reportInFlight) {
        reportDirty = true; // remembered: state changed while a report was on its way
        return;
      }
      const room = roomStore.get();
      if (!room) return;
      // Only the tab the user picked may write to the room. `running` already
      // covers this, but a stand-down notice can be missed; re-reading the shared
      // record makes it impossible for two tabs to report at once, which is what
      // keeps the room's video from flapping between them.
      if (!ownsSync(room)) return;
      const detectedState = localState();
      // A room still needs a heartbeat on pages without a player. Preserve the
      // last known playback state when available so moving to a non-video page
      // does not look like a new video or stop the host's liveness completely.
      const state = detectedState || (lastPublishedState
        ? { ...lastPublishedState, paused: true, buffering: false, adapter: "no-video" }
        : {
            currentTime: null,
            duration: 0,
            paused: true,
            buffering: false,
            url: location.href,
            title: (document.title || "").slice(0, 160),
            adapter: "no-video"
          });
      const sampledAt = apiClient.serverTimestamp();
      if (sampledAt) state.sampledAt = sampledAt;
      // A member who is deliberately holding a different speed must not publish
      // it: the host would then extrapolate at the member's speed, and the member
      // would come out as "the one who is right". The host's frame of reference
      // wins until the member's own protection window expires.
      if (room.role !== "host" && detectedState) {
        const host = hostEntry(lastRoomState);
        const holding = Date.now() - lastManualRateAt < CONFIG.rateFollowProtectionMs;
        state.rate = publishableRate(detectedState.rate, host && host.state ? host.state.rate : 1, holding);
      }
      // Co-op fields ride along with the normal report.
      if (pendingRequest && Date.now() - pendingRequest.at < CONFIG.seekRequestTtlMs) {
        state.seekRequest = { id: pendingRequest.id, time: pendingRequest.time };
      }
      if (room.role === "host" && skipWaitActive) state.skipWait = true;
      const ownerEpoch = syncOwner.ownerEpoch(room.roomId);
      if (ownerEpoch) state.ownerEpoch = ownerEpoch;
      // Members can declare that they are following across a different page, so
      // the host can honour their jump requests and say why they are following.
      if (room.role !== "host" && settings.get().forceSync) state.forceSync = true;
      // One-shot: the members get told about a host drag exactly once.
      if (room.role === "host" && pendingJumpId) state.hostJump = { id: pendingJumpId };
      const sentAsHost = room.role === "host";
      const payload = { participantId: room.participantId, state };
      if (sentAsHost && room.hostToken) payload.hostToken = room.hostToken;
      if (room.participantToken) payload.participantToken = room.participantToken;
      reportInFlight = true;
      try {
        await apiClient.reportState(room.roomId, payload);
        lastPublishedState = { ...state };
        if (state.hostJump) pendingJumpId = "";
        noteTransportSuccess();
      } catch (err) {
        const latest = roomStore.get();
        const needsFreshHostToken = latest && latest.role === "host" &&
          latest.participantToken &&
          (err.message === "Invalid host token" || err.message === "Host token required");
        if (needsFreshHostToken) {
          try {
            diagnostic("房主凭证失效，正在重新领取", {
              roomId: latest.roomId,
              participantId: latest.participantId
            });
            const claimed = await apiClient.claimHost(
              latest.roomId,
              latest.participantId,
              latest.participantToken
            );
            roomStore.save({ ...latest, role: "host", hostToken: claimed.hostToken });
            reportDirty = true;
            diagnostic("房主凭证重新领取成功", {
              roomId: latest.roomId,
              participantId: latest.participantId
            });
            return;
          } catch (claimErr) {
            diagnostic("房主凭证重新领取失败", {
              roomId: latest.roomId,
              message: claimErr && claimErr.message,
              status: claimErr && claimErr.status
            });
          }
        }
        // Our row is gone from the server: the host pressed 「移除」, or an earlier
        // leave was retried after it had already succeeded. The recovery token is
        // still ours and `resumeRoom` re-inserts the row under the SAME
        // participant id, so recover in place instead of demanding a manual
        // re-join. `participantRecoveredAt` keeps a room that keeps refusing from
        // turning this into a report loop.
        const needsParticipantRecovery =
          latest && latest.recoveryToken && err.message === "Participant not found";
        if (needsParticipantRecovery && Date.now() - participantRecoveredAt > CONFIG.participantRecoveryCooldownMs) {
          participantRecoveredAt = Date.now();
          try {
            diagnostic("成员行已被移除，正在用恢复凭证重新登记", {
              roomId: latest.roomId,
              participantId: latest.participantId
            });
            const recovered = await apiClient.resumeRoom(latest.roomId, latest.recoveryToken);
            roomStore.save({
              ...latest,
              participantId: recovered.participantId,
              role: recovered.role,
              // Never carry the old credential over a recovery. The server only
              // omits `hostToken` when it did not make us host — and if it did
              // not hand one out, the one we are holding is by definition not
              // the hash on the room, so keeping it recreates the very deadlock
              // this branch exists to escape. `null` instead; the next poll sees
              // a missing credential and claims a real one.
              hostToken: recovered.hostToken || null,
              participantToken: recovered.participantToken,
              recoveryToken: recovered.recoveryToken || latest.recoveryToken
            });
            reportDirty = true;
            diagnostic("成员行恢复成功", {
              roomId: latest.roomId,
              participantId: recovered.participantId
            });
            onNotice("你已被移出房间，已用原身份重新进入", "warn");
            return;
          } catch (recoverErr) {
            diagnostic("成员行恢复失败", {
              roomId: latest.roomId,
              message: recoverErr && recoverErr.message,
              status: recoverErr && recoverErr.status
            });
          }
        }
        // A report that was sent just before host transfer can return after the
        // server has already invalidated the old host credential. It is stale by
        // definition once this tab is now a participant, so do not surface it as
        // a live credential failure or mark the room offline.
        const staleHostCredential =
          latest && latest.role !== "host" &&
          (err.message === "Invalid host token" ||
            err.message === "Host token required" ||
            (sentAsHost && err.message === "Participant token required"));
        if (staleHostCredential) {
          diagnostic("忽略转让前旧房主请求的凭证错误", { message: err.message });
        } else if (err.message === "sync-unavailable") {
          // A dropped request is not yet an outage; noteTransportFailure decides
          // whether and when to say so. An answered-but-refused request (a 403,
          // a 404) skips this: the network is demonstrably fine, so those keep
          // reporting immediately.
          noteTransportFailure();
        } else {
          onError(err.message);
        }
      } finally {
        reportInFlight = false;
        if (reportDirty) {
          reportDirty = false;
          reportNow().catch(() => {});
        }
      }
    }

    // A tab that was driving the player is going away, and nothing else will ever
    // say so: its last real playback report keeps claiming a live player, so the
    // panel calls that row 「延迟」 forever. It can never reach 「未同步」, which
    // needs `adapter === "no-video"` — and a closed tab writes nothing.
    //
    // So say it ourselves. Deliberately *not* a leave: the row stays and the person
    // is still in the room, just not driving anything. The generation number rides
    // along so a request that arrives late cannot overwrite a newer tab's real
    // playback (the server drops reports whose epoch is behind).
    function announceIdle(reason, opts) {
      const room = roomStore.get();
      if (!room) return Promise.resolve(false);
      // Only the tab that owns sync may speak for the row. Once another tab has
      // taken over it is already reporting a live position, and our message would
      // carry that tab's generation number — passing the server's epoch guard and
      // wiping the position it just published. Silence is correct there: the new
      // owner describes itself within one report interval.
      //
      // The one exception is `opts.onBehalfOf`: a sibling tab that was unloading
      // owns the record but is already gone, and `onOwnerLeaving` asked us to
      // deliver its message because its own request may have been lost.
      const proxy = Boolean(opts && opts.onBehalfOf);
      if (!proxy && !syncOwner.isOwner(room.roomId)) return Promise.resolve(false);
      const state = {
        ...(lastPublishedState || {}),
        // Kept so the row does not look like a different video, and so a seek
        // request already in flight still matches. `adapter` is what decides.
        duration: (lastPublishedState && lastPublishedState.duration) || 0,
        currentTime: null,
        paused: true,
        buffering: false,
        adapter: "no-video",
        videoKey: "",
        rate: 1
      };
      const sampledAt = apiClient.serverTimestamp();
      if (sampledAt) state.sampledAt = sampledAt;
      // A proxy message has to carry the *dead* tab's generation, not ours: the
      // server only accepts writes at or above the stored epoch, and the point of
      // proxying is to say what that tab would have said.
      const ownerEpoch = (opts && opts.epoch) || syncOwner.ownerEpoch(room.roomId);
      if (ownerEpoch) state.ownerEpoch = ownerEpoch;
      const payload = { participantId: room.participantId, state };
      if (room.role === "host" && room.hostToken) payload.hostToken = room.hostToken;
      if (room.participantToken) payload.participantToken = room.participantToken;
      diagnostic("本标签不再驱动播放器", { roomId: room.roomId, reason });
      // Short timeout, and the manager's transport on purpose: this runs while the
      // page is being destroyed, so it must not wait for a transport probe or for
      // a CORS preflight that will never finish.
      return apiClient
        .reportState(room.roomId, payload, { silent: true, preferGm: true, timeoutMs: 4000 })
        .then(() => true)
        .catch(() => false);
    }

    // Members get yanked when the host moves the timeline; say why.
    function noticeHostJump(roomState) {
      const room = roomStore.get();
      if (!room || room.role === "host") return;
      const host = hostEntry(roomState);
      const jump = host && host.state ? host.state.hostJump : null;
      if (!jump || !jump.id || jump.id === lastHostJumpId) return;
      // A jump from minutes ago must not pop up now — and must not be remembered
      // as "already told" either, or the real jump would be swallowed.
      if (playbackAgeSec(roomState, host) * 1000 > CONFIG.hostJumpFreshMs) return;
      lastHostJumpId = jump.id;
      onNotice("房主调整了进度", "info");
    }

    // ---- is the tab that claims this room still open? ------------------------
    //
    // The closing-tab announcement above is best-effort by nature: a page that is
    // already being torn down usually cannot finish a network request, and its
    // `pagehide` handler is not guaranteed to reach a sibling either. So the other
    // half of the pair matters more: a *live* tab asks. Unlike a farewell, asking
    // is repeatable, and the answer is unambiguous — a closed tab cannot reply.
    //
    // Only a passive tab asks. The tab that drives the player is the one being
    // asked about, and `BroadcastChannel` does not deliver to itself, so it would
    // always hear silence and clear its own claim.
    //
    // Same-origin only: the channel spans one origin, so a room driven from
    // another site never answers and must fall through to the timer-based
    // fallback instead of being declared dead here.
    let ownerProbeInFlight = false;

    async function checkOwnerStillThere() {
      const room = roomStore.get();
      if (!room || running) return;
      if (ownerProbeInFlight) return;
      // Our own row is the one these tabs share, so that is where to look for a
      // player that may no longer exist.
      const self = Array.isArray(lastRoomState && lastRoomState.participants)
        ? lastRoomState.participants.find((p) => p.participantId === room.participantId)
        : null;
      const st = (self && self.state) || {};
      if (st.adapter === "no-video" || typeof st.currentTime !== "number") return;
      // The question is whether the tab that published this position is still
      // running, and the honest answer is "is it still reporting?" — not "is it
      // playing?". A paused tab keeps reporting on the same beat; only its
      // position stops changing, so `syncedAt` stays fresh while the tab lives and
      // freezes the instant it dies.
      //
      // Reading `paused` instead was a real bug: a tab closed while paused leaves
      // `paused: true` behind, so the probe was skipped, `frozen` then forced the
      // label to 「在同步」, and the panel kept showing a dead clock until the
      // one-minute fallback. Reusing the 「延迟」 threshold here is deliberate: past
      // it we have already stopped trusting the position, so it is exactly the
      // moment to ask whether anyone is still there.
      const syncedAt = Date.parse(st.syncedAt);
      if (!Number.isFinite(syncedAt)) return;
      const serverNow = Date.parse((lastRoomState && lastRoomState.serverTime) || "");
      const reference = Number.isFinite(serverNow) ? serverNow : Date.now();
      if (reference - syncedAt < CONFIG.playbackLabelStaleMs) return;
      const rec = syncOwner.current();
      if (!rec || rec.roomId !== room.roomId || !rec.ownerTabId) return;
      // The record is shared across origins, and so is the ask mailbox (see
      // probeOwner), so a tab on another site of the same room can still be asked.
      // Only when the manager provides no shared storage does a cross-origin
      // question have no way to arrive; then it is left to the timer-based
      // fallback rather than killing a live owner on silence.
      if (rec.origin && rec.origin !== location.origin && !storage.shared) return;
      // The owner stamps `at` every few seconds while it lives. A recent stamp is
      // proof enough; a frozen one only means "worth asking". Waiting for the
      // three-minute `ownerStaleMs` here would reproduce the delay this exists to
      // remove.
      if (Date.now() - (Number(rec.at) || 0) < CONFIG.ownerProbeStaleMs) return;
      ownerProbeInFlight = true;
      try {
        // Ask twice before drawing a conclusion. One unanswered message could be a
        // busy main thread; two in a row, spread over a second, is a gone tab.
        let answer = await syncOwner.probeOwner(room.roomId, CONFIG.ownerProbeTimeoutMs);
        if (!answer || answer.alive || answer.unsupported) return;
        answer = await syncOwner.probeOwner(room.roomId, CONFIG.ownerProbeTimeoutMs);
        // It answered the second time: it is alive (a briefly frozen tab recovers,
        // a closed one never answers).
        if (!answer || answer.alive || answer.unsupported) return;
        diagnostic("询问同步标签页两次无应答，代表它声明不再驱动播放器", {
          roomId: room.roomId,
          epoch: rec.epoch
        });
        // Carry the dead tab's own generation number: this says what that tab
        // would have said, and it must not outrank a newer claim.
        //
        // Deliberately does NOT clear the recorded owner. The record is what lets a
        // live tab keep its job — a reload, for one, re-reads it to conclude
        // "this is still me". Clearing it here would make a merely frozen tab
        // stand down for good, and the row going 「未同步」 (below) is already
        // enough to stop the probe: the next poll sees `adapter: "no-video"` and
        // returns at the top of this function.
        await announceIdle("owner-probe", { onBehalfOf: true, epoch: rec.epoch });
      } finally {
        ownerProbeInFlight = false;
      }
    }

    // A tab that is not the syncing one still shows the room: it polls so the
    // panel has participants, member positions and the mismatch verdict (which is
    // how the 「跳转到一起看的视频」 button appears), but it must never report,
    // seek or play/pause anything. Own movement is gated separately — see the
    // `running` check in applyFollow and the ownership gate in reportNow.
    //
    // There is deliberately no takeover here any more: a timer cannot tell "that
    // tab is closed" from "that tab is backgrounded and Chrome throttled it", and
    // guessing wrong is exactly what produced two reporters at once.
    function startPassivePoll() {
      if (passiveTimer) return;
      // A passive tab still has to prove the person is here: it never reports
      // playback, so without this the roster would call them offline.
      startPing();
      fetchNow().catch(() => {});
      passiveTimer = setInterval(() => {
        if (running) return; // this tab took over in the meantime
        fetchNow().catch(() => {});
        // Also ask, on every beat, whether the tab that claims this room is still
        // around. It is cheap (a same-origin message) and it is the only way to
        // learn that a closed tab's last report was lost.
        checkOwnerStillThere().catch(() => {});
      }, CONFIG.fetchIntervalIdleMs);
      if (!visibilityHandler) {
        visibilityHandler = () => {
          if (document.visibilityState === "visible") fetchNow().catch(() => {});
        };
        document.addEventListener("visibilitychange", visibilityHandler);
      }
      checkOwnerStillThere().catch(() => {});
    }

    // ---- presence heartbeat (every tab, whether it syncs or not) ----
    //
    // A tab that does not own sync never calls reportNow(), so it used to write
    // nothing at all and the roster declared the person offline after five
    // minutes —「你是房主」and 「房主已离线」on screen at once. Presence is now
    // asserted on its own, separately from playback.
    let pingTimer = null;
    let pingInFlight = false;

    function stopPing() {
      if (pingTimer) clearInterval(pingTimer);
      pingTimer = null;
    }

    // The server refuses a host's writes for exactly one reason: the credential
    // hashed on the room is not ours. That is a legitimate state — transferring
    // host clears the hash so the new host can claim — but it is also the state
    // `resumeRoom` used to leave behind when it re-created a host row without
    // issuing a credential for it. Reporting already recovers from it; presence
    // did not, and a heartbeat that is refused forever is worse than a missed
    // beat: `updated_at` stops advancing, so a tab whose owner is staring at the
    // panel gets labelled 「已离线」 after `presenceWindowMs` and stays that way.
    //
    // So the heartbeat heals too, on the same evidence, and only for this class
    // of error — a dropped network call is still best effort.
    let lastHostClaimAt = 0;

    function canReissueHostCredential(room) {
      if (!room) return false;
      if (ownsSync(room)) return true;
      const ownerTabId = syncOwner.ownerOf(room.roomId);
      return !ownerTabId || syncOwner.looksAbandoned();
    }

    async function reissueHostCredential(source) {
      const room = roomStore.get();
      if (!room || room.role !== "host" || !room.participantToken) return false;
      if (!canReissueHostCredential(room)) return false;
      if (Date.now() - lastHostClaimAt < CONFIG.hostClaimCooldownMs) return false;
      lastHostClaimAt = Date.now();
      try {
        diagnostic("房主凭证被拒，正在重新领取", {
          roomId: room.roomId,
          participantId: room.participantId,
          source
        });
        const claimed = await apiClient.claimHost(room.roomId, room.participantId, room.participantToken);
        const latest = roomStore.get() || room;
        roomStore.save({ ...latest, role: "host", hostToken: claimed.hostToken });
        diagnostic("房主凭证重新领取成功", { roomId: room.roomId, source });
        return true;
      } catch (err) {
        diagnostic("房主凭证重新领取失败", {
          roomId: room.roomId,
          source,
          message: err && err.message,
          status: err && err.status
        });
        return false;
      }
    }

    function pingNow() {
      const room = roomStore.get();
      if (!room || pingInFlight) return;
      // A tab that owns sync is already writing every 3s; its report refreshes
      // `updated_at` too, so a second request would be pure duplication.
      if (ownsSync(room)) return;
      pingInFlight = true;
      apiClient
        .ping(room.roomId, room.participantId, room.hostToken, room.participantToken)
        .then(() => {
          noteTransportSuccess();
        })
        .catch((err) => {
          if (!err) return;
          if (err.message === "Invalid host token" || err.message === "Host token required") {
            // Answered, so the link is alive; only the credential is wrong.
            noteTransportSuccess();
            reissueHostCredential("ping").catch(() => {});
            return;
          }
          if (err.message === "sync-unavailable") {
            // A tab that is not driving the player has no other traffic, so
            // without this a passive tab would never mention a dead network.
            noteTransportFailure();
            return;
          }
          /* anything else stays best effort: a missed ping only delays the
             "offline" verdict, and the next one is 10s away */
        })
        .finally(() => {
          pingInFlight = false;
        });
    }

    function startPing() {
      if (pingTimer) return;
      pingNow();
      pingTimer = setInterval(pingNow, CONFIG.pingIntervalMs);
    }

    let fetchInFlight = null; // { roomId, participantId, seq }

    async function fetchNow() {
      // A slow response is already on its way; stacking another one on top would
      // only make the backlog worse (and a newer result does not exist yet).
      const room = roomStore.get();
      if (!room) return;
      if (
        fetchInFlight &&
        fetchInFlight.roomId === room.roomId &&
        fetchInFlight.participantId === room.participantId
      ) return;
      // Re-check who owns sync before doing anything else: if another tab took
      // over, this poll is what stands us down even when the notice was lost.
      reconcileOwnership(room);
      const seq = ++fetchSeq;
      const request = { roomId: room.roomId, participantId: room.participantId, seq };
      fetchInFlight = request;
      const startedAt = Date.now();
      try {
        // Members ask the server to hold the request; the reply arrives the moment
        // something changes, so the pause is seen in one round trip. The version
        // is what the server compares against; without one (first request of a
        // page) it answers immediately, which is what we want.
        const longPoll = canLongPoll(room);
        const query = longPoll ? { wait: CONFIG.longPollSeconds, p: room.participantId } : null;
        if (longPoll && roomVersionRoomId === room.roomId && roomVersion !== null) {
          query.v = roomVersion;
        }
        const data = await apiClient.fetchState(
          room.roomId,
          longPoll
            ? { query, timeoutMs: CONFIG.longPollTimeoutMs, silent: true, longPoll: true }
            : undefined
        );
        // An answered poll proves the link works, even if this particular reply
        // turns out to be stale and is dropped below.
        noteTransportSuccess();
        if (Number.isFinite(data.version)) {
          roomVersion = data.version;
          roomVersionRoomId = room.roomId;
        } else if (longPoll) {
          // A backend that answers immediately and carries no version (a
          // Cloudflare Worker) cannot hold requests. Stop asking it to.
          longPollUnsupported = true;
          roomVersion = null;
          roomVersionRoomId = null;
        }
        // A slow earlier response must not overwrite a newer one: several callers
        // (the poll loop, visibilitychange, the standby watchdog) can overlap.
        const current = roomStore.get();
        if (
          seq !== fetchSeq ||
          !current ||
          current.roomId !== request.roomId ||
          current.participantId !== request.participantId
        ) return;
        // `serverTime` is captured when the server builds the response. Half of
        // the *transit* estimates the time between that moment and this browser
        // receiving it.
        //
        // A held long poll spends most of its life waiting on the server, not in
        // transit. Taking the whole request duration as the round trip made the
        // estimate half the hold — seconds — which inflated every extrapolated
        // target and left members running ahead of the host. For a held request
        // the response is built at the moment it is sent, so the transit is
        // effectively already over.
        const receivedAt = Date.now();
        const sentAt = longPoll ? receivedAt : startedAt;
        data.__clientRttMs = Math.max(0, receivedAt - sentAt);
        apiClient.noteServerTime(data.serverTime, sentAt, receivedAt);
        const self = (data.participants || []).find((p) => p.participantId === request.participantId);
        if (self && self.role !== current.role) {
          // A transfer changes the role on the server before this poll arrives.
          // Stop the old host immediately; otherwise its next report keeps using
          // the old host credential and produces a repeated “host token invalid”.
          if (self.role === "participant" && current.role === "host") {
            deactivate();
            startPassivePoll();
          }
          roomStore.save({
            ...current,
            role: self.role,
            ...(self.role === "participant" || self.role === "host" ? { hostToken: null } : {})
          });
        }
        const currentRoom = roomStore.get();
        // We hold the host role but not a credential the room will accept. Three
        // shapes reach this line, and the last one is why it checks the roster:
        //   * promoted by a transfer   — `hostToken` was cleared, we have none;
        //   * the credential was never issued (a resume that re-created our row);
        //   * `hostToken` exists but the room has no owner pointer, so the server
        //     compares it against `NULL` and refuses every write. That state is
        //     invisible locally — `hostToken` is a truthy string — and used to
        //     freeze `updated_at` until the panel called a live tab 「已离线」.
        const ownsPointer = Boolean(data.hostParticipantId) && data.hostParticipantId === self.participantId;
        const hostCredentialMissing = !currentRoom.hostToken || currentRoom.role !== "host" || !ownsPointer;
        if (self && self.role === "host" && currentRoom && hostCredentialMissing && currentRoom.participantToken) {
          await reissueHostCredential("fetch");
        }
        const hadRoomState = Boolean(lastRoomState);
        lastRoomState = data;
        if (maybeAutoOpenHostVideo(data, hadRoomState)) return;
        // Someone just joined: push a fresh position immediately instead of
        // letting them align to a stale one (and possibly call us offline).
        // Someone just joined: push a fresh position immediately instead of
        // letting them align to a stale one (no-op unless this tab is the one
        // that syncs).
        const count = (data.participants || []).length;
        if (count > lastParticipantCount) reportNow().catch(() => {});
        // The heartbeat cadence depends on whether anybody else is in the room, but
        // the timer is armed by start() before the first fetch knows the roster:
        // a page that begins with an empty lastRoomState arms the 30s solo beat and
        // keeps it even after the roster arrives, so a freshly loaded tab reported
        // nothing for half a minute while playing steadily. Re-arm on the
        // transition only — rescheduling on every fetch would reset the timer every
        // couple of seconds and the heartbeat would never fire.
        const wasSoloBeat = lastParticipantCount <= 1;
        lastParticipantCount = count;
        if (wasSoloBeat !== (count <= 1)) scheduleReport();
        // Waiting on a stall is everyone's business (the host included);
        // following the host is only what members do.
        applyRoomWait(data);
        applyFollow(data);
        handleSeekRequests(data);
        noticeHostJump(data);
        onUpdate(data);
      } catch (err) {
        if (err.message === "sync-unavailable") {
          // Same rule as the report path: a dropped poll is counted, not
          // announced. The long poll makes this the common case, because every
          // navigation or tab close cancels one in flight.
          noteTransportFailure();
        } else {
          onError(err.message);
        }
      } finally {
        if (fetchInFlight === request) fetchInFlight = null;
      }
    }

    function hostEntry(roomState) {
      if (!roomState) return null;
      return (
        roomState.participants.find((p) => p.participantId === roomState.hostParticipantId) ||
        roomState.participants.find((p) => p.role === "host") ||
        null
      );
    }

    // ---- follow math (pure helpers, mirrored in tests/follow-sync.test.js) ----

    // Where the host is right now, given how stale their report is. Neither a
    // paused nor a buffering host is moving, so the age must not be added then.
    function hostPositionAt(state, ageSec) {
      const t = state && typeof state.currentTime === "number" ? state.currentTime : NaN;
      if (!Number.isFinite(t)) return null;
      if (state.paused || state.buffering) return t;
      const age = Number.isFinite(ageSec) && ageSec > 0 ? Math.min(ageSec, CONFIG.reportAgeMaxSec) : 0;
      // A host on 1.5× covers 1.5 seconds of video per second of wall clock, so
      // extrapolating at 1× quietly fell behind them and got corrected with a jump
      // every few seconds.
      const rate = Number(state.rate) > 0 && Number.isFinite(Number(state.rate)) ? Number(state.rate) : 1;
      return t + age * rate;
    }

    // Does the local player have to move? A manual seek is never overridden and
    // drift inside the tolerance is left alone.
    function needsAlign(target, localTime, toleranceSec, protectedSeek) {
      if (protectedSeek) return false;
      if (!Number.isFinite(target) || !Number.isFinite(localTime)) return false;
      return Math.abs(target - localTime) > toleranceSec;
    }

    // Tracks a host that went quiet and came back. Returns nothing; it raises the
    // notices the user needs and switches following back on when that is safe.
    //
    // `pendingHostResume` is what the panel turns into the 同步到房主 / 继续自己看
    // choice, so a member is never silently teleported after a long outage.
    let hostSilentSince = 0; // when the host's playback last went stale (0 = fine)
    let pendingHostResume = null;
    let hostOfflineNoticed = false;

    function recoverHostSignal(host, signal, silentForSec) {
      if (signal === "live") {
        if (hostSilentSince && host.state) {
          const gapSec = (Date.now() - hostSilentSince) / 1000;
          hostSilentSince = 0;
          hostOfflineNoticed = false;
          const local = localState();
          const resumedAt = hostPositionAt(host.state, 0);
          const driftSec =
            local && Number.isFinite(local.currentTime) && resumedAt !== null
              ? resumedAt - local.currentTime
              : NaN;
          const verdict = resumeVerdict(gapSec, driftSec, CONFIG);
          if (verdict.kind === "notice") {
            onNotice("房主已恢复", "info");
          } else if (verdict.kind === "ask") {
            // Held until the user answers: applyFollow will not touch the position
            // while this is set, so nothing moves behind their back.
            pendingHostResume = { driftSec: verdict.driftSec, at: Date.now(), host: host.state };
            onNotice("房主已恢复，进度与房主不一致", "warn");
          }
        }
        return;
      }
      // Still stale or gone: remember when it started so the gap is measured from
      // the last real report rather than from the moment we noticed. The signal
      // only turns stale once the report is already 3.5s old, so anchoring on
      // `Date.now()` here would under-count every outage by that much (plus a poll
      // interval) and could call a 95-second silence "short" — which is the one
      // branch where nobody gets asked before the position moves.
      if (!hostSilentSince) {
        const silentMs = Number.isFinite(silentForSec) ? silentForSec * 1000 : 0;
        hostSilentSince = Date.now() - silentMs;
      }
      // One bubble per outage, and only once it is long enough to matter.
      if (signal === "offline" && !hostOfflineNoticed) {
        hostOfflineNoticed = true;
        onNotice("房主已离线，进度不再同步", "warn");
      }
    }

    // How soon the next poll should happen. Everyone in a room with somebody
    // else polls fast: a member has to follow the host, and the host has to
    // notice a stalled member (or a jump request) quickly.
    function nextFetchDelayMs(ctx) {
      if (!ctx.inRoom) return CONFIG.fetchIntervalIdleMs;
      // A held request is its own timer: the moment it returns, ask again.
      if (ctx.longPoll) {
        const failures = Number(ctx.failures) || 0;
        // A refused connection fails instantly; without this the loop would hammer
        // a dead server several times a second. Same idea as an exponential
        // backoff, capped so a recovered server is noticed within seconds.
        return failures ? Math.min(8000, 300 * 2 ** (failures - 1)) : CONFIG.longPollRestartMs;
      }
      if (ctx.solo) return CONFIG.fetchIntervalSoloMs;
      // The host polls at the fast rate too: it is how a stalled member, a seek
      // request, a joiner and its own panel get noticed. On a self-hosted backend
      // a request is free, so this is no longer a trade-off.
      if (ctx.host) return CONFIG.fetchIntervalHostMs;
      // Fast polling only pays for itself when a host position can actually pull
      // us somewhere. The host never follows itself, and a member who is not
      // following (different video, auto-follow off) cannot be moved by a reply —
      // polling them at 1.5s is pure traffic for nothing.
      return ctx.following ? CONFIG.fetchIntervalActiveMs : CONFIG.fetchIntervalIdleMs;
    }

    // Hysteresis for the mismatch verdict: the panel only reacts to a verdict
    // that held for `steady` polls in a row, so a signal flapping between "same"
    // and "different" can never make the warning flicker. Mirrored in the tests.
    function nextMismatchState(showing, votes, sameVideo, steady) {
      const next = sameVideo
        ? { same: votes.same + 1, diff: 0 }
        : { same: 0, diff: votes.diff + 1 };
      if (showing) return { showing: next.same < steady, votes: next };
      return { showing: next.diff >= steady, votes: next };
    }

    function applyFollow(roomState) {
      const room = roomStore.get();
      if (!room || room.role === "host") {
        // Host never follows itself; clear any stale member-only state left
        // behind after a role transfer or switching rooms.
        mismatchVotes = { same: 0, diff: 0 };
        if (mismatchHost) {
          mismatchHost = null;
          onMismatch(null);
        }
        if (pendingHostResume) {
          pendingHostResume = null;
        }
        // The silence tracker is member-only too: a host transfer or a fresh
        // room must not later measure a new host's outage from an old one.
        hostSilentSince = 0;
        hostOfflineNoticed = false;
        return;
      }
      const cfg = settings.get();
      const host = hostEntry(roomState);
      if (!host) return;
      if (host.status === "left") {
        return;
      }
      if (!host.state || typeof host.state.currentTime !== "number") {
        noteFollowBail("房主没有上报播放位置");
        return;
      }
      // A host can keep the room alive from a page without a player. Its
      // heartbeat must not drive members back to the last video position.
      if (host.state.adapter === "no-video") {
        noteFollowBail("房主这一行写着「没有在驱动播放器」");
        return;
      }

      // How stale the host's *playback* report is. This is the raw age, NOT the
      // extrapolation-clamped one: the three-way decision below is about how long
      // we have been without news, and clamping it to the extrapolation cap hid
      // exactly that (every age over 3.5s looked identical).
      const rawAgeSec = playbackAgeSec(roomState, host) + responseTransitSec(roomState);
      const ageSec = Math.min(CONFIG.followExtrapolateMaxSec, rawAgeSec);
      // Where the host was when they last reported, advanced by no more than the
      // extrapolation cap. Past that cap this is a *guess that stops growing*, not
      // a position — see followSignalState.
      const target = hostPositionAt(host.state, ageSec);
      if (target === null) return;

      // Silence of any kind — reports or heartbeats — is what makes somebody gone.
      const presenceAge = presenceAgeSec(roomState, host);
      const signal = followSignalState(rawAgeSec, ageSec, presenceAge, CONFIG);
      recoverHostSignal(host, signal, rawAgeSec);

      const local = localState();
      if (local && !local.paused && autoplayBlocked) {
        // The browser is letting this tab play again — either the user clicked
        // or an earlier gesture finally counted. The hint has to go away on its
        // own: leaving it up would tell the user to fix something already fixed.
        clearAutoplayBlock("播放已经开始");
      }
      if (!local) {
        // A page without a video still needs the room's jump affordance. There
        // is no local playback state to compare, so treat the host's published
        // URL as the target and let the existing handoff flow open it.
        if (host.state.url) {
          const changed =
            !mismatchHost ||
            mismatchHost.url !== host.state.url ||
            mismatchHost.videoKey !== host.state.videoKey;
          mismatchHost = host.state;
          mismatchVotes = { same: 0, diff: CONFIG.mismatchSteadyPolls };
          if (changed) onMismatch(host.state);
        } else if (mismatchHost) {
          mismatchHost = null;
          mismatchVotes = { same: 0, diff: 0 };
          onMismatch(null);
        }
        return;
      }

      // Same-video gate. The *UI* verdict is debounced so a flapping signal
      // cannot make the panel flicker, but whether we follow is decided by the
      // immediate answer — a stray follow must never slip through just because
      // the warning had not been confirmed yet.
      //
      // Only the weak fallback needs that debounce: when both sides carry a
      // URL-derived key (`bili:BV…`, `url:host/path`) the answer cannot flap, and
      // waiting two polls for it is what made the jump button appear ~10s late
      // once the fast poll rate was reserved for tabs that are actually moving.
      const sameVideo = videoIdentity.isSameVideo(local, host.state);
      const steady = videoIdentity.reliableComparison(local, host.state) ? 1 : CONFIG.mismatchSteadyPolls;
      const verdict = nextMismatchState(Boolean(mismatchHost), mismatchVotes, sameVideo, steady);
      mismatchVotes = verdict.votes;
      if (verdict.showing) {
        // Keep the newest host state so the jump button follows the current URL.
        mismatchHost = host.state;
        if (verdict.votes.diff === steady) onMismatch(host.state);
      } else if (mismatchHost) {
        // Confirmed back on the same video: tell the panel to drop the warning.
        mismatchHost = null;
        onMismatch(null);
      }
      // A tab that is not the syncing one still computes the verdict above — that
      // is how its panel shows the warning and the jump button — but it must
      // never move its player: the user picked a different tab to be in charge.
      if (!ownsSync(room)) {
        noteFollowBail("本标签页没有在同步（另一个标签页在同步）");
        return;
      }
      // A different video normally means "do not follow at all" — unless the
      // member pressed 强制同步, i.e. declared that the two pages are the same
      // video and the timeline should be followed anyway.
      if (!sameVideo && !settings.get().forceSync) {
        noteFollowBail("本页与房主不是同一个视频");
        return;
      }
      if (lastFollowBail) {
        lastFollowBail = "";
        diagnostic("跟随已恢复");
      }

      // The host accepted our own request: stop protecting the drag right away
      // instead of waiting out the whole window.
      const acceptedOurRequest =
        Boolean(pendingRequest) && Math.abs(target - pendingRequest.time) <= CONFIG.seekRequestMatchSec;
      if (acceptedOurRequest) {
        pendingRequest = null;
        lastManualSeekAt = 0;
      }
      const protectedSeek = inSeekProtection();
      // A request needs a round trip to be honoured, and the member keeps playing
      // while it travels: by the time the host jumps, the member is a second or two
      // ahead. That sits exactly on the normal drift tolerance, so the offset was
      // never corrected and both sides stayed ~2s apart for the rest of the video.
      // The first alignment after an accepted request therefore uses the tighter
      // resume tolerance.
      const followTolerance = acceptedOurRequest ? CONFIG.resumeAlignSec : CONFIG.driftThresholdSec;

      // Follow play/pause — but never resume playback while the room is waiting
      // on somebody else's stall, and never on a host whose report has gone cold
      // (an old `paused` flag says nothing about now).
      //
      // While the report is stale we still mirror 播着/停着: that flag is coarse
      // and does not depend on where the host actually is, so half a minute later
      // it is usually still true. The *position* is a different matter and is
      // frozen (see canCorrectPosition below), so the alignment seeks are limited
      // to `live` — otherwise pausing a member onto a position the host left
      // minutes ago is exactly the backwards yank this state exists to prevent.
      if (signal !== "offline" && !waitingFor && cfg.followPlayPause && typeof host.state.paused === "boolean") {
        const canAlignOnToggle = signal === "live" && !pendingHostResume;
        if (host.state.paused) {
          if (!local.paused) {
            adapter.pause();
            // Align to where the host stopped, otherwise the seconds spent
            // waiting for this poll stay in the offset forever.
            if (canAlignOnToggle && needsAlign(target, local.currentTime, CONFIG.resumeAlignSec, protectedSeek)) {
              seekTo(target);
            }
          }
        } else if (local.paused) {
          // Align *before* resuming, for the same reason.
          if (canAlignOnToggle && needsAlign(target, local.currentTime, CONFIG.resumeAlignSec, protectedSeek)) {
            seekTo(target);
          }
          adapter.play();
        }
      } else if (local.paused && host.state.paused === false) {
        // The host is playing and we are not, yet the mirror above was skipped.
        // Without this line the panel looks healthy (position keeps moving via
        // the correction below) while playback never resumes, and every guess
        // about which gate fired is indistinguishable from the outside.
        diagnostic("房主在播放，但播放同步被跳过", {
          signal,
          waitingFor: waitingFor ? waitingFor.name : null,
          followPlayPause: cfg.followPlayPause,
          hostPausedKnown: typeof host.state.paused === "boolean",
          pendingHostResume: Boolean(pendingHostResume),
          rawAgeSec: Math.round(rawAgeSec * 100) / 100
        });
      }

      // Follow playback speed. This is what stops the member from being dragged
      // back every few seconds: at a different speed the two timelines diverge
      // continuously, and no amount of seek correction keeps up with that.
      //
      // It rides on the same switch as progress following on purpose — a member
      // who wants their own speed but is still being pulled to the host's
      // position is asking for a position fight, not a preference.
      const followRate = CONFIG.followRate && cfg.autoFollowProgress;
      if (followRate) {
        const hostRate = normalizeRateValue(host.state.rate);
        const localRate = normalizeRateValue(local.rate);
        if (rateWritable(Date.now(), lastManualRateAt, true) && !rateMatches(hostRate, localRate)) {
          if (setRate(hostRate)) {
            try {
              console.info(`[一起看] 跟随倍速：${localRate}× → ${hostRate}×`);
            } catch {
              /* ignore */
            }
          }
        }
      }

      // Follow progress with drift threshold + manual-seek protection.
      //
      // Only in the `live` state. While the host's report is stale the target is a
      // guess that has stopped advancing, so any difference against it is an
      // artefact of the silence rather than real drift — correcting it is what
      // used to yank members backwards during a heartbeat gap.
      const canCorrectPosition = signal === "live" && !pendingHostResume;
      if (cfg.autoFollowProgress && canCorrectPosition && needsAlign(target, local.currentTime, followTolerance, protectedSeek)) {
        // Only fires when a correction is actually made, so it is not noise: it is
        // the one line that says how a "member is ahead" report happened.
        try {
          console.info(
            `[一起看] 跟随跳转：房主上报 ${Number(host.state.currentTime).toFixed(1)}s + 外推 ${ageSec.toFixed(2)}s` +
              ` = ${target.toFixed(1)}s，本地 ${local.currentTime.toFixed(1)}s`
          );
        } catch {
          /* ignore */
        }
        seekTo(target);
      } else if (protectedSeek && cfg.autoFollowProgress) {
        // The one case that used to be invisible: the host is somewhere else and
        // we are deliberately not following. If this shows up while nobody is
        // dragging, the protection was armed by mistake — say so instead of
        // leaving "members are late" as a guess.
        const gap = target - local.currentTime;
        if (Math.abs(gap) > CONFIG.driftThresholdSec) {
          const left = Math.max(0, CONFIG.manualSeekProtectionMs - (Date.now() - lastManualSeekAt));
          try {
            console.info(`[一起看] 房主位置差 ${gap.toFixed(1)}s，处于拖动保护期（剩 ${left}ms），本次不跟随`);
          } catch {
            /* ignore */
          }
        }
      }
    }

    // Detect a host URL change before any local-video checks. A member may be on
    // a page without a player, or the host may briefly publish a state without a
    // currentTime while a SPA replaces its player. Neither case should prevent
    // automatic navigation when the host has changed videos.
    function maybeAutoOpenHostVideo(roomState, hadRoomState) {
      const room = roomStore.get();
      if (!room || room.role === "host") return false;
      const cfg = settings.get();
      const host = hostEntry(roomState);
      if (!host || !host.state || !host.state.url) return false;
      // Some players keep the same URL while changing the playlist item. Include
      // the player identity and metadata so the change is still observable.
      const sig = [
        host.state.videoKey,
        host.state.url,
        host.state.source
      ].map((value) => String(value || "")).join("|");
      const changed = Boolean(lastHostVideoSig && lastHostVideoSig !== sig);
      if (!hadRoomState || changed) {
        diagnostic("收到房主视频状态", {
          hadRoomState,
          changed,
          autoOpen: cfg.autoOpenHostVideo,
          forceSync: cfg.forceSync,
          previousSig: lastHostVideoSig,
          currentSig: sig,
          hostVideoKey: host.state.videoKey,
          hostUrl: host.state.url
        });
      }
      lastHostVideoSig = sig;
      // The first room response establishes the baseline. After that, use the
      // same video comparison as the mismatch panel. This keeps the automatic
      // action and the visible warning from disagreeing when a player changes
      // URL or identity between two polls.
      if (!hadRoomState || !cfg.autoOpenHostVideo) return false;
      const local = localState();
      if (local && videoIdentity.isSameVideo(local, host.state)) {
        diagnostic("自动跳转跳过：当前页已是同一视频", {
          localVideoKey: local.videoKey,
          hostVideoKey: host.state.videoKey
        });
        return false;
      }
      if (!changed || lastAutoOpenedHostSig === sig) {
        // Worth recording: "nothing happened" is the answer to half of all
        // "why did it not jump" reports, and just as often to "why did it jump".
        diagnostic("自动跳转跳过：本次不是新的视频状态", {
          changed,
          alreadyOpened: lastAutoOpenedHostSig === sig,
          lastAutoOpenedHostSig,
          sig
        });
        return false;
      }
      if (!ownsSync(room)) {
        const ownerTabId = syncOwner.ownerOf(room.roomId);
        const visibility = (() => { try { return document.visibilityState; } catch { return "?"; } })();
        const canFallback = (!ownerTabId || syncOwner.looksAbandoned()) && visibility === "visible";
        if (!canFallback) {
          diagnostic("自动跳转跳过：当前标签页未在同步", {
            ownerTabId: ownerTabId || "",
            visibility
          });
          return false;
        }
      }
      lastAutoOpenedHostSig = sig;
      diagnostic("触发自动跳转", {
        url: host.state.url,
        videoKey: host.state.videoKey,
        sig,
        previousSig: lastHostVideoSig
      });
      try {
        onHostVideoChange(host.state);
        diagnostic("自动跳转处理函数已返回");
      } catch (err) {
        diagnostic("自动跳转处理函数异常", { message: err && err.message, stack: err && err.stack });
      }
      return true;
    }

    // ---- co-op: waiting on stalls, and the host's "jump us here" decisions ----

    // The host can end a wait early; everyone honours the flag they broadcast.
    function hostSaysSkipWait(roomState) {
      const host = hostEntry(roomState);
      return Boolean(host && host.state && host.state.skipWait);
    }

    // Which participant (if anyone) the room should be waiting for. Pure, so it
    // is mirrored in the tests.
    function waitingParticipant(roomState, selfId, skipWait, freshSec) {
      if (skipWait || !roomState || !Array.isArray(roomState.participants)) return null;
      let best = null;
      for (const p of roomState.participants) {
        if (p.participantId === selfId) continue;
        if (!p.state || !p.state.buffering) continue;
        // A stale stall signal (that tab may be gone) must not freeze the room.
        if (playbackAgeSec(roomState, p) >= freshSec) continue;
        if (!best || Date.parse(p.updatedAt) > Date.parse(best.updatedAt)) best = p;
      }
      return best ? { participantId: best.participantId, name: best.displayName || "朋友" } : null;
    }

    // Everyone waits for a stalled participant — that is the point of watching
    // together. Only a pause we applied ourselves is ever undone.
    function applyRoomWait(roomState) {
      const room = roomStore.get();
      if (!room) return;
      const skip = skipWaitActive || hostSaysSkipWait(roomState);
      const waiting = waitingParticipant(roomState, room.participantId, skip, CONFIG.stallFreshSec);
      const local = adapter.getState();
      if (!local) return;
      const canControl = ownsSync(room);
      waitingFor = waiting;
      if (waiting) {
        if (canControl && !local.paused) {
          adapter.pause();
          pausedForWait = true;
        }
        return;
      }
      if (canControl && pausedForWait) {
        pausedForWait = false;
        adapter.play();
      }
      // The host's override has done its job only once nobody is *actually*
      // stalled. Deciding it from the `skip`-aware check above would clear it on
      // the very next poll, and everyone would pause again one tick later.
      if (
        room.role === "host" &&
        skipWaitActive &&
        !waitingParticipant(roomState, room.participantId, false, CONFIG.stallFreshSec)
      ) {
        skipWaitActive = false;
        reportNow().catch(() => {});
      }
    }

    function rememberRequest(id) {
      handledRequestIds.add(id);
      if (handledRequestIds.size > 50) {
        handledRequestIds = new Set([...handledRequestIds].slice(-25));
      }
    }

    // The freshest unhandled request from another participant. Only the host owns
    // this: a member must never be offered someone else's "jump us here" ask.
    function findSeekRequest(roomState) {
      const room = roomStore.get();
      if (!room || room.role !== "host") return null;
      if (!roomState || !Array.isArray(roomState.participants)) return null;
      const self = hostEntry(roomState);
      let best = null;
      for (const p of roomState.participants) {
        if (p.participantId === room.participantId) continue;
        const req = p.state && p.state.seekRequest;
        if (!req || !req.id || !Number.isFinite(Number(req.time))) continue;
        if (handledRequestIds.has(req.id)) continue;
        // Requests go stale: a drag from five minutes ago must not pop up now.
        if (playbackAgeSec(roomState, p) * 1000 >= CONFIG.seekRequestTtlMs) continue;
        // Also ignore requests from someone who is watching a different video:
        // their timeline has nothing to do with ours, so "jump to their 12:34"
        // would be meaningless. A participant who forced sync has declared the
        // two pages to be the same video, so their requests still count.
        const forced = Boolean(p.state.forceSync);
        if (!forced && self && self.state && !videoIdentity.isSameVideo(p.state, self.state)) continue;
        if (!best || Date.parse(p.updatedAt) > Date.parse(best.updatedAt)) {
          best = { id: req.id, time: Number(req.time), fromName: p.displayName || "朋友" };
        }
      }
      return best;
    }

    function handleSeekRequests(roomState) {
      const room = roomStore.get();
      if (!room || room.role !== "host") return;
      const req = findSeekRequest(roomState);
      if (!req) return;
      if (settings.get().seekRequestAutoAccept) {
        acceptSeekRequest(req.id, true);
        return;
      }
      if (req.id !== announcedRequestId) {
        announcedRequestId = req.id;
        onSeekRequest(req);
      }
    }

    function acceptSeekRequest(id, auto) {
      const room = roomStore.get();
      if (!room || room.role !== "host" || !ownsSync(room)) return false;
      const req = findSeekRequest(lastRoomState);
      if (!req || (id && req.id !== id)) return false;
      rememberRequest(req.id);
      announcedRequestId = "";
      seekTo(req.time);
      reportNow().catch(() => {});
      onSeekRequest({ ...req, accepted: true, auto: Boolean(auto) });
      return true;
    }

    function ignoreSeekRequest(id) {
      const req = findSeekRequest(lastRoomState);
      if (!req || (id && req.id !== id)) return false;
      rememberRequest(req.id);
      announcedRequestId = "";
      onSeekRequest({ ...req, ignored: true });
      return true;
    }

    // Host only: stop waiting for whoever is stuck and carry on.
    function skipWait() {
      skipWaitActive = true;
      if (waitingFor) {
        pausedForWait = false;
        adapter.play();
      }
      waitingFor = null;
      // Refresh the bar right away instead of waiting for the next poll.
      onUpdate(lastRoomState);
      reportNow().catch(() => {});
    }

    // Long polling needs a backend that can hold a request (server/). A Worker
    // answers at once, so the first reply without a `version` turns long polling
    // off for the session instead of spinning.
    let longPollUnsupported = false;
    let roomVersion = null; // version of the last response we saw
    let roomVersionRoomId = null; // ...and the room it belongs to
    let fetchFailStreak = 0;

    // Members wait; the host polls on a timer.
    //
    // The host must not hold: its panel, its participant count and its heartbeat
    // cadence are all fed by its own fetch results, and a held request is
    // deliberately not woken by the host's own report. Enabling it for the host
    // froze the panel, made the host believe it was alone (`reportDelayMs` reads
    // the last known roster) and dropped the heartbeat to 30s — which starved the
    // members too. Tried on 2026-11-03, reverted the same evening.
    function canLongPoll(room) {
      return Boolean(CONFIG.useLongPoll) && !longPollUnsupported && ownsSync(room) && room.role !== "host";
    }

    function fetchDelayContext() {
      const room = roomStore.get();
      const cfg = settings.get();
      const participants =
        (lastRoomState && Array.isArray(lastRoomState.participants) && lastRoomState.participants) || [];
      const solo = Boolean(lastRoomState) && participants.length <= 1;
      // Poll fast only when a reply can actually move this tab. A member who is
      // not following (different video, auto-follow off) is not moved by progress
      // alone, but play/pause sync still moves them — and so does an unsettled
      // mismatch verdict, which must not sit behind a 5s poll.
      const canBeMoved =
        Boolean(room) &&
        room.role !== "host" &&
        ((cfg.autoFollowProgress && !mismatchHost) || cfg.forceSync || cfg.followPlayPause);
      const verdictPending = mismatchVotes.diff > 0 || mismatchVotes.same > 0;
      return {
        inRoom: Boolean(room),
        solo,
        host: Boolean(room) && room.role === "host",
        following: canBeMoved || verdictPending,
        longPoll: canLongPoll(room),
        failures: fetchFailStreak
      };
    }

    function reportDelayMs() {
      const participants = (lastRoomState && lastRoomState.participants) || [];
      // Alone in the room, nobody can be pulled by our position, so the 5s
      // heartbeat is pure cost. A slow beat still keeps the row alive for the
      // next person who joins (and joining itself forces a fresh report).
      if (participants.length <= 1) return CONFIG.reportIntervalSoloMs;
      return CONFIG.reportIntervalMs;
    }

    // Self-rescheduling so each round can pick its own delay (see reportDelayMs).
    // Media events still report immediately; this is only the heartbeat.
    function scheduleReport() {
      if (!running) return;
      if (reportTimer) clearTimeout(reportTimer);
      reportTimer = setTimeout(async () => {
        reportTimer = null;
        if (!running) return;
        await reportNow().catch(() => {});
        scheduleReport();
      }, reportDelayMs());
    }

    // One poll at a time; each round decides how long to wait before the next.
    // A follower polls fast so a play/pause is noticed within ~1.5s, while a
    // host (or someone who is not following) stays on the cheap idle rate.
    function scheduleFetch() {
      if (!running) return;
      if (fetchTimer) clearTimeout(fetchTimer);
      fetchTimer = setTimeout(async () => {
        fetchTimer = null;
        if (!running) return;
        // A failure here is normal for a held request (tab closed, network moved),
        // so it is counted rather than surfaced: the backoff in nextFetchDelayMs
        // keeps a dead server from being hammered.
        try {
          await fetchNow();
          fetchFailStreak = 0;
        } catch {
          fetchFailStreak += 1;
        }
        scheduleFetch();
      }, nextFetchDelayMs(fetchDelayContext()));
    }

    function start() {
      stop();
      watchManualSeeks();
      running = true;
      lastBuffering = false;
      lastParticipantCount = 0;
      scheduleReport();
      scheduleFetch();
      // Watch our own playback for a stall. A *change* is reported at once
      // instead of waiting for the heartbeat, so the rest of the room can pause
      // within a second or two.
      stallTimer = setInterval(() => {
        const st = adapter.getState();
        if (!st) return;
        const buffering = Boolean(st.buffering);
        if (buffering !== lastBuffering) {
          lastBuffering = buffering;
          reportNow().catch(() => {});
        }
      }, CONFIG.stallSampleMs);
      // Background tabs throttle timers heavily; realign the moment we come back
      // to the foreground. A passive tab wants this just as much (its panel is
      // what shows the jump button).
      visibilityHandler = () => {
        if (document.visibilityState === "visible") fetchNow().catch(() => {});
      };
      document.addEventListener("visibilitychange", visibilityHandler);
      reportNow().catch(() => {});
      fetchNow().catch(() => {});
    }

    function stop() {
      running = false;
      // Invalidate any response that is still in flight. Its finally block uses
      // identity checks, so a new room can start a fresh request safely.
      fetchSeq += 1;
      fetchInFlight = null;
      // Drop the media-event hook too: a tab that is not reporting must never
      // react to its own play/pause/seek events. start() registers it again.
      adapter.onChange(() => {});
      if (reportTimer) clearInterval(reportTimer);
      if (fetchTimer) clearTimeout(fetchTimer);
      if (stallTimer) clearInterval(stallTimer);
      if (passiveTimer) clearInterval(passiveTimer);
      reportTimer = fetchTimer = stallTimer = passiveTimer = null;
      // This tab is about to report playback, which refreshes presence by itself.
      // Keeping the presence ping would double the traffic for the same fact.
      stopPing();
      waitingFor = null;
      pausedForWait = false;
      // These three describe one host's outage in one room. Carrying them into the
      // next room would render a stale resume bar whose 同步到房主 button seeks to a
      // position that belongs to a video this tab is not even showing, and would
      // swallow the first offline bubble of the new room.
      hostSilentSince = 0;
      pendingHostResume = null;
      hostOfflineNoticed = false;
      if (visibilityHandler) {
        document.removeEventListener("visibilitychange", visibilityHandler);
        visibilityHandler = null;
      }
    }

    // The user explicitly asked *this* tab to be the one that syncs (the panel's
    // 「同步当前视频」 button, or creating a room). Recording it in shared storage
    // is what makes every other tab — on any site — stand down.
    async function activate() {
      const room = roomStore.get();
      if (!room) return false;
      // A duplicated tab can inherit sessionStorage, including the tab id of
      // the current syncing page. Re-check identity before every manual
      // takeover so a quick click cannot make both copies report at once.
      const reallyMine = await syncOwner.confirmTabIdentity(CONFIG.tabProbeMs);
      if (!reallyMine) return false;
      syncOwner.claim(room.roomId);
      start();
      onUpdate(lastRoomState);
      return true;
    }

    // On load we report only if this same tab was the syncing one before the
    // reload (the tab id lives in sessionStorage, so F5 keeps it) — or if the user
    // just pressed 「跳转到一起看的视频」 in another tab and this is the page that
    // opened. Any other tab stays passive: it shows the room and waits to be
    // chosen, and it never inherits the job.
    async function activateOnLoad() {
      const room = roomStore.get();
      if (!room) return;
      diagnostic("页面加载后检查同步接管", {
        roomId: room.roomId,
        role: room.role,
        owner: syncOwner.isOwner(room.roomId),
        url: location.href
      });
      // Only a tab that believes it is the chosen one has to prove it: everything
      // else is passive anyway, and waiting would just delay its panel.
      if (syncOwner.isOwner(room.roomId)) {
        const reallyMine = await syncOwner.confirmTabIdentity(CONFIG.tabProbeMs);
        if (!reallyMine) {
          // A duplicated tab copied our identity. The probe already replaced the id,
          // so this page is simply a passive viewer now — the original keeps syncing.
          console.info("[一起看] 这个标签是复制出来的副本，已让出同步（原标签继续）");
          startPassivePoll();
          onUpdate(lastRoomState);
          return;
        }
        activate();
        return;
      }
      // GM storage events can arrive just after the new page starts. Retry the
      // one-shot handoff briefly before settling into passive mode.
      const sameHandoffPage = (a, b) => {
        try {
          const x = new URL(a);
          const y = new URL(b);
          if (/bilibili\.com$/i.test(x.hostname) && /bilibili\.com$/i.test(y.hostname)) {
            const xKey = videoIdentity.computeVideoKey(x.href, {});
            const yKey = videoIdentity.computeVideoKey(y.href, {});
            if (xKey && yKey) return xKey === yKey;
          }
          const path = (value) => value.replace(/\/{2,}/g, "/").replace(/\/$/, "") || "/";
          return x.origin === y.origin && path(x.pathname) === path(y.pathname);
        } catch {
          return false;
        }
      };
      const takeSessionHandoff = () => {
        try {
          const raw = sessionStorage.getItem(CONFIG.handoffSessionKey);
          if (!raw) return false;
          const handoff = JSON.parse(raw);
          if (!handoff || handoff.roomId !== room.roomId || !handoff.url) return false;
          if (Date.now() - (Number(handoff.at) || 0) > CONFIG.handoffTtlMs) {
            sessionStorage.removeItem(CONFIG.handoffSessionKey);
            return false;
          }
          if (!sameHandoffPage(handoff.url, location.href)) return false;
          sessionStorage.removeItem(CONFIG.handoffSessionKey);
          diagnostic("通过当前标签页兜底标记接管同步", {
            roomId: room.roomId,
            expected: handoff.url,
            actual: location.href
          });
          return true;
        } catch {
          return false;
        }
      };
      const takeHandoff = () => {
        const shared = syncOwner.takeHandoff(room.roomId, location.href);
        if (shared) {
          try { sessionStorage.removeItem(CONFIG.handoffSessionKey); } catch { /* ignore */ }
          return true;
        }
        return takeSessionHandoff();
      };
      if (takeHandoff()) {
        diagnostic("页面加载后立即接管同步");
        activate();
        return;
      }
      let handoffAttempts = 0;
      const handoffTimer = setInterval(() => {
        if (takeHandoff()) {
          clearInterval(handoffTimer);
          diagnostic("页面加载后延迟接管同步", { attempts: handoffAttempts + 1 });
          activate();
          return;
        }
        if (++handoffAttempts >= 10) {
          clearInterval(handoffTimer);
          diagnostic("页面加载后接管失败，转为被动标签页", {
            attempts: handoffAttempts,
            url: location.href
          });
          startPassivePoll();
          onUpdate(lastRoomState);
        }
      }, 250);
    }

    // 「跳转到一起看的视频」: hand the job to the tab we are about to open for the
    // shared video (and only to it — it proves it is that tab by landing on the
    // recorded URL). Then stop reporting here.
    function releaseForHandoff(url) {
      const room = roomStore.get();
      diagnostic("准备把同步交给新标签页", { roomId: room && room.roomId, url });
      if (room) syncOwner.handOff(room.roomId, url);
      stop();
      startPassivePoll();
      onUpdate(lastRoomState);
    }

    // Stop reporting/following but keep room membership so the tab can be
    // re-activated later (another tab took over, or the user left the room).
    function leaveRoom() {
      const room = roomStore.get();
      if (room) syncOwner.release(room.roomId);
      stop();
      pendingRequest = null;
      skipWaitActive = false;
      announcedRequestId = "";
      handledRequestIds = new Set();
      waitingFor = null;
      lastHostVideoSig = "";
      lastAutoOpenedHostSig = "";
      lastPublishedState = null;
      lastRoomState = null;
      pendingHostResume = null;
      mismatchVotes = { same: 0, diff: 0 };
      if (mismatchHost) {
        mismatchHost = null;
        onMismatch(null);
      }
    }

    function deactivate() {
      // Say "still here, just not driving anything" on the way out of syncing.
      // Every stand-down goes through here — another tab took over, the role was
      // transferred away, the tab is closing — and the row has to stop claiming a
      // player or the panel will call it 「延迟」 until the idle fallback fires.
      announceIdle("deactivate");
      stop();
      // Give the shared record back. Without this the record keeps naming this tab
      // and its heartbeat keeps the timestamp fresh, so every other tab is told
      // 「同步正在另一个标签页进行」 forever — including this one, about itself.
      // `release` only writes when this tab really is the recorded owner, so it is
      // safe to call unconditionally.
      const stale = roomStore.get();
      if (stale) syncOwner.release(stale.roomId);
      // A standby tab is not following anybody, so "not the same video, follow
      // paused" would be misleading. It is recomputed when we take over again.
      mismatchVotes = { same: 0, diff: 0 };
      if (mismatchHost) {
        mismatchHost = null;
        onMismatch(null);
      }
    }

    // The single invariant of the cross-tab design: only the tab that owns sync may
    // report or move its player. `running` says "this tab was told to sync", the
    // shared record says "it is still this tab's job" — both must hold.
    function ownsSync(room) {
      const r = room || roomStore.get();
      return Boolean(r) && running && syncOwner.isOwner(r.roomId);
    }

    // A stand-down notice can be missed (manager quirks, a suspended timer), so the
    // record is also re-read locally on every poll: this makes the invariant hold
    // within one poll even if the notification never arrives.
    function reconcileOwnership(room) {
      if (!running) return true;
      if (syncOwner.isOwner(room.roomId)) return true;
      releaseReporting("同步已由另一个标签接管（本地复核发现）");
      return false;
    }

    // Somebody else took the job (possibly a tab on another site, which is the
    // only reason this needs to travel through the manager's shared storage).
    // Stand down and keep showing the room.
    syncOwner.onChange((info) => {
      const room = roomStore.get();
      if (!room) return;
      // Still ours: nothing to do. This branch is also reached for our own writes
      // (managers may report them too, and the heartbeat writes every few seconds),
      // so it must stay free of side effects — re-rendering the panel here would
      // rebuild it every heartbeat.
      if (syncOwner.isOwner(room.roomId)) return;
      releaseReporting("另一个标签接管（" + ((info && info.via) || "通知") + "）");
    });

    // Stop reporting, keep showing the room. Shared by the notification path and
    // the local re-check above.
    function releaseReporting(why) {
      if (!running) return;
      console.info(`[一起看] ${why}：本标签让出同步`);
      // deactivate() sends the 「still here, not driving anything」 report; see
      // announceIdle.
      deactivate();
      startPassivePoll();
      onUpdate(lastRoomState);
    }

    // Last gasp. A closing tab cannot report a departure (a reload looks the same),
    // but it *can* stop claiming a player — and the generation number means a
    // request that arrives after another tab has taken over is dropped by the
    // server's epoch guard instead of overwriting newer playback.
    window.addEventListener("pagehide", (ev) => {
      const persisted = Boolean(ev && ev.persisted);
      const room = roomStore.get();
      if (room) diagnostic("页面卸载", { persisted, url: location.href });
      if (persisted) return;
      // Deliberately *not* releasing the jump claim here. The claim exists to
      // cover exactly the moment this page is being unloaded while a sibling tab
      // is deciding what to do; releasing on the way out would reopen the window
      // that causes the second navigation. Its short TTL expires it instead.
      diagLog.flush();
      if (!room) return;
      if (!ownsSync(room)) {
        // This tab is not driving anything, but the shared record may still name
        // it — an idle tab that stopped syncing without handing off. Give it back,
        // otherwise every tab (this one included) is told 「同步正在另一个标签页
        // 进行」 about a tab that is doing nothing.
        syncOwner.release(room.roomId);
        return;
      }
      syncOwner.announceLeaving({
        roomId: room.roomId,
        participantId: room.participantId,
        epoch: syncOwner.ownerEpoch(room.roomId)
      });
      // Read the generation number before releasing: the idle report has to carry
      // the one this tab was publishing with.
      announceIdle("pagehide");
      syncOwner.release(room.roomId);
    });

    // Another tab of the same person was driving the player and is unloading. Its
    // own request may be lost (the page is already being torn down), so deliver the
    // same message for it: all tabs of one person share one participant row and one
    // set of credentials. Only when we are *not* driving — a syncing tab must never
    // overwrite its own live position with "no player".
    syncOwner.onOwnerLeaving((msg) => {
      const room = roomStore.get();
      if (!room || !msg || msg.roomId !== room.roomId) return;
      if (ownsSync(room)) return;
      // The dead tab is gone from the shared record too (it released on its way
      // out), so `announceIdle` would refuse; speak on its behalf with its own
      // generation number.
      announceIdle("owner-leaving", { onBehalfOf: true, epoch: msg.epoch });
    });

    // Restored from the back/forward cache: re-read who owns sync instead of
    // assuming it is still us (another tab may have taken over while this page
    // was parked).
    window.addEventListener("pageshow", (ev) => {
      if (!ev.persisted || !roomStore.get()) return;
      activateOnLoad();
    });

    return {
      start,
      stop,
      activate,
      activateOnLoad,
      releaseForHandoff,
      leaveRoom,
      deactivate,
      startPassivePoll,
      // "This tab is the one that syncs" — the panel uses it to decide between
      // the normal view and the 「同步当前视频」 prompt.
      isActive: () => running,
      ownerLooksAbandoned: () => syncOwner.looksAbandoned(),
      // Which tab currently owns sync for this room, or null when nobody does (the
      // state a member is in right after joining).
      ownerTabId: () => {
        const room = roomStore.get();
        return room ? syncOwner.ownerOf(room.roomId) : null;
      },
      // Whether the recorded owner is *this* tab. If it is, yet sync is not
      // running here, the record is a leftover — and the panel must not tell the
      // user "another tab is syncing" about a tab that is doing nothing.
      ownerIsThisTab: () => {
        const room = roomStore.get();
        return Boolean(room) && syncOwner.ownerOf(room.roomId) === syncOwner.tabId;
      },
      reportNow,
      fetchNow,
      announceIdle,
      markManualSeek,
      pauseLocal() {
        adapter.pause();
      },
      getMismatchHost: () => mismatchHost,
      // The panel shows the 「点一下这个标签页」 bar while this is true, and it
      // stays up until playback really starts — a notice that expires in four
      // seconds is the one hint a user cannot act on in time.
      autoplayBlocked: () => autoplayBlocked,
      // Public read of the rate protection window, so the panel can say why the
      // speed is not the host's right now instead of looking stuck.
      manualRateProtectionLeftMs() {
        return Math.max(0, CONFIG.rateFollowProtectionMs - (Date.now() - lastManualRateAt));
      },
      jumpToHost() {
        const host = hostEntry(lastRoomState);
        if (host && host.state && typeof host.state.currentTime === "number") {
          const age = Math.min(
            CONFIG.reportAgeMaxSec,
            playbackAgeSec(lastRoomState, host) + responseTransitSec(lastRoomState)
          );
          seekTo(hostPositionAt(host.state, age) ?? host.state.currentTime);
          markManualSeek();
        }
      },
      // Host-side: the pending "jump us here" request, and what to do with it.
      getSeekRequest: () => findSeekRequest(lastRoomState),
      acceptSeekRequest: (id) => acceptSeekRequest(id, false),
      ignoreSeekRequest,
      // Everyone: who the room is waiting on, and the host's override.
      getWaitingFor: () => waitingFor,
      skipWait,
      detectVideo: () => adapter.detect(),
      getLocalState: localState,
      getRoomState: () => lastRoomState,
      set onUpdate(fn) {
        onUpdate = fn;
      },
      set onError(fn) {
        onError = fn;
      },
      set onMismatch(fn) {
        onMismatch = fn;
      },
      set onHostVideoChange(fn) {
        onHostVideoChange = fn;
      },
      set onSeekRequest(fn) {
        onSeekRequest = fn;
      },
      set onNotice(fn) {
        onNotice = fn;
      },
      // The host resumed after a long outage and the two sides disagree. The panel
      // turns this into 同步到房主 / 继续自己看; null means nothing to ask.
      getPendingHostResume: () => pendingHostResume,
      resolveHostResume(accept) {
        const pending = pendingHostResume;
        pendingHostResume = null;
        if (!pending) return;
        if (!accept) return;
        // `pending.host` was captured when the host's first report after the
        // outage arrived. Pressing the button ten seconds later must not replay
        // the position from ten seconds ago, so extrapolate by the elapsed time —
        // hostPositionAt caps that at reportAgeMaxSec, same as a manual jump.
        const ageSec = Math.max(0, (Date.now() - (pending.at || Date.now())) / 1000);
        const target = hostPositionAt(pending.host, ageSec);
        if (target !== null) seekTo(target);
      }
    };
  })();

  // ===========================================================================
  // Shared verdicts: three states of "how well do we know where the host is now"
  // ===========================================================================
  //
  // These live at module level on purpose. They used to sit inside `syncEngine`,
  // and `buildRoomPanel` — which lives inside `panelUi`, a sibling closure — called
  // one of them. That is a ReferenceError at render time, and because the panel
  // rebuilds on every room poll it threw on every single frame: the panel froze on
  // whatever it had shown first, which read as "接管了还是显示未同步". Slice-based
  // unit tests could not see it because they re-execute the function body on its
  // own, where the name resolves fine. Keep them here, above both closures.
  //
  //   live      playback age <= followExtrapolateMaxSec → extrapolate and correct
  //             normally
  //   stale     beyond that, while the host is still around → we have NO usable
  //             position: the target stopped advancing while the member kept
  //             playing, so any difference is an artefact of the silence, not of
  //             drift. Correct nothing at all. (Correcting "just the lag" cannot
  //             work: with only an old snapshot, "member is ahead" is equally
  //             consistent with a normal member and with one that stalled, so
  //             there is no way to tell which way to move.) A host who is present
  //             but not driving any player lands here, and that is the point.
  //   offline   nothing heard from them for the whole presence window → they are
  //             gone; stop following, stop mirroring play/pause, and leave the
  //             member playing.
  function followSignalState(rawAgeSec, clampedAgeSec, presenceAgeSec, cfg) {
    if (!Number.isFinite(rawAgeSec)) return "live";
    // Gone is decided by silence of every kind, not by the playback report
    // alone: a host who is still sending heartbeats has not gone anywhere.
    if (Number.isFinite(presenceAgeSec) && presenceAgeSec * 1000 > cfg.presenceWindowMs) return "offline";
    if (rawAgeSec > clampedAgeSec + 0.01) return "stale";
    return "live";
  }

  // The same three words, decided on a different threshold — and this is the
  // one the panel labels with.
  //
  // `followSignalState` answers "may I move somebody's player towards this
  // position?". Anything past the extrapolation cap is unusable for that, so
  // 3.5s is right there. It is NOT right for answering "is this person still
  // syncing?", which is a question about whether reports are arriving at all:
  // reports are 3s apart, so 3.5s left 0.5s of margin and every slightly late
  // heartbeat relabelled a perfectly healthy host as 「未同步」.
  // `frozen` = the snapshot says paused or buffering, so the position cannot
  // drift no matter how old it is. Labelling that 「延迟」 was noise: nothing is
  // lost by being behind a player that is not moving. Being *behind* is only a
  // thing while somebody is actually playing past us.
  function playbackLabelSignal(rawAgeSec, presenceAgeSec, cfg, frozen) {
    if (Number.isFinite(presenceAgeSec) && presenceAgeSec * 1000 > cfg.presenceWindowMs) return "offline";
    if (!Number.isFinite(rawAgeSec)) return "live";
    if (frozen) return "live";
    if (rawAgeSec * 1000 > cfg.playbackLabelStaleMs) return "stale";
    return "live";
  }

  // What one published snapshot can tell us about somebody's playback. Shared by
  // the host status bar and by every roster row, so the two can never disagree.
  //
  //   null      — no player at all. Either they never published a position (a
  //               player-less page reports `adapter: "no-video"`), or the last one
  //               is older than `playbackIdleFallbackMs`, which means the tab that
  //               published it is gone: a live tab keeps re-stamping `syncedAt`
  //               every few seconds even while paused, because the report timer
  //               does not care about playback. This is the case the panel used to
  //               get wrong — a closed syncing tab left its last position behind,
  //               so the row could never say 「未同步」 and said 「延迟」 forever.
  //   { ageSec, frozen } — there is a position; `frozen` says the snapshot was
  //               paused or buffering, so that position cannot drift no matter how
  //               old the snapshot is.
  function playbackFacts(state, roomState, cfg) {
    const st = state || {};
    if (st.adapter === "no-video" || typeof st.currentTime !== "number") return null;
    const syncedAt = Date.parse(st.syncedAt);
    if (!Number.isFinite(syncedAt)) return null; // never published playback
    const serverNow = Date.parse((roomState && roomState.serverTime) || "");
    const reference = Number.isFinite(serverNow) ? serverNow : Date.now();
    const ageSec = Math.max(0, (reference - syncedAt) / 1000);
    if (ageSec * 1000 > cfg.playbackIdleFallbackMs) return null;
    return { ageSec, frozen: st.paused === true || st.buffering === true };
  }

  // A host report that arrives broken off is not the same as one that was never
  // interrupted: after a long silence the member has legitimately moved on, so
  // resuming must not yank them back. Short gaps stay silent (that is the normal
  // jitter of a heartbeat); long ones ask first.
  function resumeVerdict(gapSec, driftSec, cfg) {
    if (gapSec * 1000 <= cfg.presenceWindowMs) return { kind: "silent" };
    if (!Number.isFinite(driftSec) || Math.abs(driftSec) <= cfg.driftThresholdSec) return { kind: "notice" };
    return { kind: "ask", driftSec };
  }

  // ===========================================================================
  // Module: panelUi
  // ===========================================================================
  const panelUi = (() => {
    const css = `
      #wp-root { position: fixed; right: 16px; bottom: 96px; z-index: 2147483647;
        font: 13px/1.45 -apple-system, system-ui, "PingFang SC", "Microsoft YaHei",
          "Segoe UI", sans-serif; color: #1b2130; }
      #wp-root * { box-sizing: border-box; }

      /* ---- surfaces: solid white, so the panel reads correctly on light pages ---- */
      .wp-glass {
        background: #fff;
        border: 1px solid rgba(15,23,42,.08);
        box-shadow: 0 18px 44px rgba(15,23,42,.16), 0 2px 8px rgba(15,23,42,.06);
      }

      /* ---- bubbles: the panel is optional, these are not ---- */
      /* Width hugs the text (max-content), capped so long messages still wrap. */
      #wp-toast { position: absolute; right: 0; bottom: 54px; width: max-content;
        max-width: min(304px, calc(100vw - 32px));
        display: none; flex-direction: column; gap: 4px; padding: 10px 12px;
        border-radius: 14px; font-size: 12.5px; color: #1b2130; }
      #wp-toast.show { display: flex; }
      #wp-toast.tone-warn { background: #fffaef; border-color: rgba(217,119,6,.34); }
      #wp-toast.tone-error { background: #fff5f5; border-color: rgba(220,38,38,.30); }
      /* One button per line: the bubble is narrow, so stacking reads better. */
      .wp-toast-actions { display: flex; flex-direction: column; gap: 6px; margin-top: 8px; }
      .wp-toast-actions button { font-family: inherit; line-height: 1.45; white-space: nowrap;
        width: 100%; border-radius: 9px; cursor: pointer; font-size: 12px; padding: 6px 10px;
        background: #f5f7fb; color: #4a5568; border: 1px solid #e3e8f0;
        transition: background .15s, color .15s, border-color .15s; }
      .wp-toast-actions button:hover { background: #eef2f8; border-color: #d5dde9; color: #171c26; }
      .wp-toast-actions button.primary { background: linear-gradient(150deg, #6d8bff, #2b6cff);
        color: #fff; border-color: rgba(43,108,255,.30); font-weight: 600; }
      .wp-toast-actions button.primary:hover { filter: brightness(1.07); }
      #wp-update { position: absolute; right: 0; bottom: 54px; width: 304px; display: none;
        flex-direction: column; gap: 8px; padding: 12px; border-radius: 14px;
        color: #1b2130; background: #fffdf7; border-color: rgba(217,119,6,.32); }
      #wp-update.show { display: flex; }
      #wp-update strong { font-size: 12.5px; }
      #wp-update p { margin: 0; font-size: 11.5px; color: #6b7280; }
      .wp-update-actions { display: flex; gap: 7px; }
      .wp-update-actions button { flex: 1 1 0; font-family: inherit; font-size: 11.5px;
        border-radius: 8px; padding: 6px 8px; cursor: pointer; }
      .wp-update-actions .primary { color: #fff; background: #d97706; border: 1px solid #b45309; }
      .wp-update-actions .secondary { color: #92400e; background: #fff7ed; border: 1px solid #fed7aa; }

      /* ---- floating action button ---- */
      #wp-fab { width: 44px; height: 44px; border-radius: 50%; color: #fff;
        border: 1px solid rgba(255,255,255,.20); cursor: pointer;
        background: linear-gradient(150deg, #6d8bff, #2b6cff);
        box-shadow: 0 10px 28px rgba(43,108,255,.42), inset 0 1px 0 rgba(255,255,255,.38);
        -webkit-backdrop-filter: blur(14px); backdrop-filter: blur(14px);
        opacity: .66; transition: opacity .18s, transform .18s, box-shadow .18s,
          visibility .18s;
        display: flex; align-items: center; justify-content: center; font-size: 19px; }
      #wp-fab:hover { opacity: 1; transform: translateY(-2px); }
      #wp-fab svg { display: block; flex: 0 0 auto; margin-top: -1px;
        filter: drop-shadow(0 1px 2px rgba(0,0,0,.35)); }
      #wp-fab.in-room { background: linear-gradient(150deg, #45e39d, #1f9e57);
        box-shadow: 0 10px 28px rgba(31,158,87,.44), inset 0 1px 0 rgba(255,255,255,.34); }
      #wp-fab.error { background: linear-gradient(150deg, #ff7d6d, #c0392b);
        box-shadow: 0 10px 28px rgba(192,57,43,.44), inset 0 1px 0 rgba(255,255,255,.34); }
      /* The mode menu opens downward and lands on the FAB's spot — tuck the
         button away so the two never stack half-on-half. */
      #wp-fab.tucked { opacity: 0; visibility: hidden; }

      /* ---- panel shell ---- */
      #wp-panel { position: absolute; right: 0; bottom: 54px; width: 304px;
        border-radius: 18px; overflow: hidden; padding: 0; display: none; }
      #wp-panel.open { display: block; }
      #wp-panel::before { content: ""; position: absolute; top: -66px; left: -54px;
        width: 210px; height: 190px; border-radius: 50%; pointer-events: none;
        background: radial-gradient(closest-side, rgba(43,108,255,.10), rgba(43,108,255,0)); }
      #wp-body { position: relative; z-index: 1; padding: 15px 15px 16px; }
      #wp-panel h4 { margin: 0 0 4px; font-size: 13.5px; font-weight: 650;
        display: flex; align-items: center; gap: 8px; }
      #wp-panel h4 .wp-h-actions { margin-left: auto; display: flex; gap: 6px; }
      #wp-panel .wp-panel-head { display: flex; align-items: center; gap: 8px; min-height: 36px; margin: 0 0 2px; }
      #wp-panel .wp-panel-title { display: flex; align-items: center; gap: 8px; min-width: 0; font-size: 15px; font-weight: 700; }
      #wp-panel .wp-panel-head .wp-h-actions { margin-left: auto; display: flex; align-items: center; gap: 6px; }
      #wp-panel .wp-panel-head .wp-h-actions > button { height: 32px !important; min-height: 32px !important;
        box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; }
      #wp-panel button.wp-icon-button { width: 32px; height: 32px; display: grid; place-items: center; padding: 0 !important;
        border-radius: 10px; }
      #wp-panel button.wp-icon-button svg { display: block; width: 14px; height: 14px; }
      #wp-panel .wp-sub { color: #657085; font-size: 12px; line-height: 1.5; margin: 1px 0 13px; }
      #wp-panel .wp-inline-notice { margin: 0 0 10px; padding: 8px 10px;
        border: 1px solid rgba(43,108,255,.22); border-radius: 10px;
        color: #2c4bbf; background: rgba(43,108,255,.07); font-size: 11.5px; }
      #wp-panel .wp-inline-notice.tone-warn { color: #8a5a08;
        border-color: rgba(217,119,6,.28); background: rgba(245,158,11,.12); }
      #wp-panel .wp-inline-notice.tone-error { color: #b42318;
        border-color: rgba(220,38,38,.30); background: #fff5f5; }
      #wp-panel .wp-idle-form { display: flex; flex-direction: column; gap: 9px; }
      #wp-panel .wp-idle-form .row { margin: 0; }
      #wp-panel .wp-idle-form .wp-input-error { margin: -5px 0 -2px; }
      #wp-panel .wp-idle-create { display: flex; flex-direction: column; gap: 9px; }
      #wp-panel .wp-idle-divider { display: flex; align-items: center; gap: 9px; margin: 1px 0; color: #a3adbc; font-size: 10.5px; }
      #wp-panel .wp-idle-divider::before, #wp-panel .wp-idle-divider::after { content: ""; height: 1px; flex: 1 1 auto; background: #e7ebf2; }
      #wp-panel .wp-idle-join { display: flex; align-items: center; gap: 8px; }
      #wp-panel .wp-idle-join input { min-width: 0; }
      #wp-panel .wp-idle-join button { min-width: 52px; }
      #wp-panel .wp-idle-resume { margin-top: 1px; }
      #wp-panel .wp-idle-resume button { width: 100%; color: #657085; background: #f8f9fc; border-color: #e5eaf2; }
      .wp-connection { display: flex; align-items: center; justify-content: space-between; gap: 8px;
        margin: 7px 0 9px; padding: 7px 9px; border-radius: 9px; font-size: 11.5px;
        color: #9a3412; background: #fff7ed; border: 1px solid rgba(234,88,12,.18); }
      .wp-connection button { flex: 0 0 auto; padding: 3px 8px; font-size: 11px; }
      #wp-panel .row { display: flex; align-items: center; gap: 8px; margin: 8px 0; }
      #wp-panel button.wp-back { appearance: none; -webkit-appearance: none; width: 28px; height: 28px;
        display: grid; place-items: center; padding: 0 !important; margin: 0; border: 0 !important;
        border-radius: 8px !important; background: transparent !important; box-shadow: none !important;
        color: #5b6472 !important; font-size: 0; line-height: 0 !important; cursor: pointer; }
      #wp-panel button.wp-back:hover { background: #f1f4f9 !important; color: #1b2130 !important; }
      #wp-panel .wp-back svg { display: block; width: 15px; height: 15px; }
      #wp-panel .wp-settings-row { display: flex; align-items: center; gap: 12px; min-height: 38px;
        padding: 7px 0; border-bottom: 1px solid rgba(15,23,42,.07); font-size: 12px; }
      #wp-panel .wp-settings-label { flex: 1 1 auto; min-width: 0; color: #2f3746; }
      #wp-panel .wp-settings-control { flex: 0 0 auto; display: flex; align-items: center; justify-content: flex-end; }
      #wp-panel .wp-settings-control button { padding: 4px 9px; font-size: 11.5px; }
      #wp-panel .wp-settings-select { width: 132px; }
      #wp-panel .wp-settings-control > button.ghost {
        min-height: 28px; padding: 3px 9px; border-radius: 8px; font-size: 11px;
        line-height: 1.25; }
      #wp-panel .wp-settings-control > button.ghost:hover {
        background: #eef2f8; border-color: #d5dde9; }
      #wp-panel .wp-settings-select .wp-select-trigger {
        min-height: 30px; padding: 5px 9px; border-radius: 8px; font-size: 11.5px;
        line-height: 1.25; }
      #wp-panel .wp-settings-select .wp-listbox { font-size: 11.5px; }
      #wp-panel .wp-settings-actions { gap: 6px; }
      #wp-panel .wp-settings-actions button[disabled] { opacity: .45; cursor: default; }
      #wp-panel .wp-settings-sub { display: block; margin-top: 1px; color: #8a93a6;
        font-size: 10.5px; font-weight: 400; }
      #wp-panel .wp-version { color: #6b7280; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
      #wp-panel .wp-field-hint a { color: #2b6cff; text-decoration: none; margin-left: 3px; }
      #wp-panel .wp-settings-hint { margin: 5px 0 7px; }
      #wp-panel .wp-blocked-sites { margin: 14px 0 3px; padding-top: 0; }
      #wp-panel .wp-blocked-sites-title { display: flex; align-items: center; justify-content: space-between;
        gap: 8px; color: #2f3746; font-size: 12.5px; font-weight: 650; margin: 0 0 7px; }
      #wp-panel .wp-blocked-empty { color: #8a93a6; font-size: 11.5px; padding: 5px 0 7px; }
      #wp-panel .wp-blocked-list { max-height: 156px; overflow-y: auto; overscroll-behavior: contain;
        padding-right: 4px; margin-right: -4px; scrollbar-width: thin;
        scrollbar-color: rgba(15,23,42,.18) transparent; }
      #wp-panel .wp-blocked-list::-webkit-scrollbar { width: 5px; }
      #wp-panel .wp-blocked-list::-webkit-scrollbar-track { background: transparent; }
      #wp-panel .wp-blocked-list::-webkit-scrollbar-thumb { background: rgba(15,23,42,.16); border-radius: 99px; }
      #wp-panel .wp-blocked-list::-webkit-scrollbar-thumb:hover { background: rgba(15,23,42,.28); }
      #wp-panel .wp-blocked-row { display: flex; align-items: center; gap: 8px; padding: 6px 0; border-bottom: 1px solid rgba(15,23,42,.07); }
      #wp-panel .wp-blocked-row:last-child { border-bottom: 0; }
      #wp-panel .wp-blocked-host { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #4a5568; font-size: 11.5px; }
      #wp-panel .wp-blocked-row button { flex: 0 0 auto; display: grid; place-items: center;
        width: 26px; height: 26px; min-height: 26px; padding: 0;
        border: 0 !important; border-radius: 8px; background: transparent !important; box-shadow: none !important;
        color: #7b8799; font-size: 11px; }
      #wp-panel .wp-blocked-row button:hover { border: 0 !important; background: #eef2f8 !important; color: #4d5a70; }
      #wp-panel .wp-blocked-row button.wp-icon-button { width: 28px; height: 26px; min-height: 26px; }
      #wp-panel .wp-blocked-row button.wp-icon-button .wp-icon { display: block; width: 16px; height: 16px; }
      #wp-panel .wp-blocked-row button:hover svg { filter: brightness(.72); }
      #wp-panel .wp-blocked-clear { margin: 0; min-height: 24px; padding: 2px 6px; border: 0;
        border-radius: 6px; background: transparent; color: #8a93a3; font-size: 10px; font-weight: 500; }
      #wp-panel .wp-blocked-clear:hover { background: #f1f4f9; color: #5b6472; }
      #wp-panel .wp-toggle-compact { margin: 0; }
      #wp-panel .wp-menu-help { margin: 8px 0 2px; border-bottom: 1px solid rgba(15,23,42,.07); }
      #wp-panel .wp-menu-help summary { padding: 7px 0 9px; color: #2b6cff; cursor: pointer; font-size: 11.5px; }
      #wp-panel .wp-menu-help summary::marker { color: #6b7280; }
      #wp-panel .wp-menu-diagram { margin: 0 0 9px; padding: 8px; border-radius: 10px; background: #f5f7fb;
        border: 1px solid #e3e8f0; color: #3f4859; }
      #wp-panel .wp-menu-head { display: flex; align-items: center; justify-content: space-between;
        padding: 2px 3px 7px; font-size: 10.5px; color: #6b7280; }
      #wp-panel .wp-menu-switch { width: 18px; height: 10px; border-radius: 99px; background: #cbd5e1; }
      #wp-panel .wp-menu-row { display: flex; align-items: center; gap: 8px; padding: 6px 7px; border-radius: 7px; font-size: 11.5px; }
      #wp-panel .wp-menu-row.on { color: #1f5ae0; background: rgba(43,108,255,.09); }
      #wp-panel .wp-menu-row svg { flex: 0 0 auto; }
      #wp-panel .wp-menu-diagram .browser { display: flex; flex-direction: column; align-items: stretch; gap: 8px; width: 100%; max-width: 264px; margin: 0 auto; }
      #wp-panel .wp-menu-diagram .addressbar { display: flex; align-items: center; gap: 7px; padding: 7px 10px;
        border-radius: 99px; background: #f1f3f8; border: 1px solid #e2e7f0; }
      #wp-panel .wp-menu-diagram .ab-lock { flex: 0 0 auto; }
      #wp-panel .wp-menu-diagram .ab-url { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis;
        font-size: 10.5px; color: #3c4658; white-space: nowrap; }
      #wp-panel .wp-menu-diagram .ab-exts { flex: 0 0 auto; display: flex; align-items: center; gap: 5px; }
      #wp-panel .wp-menu-diagram .ab-tm { display: grid; place-items: center; width: 20px; height: 20px;
        border-radius: 50%; background: #fff; border: 1px solid #dfe4ee; box-shadow: 0 0 0 2px rgba(91,140,255,.55); }
      #wp-panel .wp-menu-diagram .menu { width: 100%; background: #fff; border-radius: 11px; padding: 5px;
        box-shadow: 0 12px 25px -12px rgba(0,0,0,.45); }
      #wp-panel .wp-menu-diagram .menu-head { display: flex; align-items: center; gap: 8px; padding: 5px 9px 7px;
        border-bottom: 1px solid #f0f3f8; margin-bottom: 4px; }
      #wp-panel .wp-menu-diagram .menu-name { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis;
        font-size: 10.5px; font-weight: 600; color: #1b2130; white-space: nowrap; }
      #wp-panel .wp-menu-diagram .menu-switch { position: relative; flex: 0 0 auto; width: 20px; height: 11px;
        border-radius: 99px; background: #2b6cff; }
      #wp-panel .wp-menu-diagram .menu-switch::after { content: ""; position: absolute; right: 2px; top: 2px;
        width: 7px; height: 7px; border-radius: 50%; background: #fff; }
      #wp-panel .wp-menu-diagram .menu-row { display: flex; align-items: center; gap: 7px; padding: 6px 9px;
        border-radius: 7px; font-size: 10.5px; color: #5b6472; white-space: nowrap; overflow: hidden; }
      #wp-panel .wp-menu-diagram .menu-row svg { flex: 0 0 auto; color: #98a3b5; }
      #wp-panel .wp-menu-diagram .menu-row span { overflow: hidden; text-overflow: ellipsis; }
      #wp-panel .wp-menu-diagram .menu-row.on { background: #e9f0ff; color: #1c3fae; font-weight: 600;
        box-shadow: 0 0 0 2px rgba(91,140,255,.55); }
      #wp-panel .wp-menu-diagram .menu-row.on svg { color: #1c3fae; }

      /* ---- inputs ---- */
      #wp-panel input[type="text"], #wp-panel input:not([type]) {
        background: #f5f7fb; border: 1px solid #e3e8f0;
        color: #1b2130 !important; -webkit-text-fill-color: #1b2130 !important;
        caret-color: #1b2130; border-radius: 10px; padding: 8px 10px; width: 100%;
        flex: 1 1 auto; min-width: 0;
        font-size: 12.5px; font-family: inherit; transition: border-color .15s, box-shadow .15s; }
      #wp-panel input:-webkit-autofill,
      #wp-panel input:-webkit-autofill:hover,
      #wp-panel input:-webkit-autofill:focus {
        -webkit-text-fill-color: #1b2130 !important;
        -webkit-box-shadow: 0 0 0 1000px #f5f7fb inset !important;
        caret-color: #1b2130; }
      #wp-panel input::placeholder { color: #9aa4b5; }
      #wp-panel input.wp-room-code-input::placeholder { color: #b4bdca; }
      #wp-panel input[type="text"]:focus, #wp-panel input:not([type]):focus {
        outline: none; border-color: #2b6cff; background: #fff;
        box-shadow: 0 0 0 3px rgba(43,108,255,.16); }

      /* ---- buttons ---- */
      #wp-panel button { font-family: inherit; line-height: 1.45; white-space: nowrap;
        flex: 0 0 auto; }
      #wp-panel button.action { background: linear-gradient(150deg, #6d8bff, #2b6cff);
        color: #fff; border: 1px solid rgba(43,108,255,.30); border-radius: 10px;
        padding: 8px 13px; cursor: pointer; font-size: 12.5px; font-weight: 600;
        box-shadow: 0 6px 16px rgba(43,108,255,.28), inset 0 1px 0 rgba(255,255,255,.32);
        transition: filter .15s, transform .15s; }
      #wp-panel button.action:hover { filter: brightness(1.07); transform: translateY(-1px); }
      #wp-panel button.action:active { transform: translateY(0); }
      #wp-panel button.ghost { background: #f5f7fb; color: #4a5568;
        border: 1px solid #e3e8f0; border-radius: 10px;
        padding: 7px 12px; cursor: pointer; font-size: 12.5px;
        transition: background .15s, color .15s, border-color .15s; }
      #wp-panel button.ghost:hover { background: #eef2f8; border-color: #d5dde9; color: #171c26; }
      /* Leaving the room: full-width at the bottom, deliberately separated from
         the settings row it used to share. */
      #wp-panel #wp-leave { width: 100%; margin-top: 10px; padding: 9px 16px;
        color: #c93b23; border-color: #ffd8d0; background: #fff6f4; }
      #wp-panel #wp-leave:hover { background: #ffebe6; border-color: #ffc2b6; color: #ad2f16; }

      /* ---- room code ---- */
      #wp-code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        font-size: 13.5px; letter-spacing: 1.5px; color: #2158d8;
        background: rgba(43,108,255,.08); border: 1px solid rgba(43,108,255,.22);
        border-radius: 7px; padding: 4px 8px; }
      #wp-panel .wp-panel-head .wp-h-actions > button,
      #wp-panel button.wp-icon-button { height: 26px !important; min-height: 26px !important; }
      #wp-panel button.wp-icon-button { width: 28px; border: 0 !important; border-radius: 0;
        padding: 0 !important; background: transparent !important; box-shadow: none !important;
        color: #8a8a8a; }
      #wp-panel button.wp-icon-button:hover { background: #eef2f8 !important; border-radius: 8px; color: #647189; }
      #wp-panel button.wp-icon-button .wp-icon { display: block; width: 16px; height: 16px; }
      #wp-panel button.wp-icon-button:hover .wp-icon { filter: brightness(.72); }
      #wp-copy { font-size: 11.5px !important; padding: 4px 9px !important; border-radius: 8px; }
      #wp-panel .wp-blocked-clear {
        min-height: 28px !important; height: 28px !important;
        padding: 3px 9px !important; border: 1px solid #e3e8f0 !important;
        border-radius: 8px !important; background: #f5f7fb !important;
        color: #4a5568 !important; font-size: 11px !important; font-weight: 400 !important;
        line-height: 1.25 !important; box-sizing: border-box !important; }
      #wp-panel .wp-blocked-clear:hover {
        background: #eef2f8 !important; border-color: #d5dde9 !important; color: #4a5568 !important; }

      /* ---- participant list ---- */
      #wp-list { margin: 8px 0 2px; max-height: 196px; overflow: auto; }
      #wp-list::-webkit-scrollbar { width: 6px; }
      #wp-list::-webkit-scrollbar-thumb { background: rgba(15,23,42,.16); border-radius: 3px; }
      #wp-list::-webkit-scrollbar-track { background: transparent; }
      .wp-p { display: grid; grid-template-columns: auto minmax(0,1fr) auto;
        align-items: center; gap: 8px; height: 34px; padding: 7px 10px; font-size: 12.5px;
        border-top: 1px solid rgba(15,23,42,.07); border-radius: 8px;
        transition: background .15s; }
      .wp-p:first-child { border-top: none; }
      .wp-p:hover { background: rgba(43,108,255,.05); }
      .wp-p .wp-time { display: flex; align-items: center; justify-content: flex-end; gap: 7px; }
      .wp-transfer { display: inline-flex; visibility: hidden; align-items: center; justify-content: center; padding: 3px 7px;
        height: 22px; box-sizing: border-box; margin-right: 3px; border: 1px solid transparent;
        border-radius: 7px; background: transparent; color: #7282a4;
        font: inherit; font-size: 10.5px; line-height: 1.25; cursor: pointer; opacity: 0;
        transform: translateY(0);
        transition: opacity .16s ease, background .15s, border-color .15s, color .15s;
        pointer-events: none; }
      .wp-transfer:hover { background: #e6eeff; border-color: #cfddff; color: #2d61d0; }
      .wp-p:hover .wp-transfer, .wp-p:focus-within .wp-transfer {
        visibility: visible; opacity: 1; pointer-events: auto; }
      /* Cleaning up a departed row. Same reveal-on-hover as 转让 so a roster of
         greyed-out rows does not turn into a wall of buttons. */
      .wp-remove { display: inline-flex; visibility: hidden; align-items: center; justify-content: center;
        padding: 3px 7px; height: 22px; box-sizing: border-box; border: 1px solid transparent;
        border-radius: 7px; background: transparent; color: #8a93a3;
        font: inherit; font-size: 10.5px; line-height: 1.25; cursor: pointer; opacity: 0;
        transition: opacity .16s ease, background .15s, border-color .15s, color .15s;
        pointer-events: none; }
      .wp-remove:hover { background: #fdecea; border-color: #f7d3cf; color: #c0392b; }
      .wp-p:hover .wp-remove, .wp-p:focus-within .wp-remove {
        visibility: visible; opacity: 1; pointer-events: auto; }
      .wp-dot { width: 7px; height: 7px; border-radius: 50%; }
      .wp-dot.fresh { background: #22c07a; box-shadow: 0 0 7px rgba(34,192,122,.55); }
      /* Present, but not currently following: 未同步 and 延迟 share this one. Two
         different words for "the clock is not moving", and colouring them apart
         would imply a difference in urgency that neither of them has. */
      .wp-dot.pending { background: #e0a325; box-shadow: 0 0 7px rgba(224,163,37,.45); }
      /* Playing, but on a different video — the same fact the orange name, tag
         and bar already state. Red is not used here on purpose: red means a
         failure to talk to the room (connection lost, request rejected), and a
         member who opened a different video has not failed at anything. */
      .wp-dot.mismatch { background: #e06c33; box-shadow: 0 0 7px rgba(224,108,51,.45); }
      .wp-dot.stale { background: #c3c9d4; }
      .wp-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .wp-input-error { color: #c2410c; font-size: 11px; margin: -4px 0 4px; }
      input.wp-invalid { border-color: #dc6b55 !important; box-shadow: 0 0 0 2px rgba(220,107,85,.12); }
      .wp-name.wp-mismatch { color: #c2410c; }
      .wp-mismatch-tag { color: #c2410c; font-size: 10.5px; margin-left: 5px; }
      .wp-time { color: #6b7280; font-variant-numeric: tabular-nums;
        text-align: right; min-width: 58px; letter-spacing: .2px; }
      .wp-rate { color: #b45309; background: #fdf3dd; border-radius: 4px;
        font-size: 10.5px; font-weight: 600; padding: 1px 4px; letter-spacing: 0; }
      /* A member holding their own speed: lower contrast, since it is a temporary
         state that resolves itself, not a warning. */
      .wp-rate-holding { color: #667085; background: #eef1f5; }
      .wp-host-tag { color: #241a00; background: linear-gradient(150deg, #ffd873, #ffbe2e);
        border-radius: 6px; font-size: 10px; font-weight: 700; padding: 1px 6px;
        margin-left: 6px; letter-spacing: .3px; }
      .wp-host-tag.inactive { color: #667085; background: #e3e7ee; }
      .wp-status-tag { color: #8a93a3; font-size: 10.5px; margin-left: 6px; }
      /* Present but not driving a player: a normal state, not a warning, so it
         stays quieter than 已离线. */
      .wp-idle-tag { color: #8a93a3; }
      /* Their playback report aged out. Muted on purpose: it usually clears itself
         within a heartbeat, and shouting about it would make normal jitter alarming. */
      .wp-lag-tag { color: #a66b20; background: #fdf3dd; border-radius: 4px; padding: 1px 5px; }
      .wp-status-tag.temporary { color: #a66b20; }
      .wp-empty { color: #6b7280; font-size: 12px; padding: 8px 3px; }

      /* ---- banners ---- */
      #wp-standby { background: rgba(43,108,255,.07); border: 1px solid rgba(43,108,255,.22);
        border-radius: 12px; padding: 10px; margin: 8px 0 10px; font-size: 12px;
        color: #2c4bbf; }
      #wp-standby .wp-standby-title { display: block; font-weight: 600; }
      #wp-standby .wp-standby-hint { display: block; margin-top: 2px; color: #68758b; font-size: 11px; }
      #wp-standby button { margin-top: 8px; width: 100%; }
      #wp-mismatch-bar { background: rgba(255,138,92,.10); border: 1px solid rgba(255,138,92,.35);
        border-radius: 12px; padding: 10px; margin: 8px 0 10px; font-size: 12px; color: #c2410c; }
      #wp-mismatch-bar button { margin-top: 8px; width: 100%;
        background: linear-gradient(150deg, #ffb27a, #ff8a5c); color: #2a1810;
        border: 1px solid rgba(255,255,255,.24); border-radius: 10px; padding: 8px;
        cursor: pointer; font-size: 12.5px; font-weight: 600;
        box-shadow: 0 6px 16px rgba(255,138,92,.26), inset 0 1px 0 rgba(255,255,255,.34);
        transition: filter .15s, transform .15s, box-shadow .15s; }
      #wp-mismatch-bar button:hover { filter: brightness(1.06); transform: translateY(-1px);
        box-shadow: 0 8px 18px rgba(255,138,92,.30), inset 0 1px 0 rgba(255,255,255,.38); }
      #wp-mismatch-bar button:active { transform: translateY(0); }
      /* Forced sync: the same slot, but as a calm status note. */
      #wp-mismatch-bar.info { background: rgba(43,108,255,.07); border-color: rgba(43,108,255,.22);
        color: #2c4bbf; }
      #wp-mismatch-bar.info button { box-shadow: 0 6px 16px rgba(43,108,255,.18),
        inset 0 1px 0 rgba(255,255,255,.34); }
      #wp-mismatch-bar.info button:hover { box-shadow: 0 8px 18px rgba(43,108,255,.24),
        inset 0 1px 0 rgba(255,255,255,.38); }
      .wp-mismatch-tag.wp-forced { color: #2b6cff; }
      #wp-host-status { display: flex; align-items: center; justify-content: space-between; gap: 8px;
        background: rgba(255,138,92,.10); border: 1px solid rgba(255,138,92,.35);
        border-radius: 12px; padding: 9px 10px; margin: 8px 0 10px;
        font-size: 12px; color: #c2410c; }
      #wp-host-status .wp-claim-host { flex: 0 0 auto; padding: 4px 9px; font-size: 11px; }
      #wp-host-status .wp-claim-host.is-loading { opacity: .82; cursor: wait; }
      #wp-host-status .wp-claim-host .wp-spinner {
        display: inline-block; width: 11px; height: 11px; margin-right: 5px;
        vertical-align: -1px; border: 1.5px solid currentColor;
        border-right-color: transparent; border-radius: 50%;
        animation: wp-spin .7s linear infinite;
      }
      @keyframes wp-spin { to { transform: rotate(360deg); } }

      /* ---- co-op bars: waiting on a stall, and a member's jump request ---- */
      #wp-seek-req { background: rgba(43,108,255,.07); border: 1px solid rgba(43,108,255,.22);
        border-radius: 12px; padding: 10px; margin: 8px 0 10px; font-size: 12px; color: #2c4bbf; }
      #wp-seek-req b { font-weight: 650; }
      #wp-seek-req .row { margin: 8px 0 0; }
      #wp-wait-bar { background: rgba(245,158,11,.12); border: 1px solid rgba(217,119,6,.28);
        border-radius: 12px; padding: 10px; margin: 8px 0 10px; font-size: 12px; color: #8a5a08; }
      #wp-wait-bar button { margin-top: 8px; width: 100%; }
      /* The host came back and the two sides disagree — same visual weight as a
         seek request, because it is the same kind of decision. */
      #wp-resume-bar { background: rgba(43,108,255,.07); border: 1px solid rgba(43,108,255,.22);
        border-radius: 12px; padding: 10px; margin: 8px 0 10px; font-size: 12px; color: #2c4bbf; }
      #wp-resume-bar .row { margin: 8px 0 0; }

      /* ---- toggles ---- */
      .wp-toggle { position: relative; display: flex; align-items: center; gap: 9px;
        margin: 9px 0; font-size: 12.5px; color: #3f4859; cursor: pointer; }
      .wp-toggle input { position: absolute; opacity: 0; width: 0; height: 0; }
      .wp-toggle .wp-box { position: relative; flex: 0 0 31px; width: 31px; height: 18px;
        border-radius: 99px; background: #d9e0ea; border: 1px solid #cbd4e0;
        transition: background .15s, border-color .15s, box-shadow .15s; }
      .wp-toggle .wp-box::after { content: ""; position: absolute; left: 2px; top: 2px;
        width: 12px; height: 12px; border-radius: 50%; background: #fff;
        box-shadow: 0 1px 3px rgba(15,23,42,.18); transition: transform .15s; }
      .wp-toggle:hover .wp-box { border-color: #a7b2c2; }
      .wp-toggle input:checked + .wp-box {
        background: linear-gradient(150deg, #6d8bff, #2b6cff); border-color: transparent;
        box-shadow: 0 3px 10px rgba(43,108,255,.25); }
      .wp-toggle input:checked + .wp-box::after { transform: translateX(13px); }
      .wp-toggle input:focus-visible + .wp-box { outline: 2px solid rgba(43,108,255,.55);
        outline-offset: 2px; }
      .wp-toggle .wp-hint { color: #6b7280; font-size: 11px; margin-left: auto; }
      .sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden;
        clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }

      /* ---- field label ---- */
      .wp-field-label { margin: 11px 0 3px; font-size: 11.5px; color: #4b5563;
        letter-spacing: .2px; }
      .wp-field-hint { margin: 0 0 7px; font-size: 10.5px; line-height: 1.5;
        color: #6b7280; }

      /* ---- mode dropdown (custom, so the popup matches the panel) ---- */
      .wp-select { position: relative; flex: 1 1 auto; min-width: 0; }
      .wp-select-trigger { width: 100%; display: flex; align-items: center; gap: 8px;
        background: #f5f7fb; border: 1px solid #e3e8f0; color: #1b2130;
        border-radius: 10px; padding: 8px 11px; font-size: 12.5px; line-height: 1.45;
        cursor: pointer; text-align: left; white-space: nowrap;
        transition: border-color .15s, background .15s, box-shadow .15s; }
      .wp-select-trigger:hover { background: #eef2f8; border-color: #d5dde9; }
      .wp-select-trigger[aria-expanded="true"] {
        background: #fff; border-color: #2b6cff;
        box-shadow: 0 0 0 3px rgba(43,108,255,.16); }
      .wp-select-trigger:focus-visible { outline: none; border-color: #2b6cff;
        box-shadow: 0 0 0 3px rgba(43,108,255,.20); }
      .wp-chev { margin-left: auto; display: inline-flex; align-items: center; justify-content: center;
        width: 14px; height: 14px; flex: 0 0 auto; color: #6b7280;
        transition: transform .16s ease; }
      .wp-chev svg { display: block; width: 14px; height: 14px; }
      .wp-select-trigger[aria-expanded="true"] .wp-chev { transform: rotate(180deg); }
      /* The panel is overflow:hidden (rounded corners), so the menu cannot live
         inside it — it is a sibling on #wp-root and JS positions it fixed from
         the trigger's viewport rect. */
      .wp-listbox { position: fixed; z-index: 3; min-width: 150px;
        display: none; padding: 5px; border-radius: 13px; max-height: 146px; overflow: auto;
        background: #fff;
        border: 1px solid rgba(15,23,42,.09);
        box-shadow: 0 18px 42px rgba(15,23,42,.20), 0 2px 8px rgba(15,23,42,.08); }
      .wp-listbox.open { display: block; }
      .wp-listbox::-webkit-scrollbar { width: 6px; }
      .wp-listbox::-webkit-scrollbar-thumb { background: rgba(15,23,42,.16); border-radius: 3px; }
      .wp-opt { display: flex; align-items: center; gap: 8px; padding: 8px 10px;
        border-radius: 9px; font-size: 12.5px; color: #3f4859; cursor: pointer;
        transition: background .12s, color .12s; }
      .wp-listbox .wp-opt { padding: 6px 9px; border-radius: 7px; font-size: 11.5px; }
      .wp-opt:hover { background: #f2f5fb; color: #171c26; }
      .wp-opt[aria-selected="true"] { color: #1f5ae0;
        background: rgba(43,108,255,.10); }
      .wp-opt .wp-tick { margin-left: auto; font-size: 11px; font-weight: 700;
        color: #1f5ae0; opacity: 0; transition: opacity .12s; }
      .wp-opt[aria-selected="true"] .wp-tick { opacity: 1; }

      /* ---- status pill ---- */
      #wp-pill { position: absolute; right: 0; bottom: 54px; border-radius: 999px;
        padding: 6px 13px; font-size: 11.5px; letter-spacing: .4px; white-space: nowrap;
        color: #1b2130; font-weight: 600; display: none; }
      #wp-pill.show { display: block; }

      /* Last in the sheet on purpose: these must beat the "#wp-pill.show" rule.
         Fullscreen keeps only the bubble — no panel, no pill, no button. */
      .wp-fs #wp-panel, .wp-fs #wp-pill, .wp-fs #wp-fab, .wp-fs #wp-update { display: none; }
      .wp-fs #wp-toast { position: fixed; top: 16px; right: 16px; bottom: auto; }
    `;
    // Styles are injected lazily, so a domain that has not been matched yet
    // never touches the page — not even with a <style> tag.
    let stylesInjected = false;
    function ensureStyles() {
      if (stylesInjected) return;
      stylesInjected = true;
      if (typeof GM_addStyle === "function") GM_addStyle(css);
      else {
        const style = document.createElement("style");
        style.textContent = css;
        document.documentElement.appendChild(style);
      }
    }

    // DOM is created lazily: until the user has a room (or explicitly opens the
    // panel), nothing is rendered on the page — not even the FAB. ensureMounted
    // builds the UI on first need; unmount tears it back down to a clean page.
    let root = null;
    let fab = null;
    let panel = null;
    let body = null;
    let pill = null;
    let modeList = null;
    let toast = null;
    let toastText = null;
    let toastActions = null;
    let update = null;
    let toastTimer = null;
    let toastShownKey = "";
    let noticeText = "";
    let noticeTone = "info";
    let updateInfo = null;
    let updatePendingRefresh = false;
    let connectionState = "online";
    let displayNameDraft = "";
    let settingsOpen = false;
    let claimingHost = false;
    // The panel markup as of the last real render, with the clock text blanked
    // out. The ticking clock is the only thing that differs between two polls,
    // and paintClocks() already patches it in place — rebuilding the whole
    // template for it replaced the element under the pointer, which killed the
    // :hover and made a row's buttons flash once per update.
    let lastPanelHtml = "";
    let lastPanelRoomId = "";

    let collapseTimer = null;
    let noticeTimer = null;
    // Whether the pointer is over the panel right now. While it is, there is no
    // countdown at all — the deadline only starts once the pointer leaves.
    let pointerOnPanel = false;
    let handlers = {};

    function ensureMounted() {
      if (root) return;
      // Reinstalling the script a few times easily leaves two copies installed.
      // Both render a panel at the same spot and the top one swallows every
      // click — a "clicking does nothing" report that has nothing to do with
      // this code. Shout about it rather than debug it silently.
      const copies = document.querySelectorAll("#wp-root").length;
      if (copies > 0) {
        console.warn(
          `[一起看] 页面上已有 ${copies} 个「一起看」面板，说明装了多个脚本副本——` +
            "请到油猴管理面板删掉多余的，只保留一个再刷新"
        );
        // Also into the black box: two mounted copies is one of the standing
        // suspects for "it opened a tab I did not ask for", and the console line
        // is gone the moment the page reloads.
        diagnostic("检测到页面上的面板副本", {
          copies,
          tabId: syncOwner.tabId,
          instanceId: syncOwner.instanceId,
          url: (() => { try { return location.href; } catch { return ""; } })()
        });
      }
      ensureStyles();
      root = document.createElement("div");
      root.id = "wp-root";
      root.innerHTML = `
        <div id="wp-pill" class="wp-glass"></div>
        <div id="wp-panel" class="wp-glass">
          <div id="wp-body"></div>
        </div>
        <button id="wp-fab" title="一起看 · 房间" aria-label="一起看 · 房间">
          <svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor"
               stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M17 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
            <circle cx="9.5" cy="7" r="4" />
            <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
            <path d="M16.5 3.13a4 4 0 0 1 0 7.75" />
          </svg>
        </button>
        <div id="wp-toast" class="wp-glass" role="status" aria-live="polite">
          <span id="wp-toast-text"></span>
          <div class="wp-toast-actions" id="wp-toast-actions"></div>
        </div>
        <div id="wp-update" class="wp-glass" role="dialog" aria-label="脚本更新" aria-live="polite"></div>
        <div id="wp-modelist" class="wp-listbox" role="listbox" aria-label="面板显示方式">
          <div class="wp-opt" role="option" data-value="quiet" aria-selected="true">
            安静<span class="wp-tick">✓</span>
          </div>
          <div class="wp-opt" role="option" data-value="pill" aria-selected="false">
            仅气泡<span class="wp-tick">✓</span>
          </div>
          <div class="wp-opt" role="option" data-value="pinned" aria-selected="false">
            始终展示<span class="wp-tick">✓</span>
          </div>
        </div>
      `;
      document.body.appendChild(root);

      fab = root.querySelector("#wp-fab");
      panel = root.querySelector("#wp-panel");
      body = root.querySelector("#wp-body");
      pill = root.querySelector("#wp-pill");
      modeList = root.querySelector("#wp-modelist");
      toast = root.querySelector("#wp-toast");
      toastText = root.querySelector("#wp-toast-text");
      toastActions = root.querySelector("#wp-toast-actions");
      update = root.querySelector("#wp-update");

      // The menu options are static, so they are wired once per mount instead
      // of on every render.
      modeList.querySelectorAll(".wp-opt").forEach((opt) =>
        opt.addEventListener("click", (e) => {
          e.stopPropagation();
          settings.update({ displayMode: opt.dataset.value });
          paintMode(opt.dataset.value);
          closeModeMenu();
          scheduleCollapse();
          updatePill(handlers.getRoomState());
        })
      );
      modeList.querySelectorAll(".wp-opt").forEach((opt, index) => {
        opt.id = `wp-mode-opt-${opt.dataset.value}`;
        opt.tabIndex = -1;
      });
      modeList.addEventListener("keydown", (ev) => {
        const opts = [...modeList.querySelectorAll(".wp-opt")];
        const current = opts.indexOf(document.activeElement);
        if (ev.key === "Escape") { ev.preventDefault(); closeModeMenu(); modeTrigger()?.focus(); return; }
        if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); document.activeElement?.click(); return; }
        if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
          ev.preventDefault(); const delta = ev.key === "ArrowDown" ? 1 : -1;
          opts[(current + delta + opts.length) % opts.length]?.focus();
        }
      });

      fab.addEventListener("click", toggle);
      ["mousemove", "pointerdown", "touchstart", "keydown", "focusin", "input", "change"].forEach((type) =>
        root.addEventListener(type, scheduleCollapse, { passive: type === "touchstart" })
      );
      // The countdown is about the panel being *in the way*, so it must not run
      // while the pointer is on the panel. The mode dropdown is `position: fixed`
      // and lives outside #wp-panel, so it gets the same treatment: hovering the
      // open list must not race the three seconds either.
      [panel, modeList].forEach((el) => {
        if (!el) return;
        el.addEventListener("pointerenter", () => {
          pointerOnPanel = true;
          cancelCollapse();
        });
        el.addEventListener("pointerleave", () => {
          pointerOnPanel = false;
          scheduleCollapse();
        });
      });
      // Close the mode dropdown when clicking anywhere else (or pressing Esc).
      root.addEventListener("click", (ev) => {
        if (ev.target.closest && ev.target.closest(".wp-select, .wp-listbox")) return;
        closeModeMenu();
      });
      // Room polling used to rebuild the participant rows, so a hovered row was
      // kept alive until the pointer left it. render() now leaves the DOM alone
      // when nothing but the clock changed, so there is no deferred rebuild to
      // flush here any more.
      root.addEventListener("keydown", (ev) => {
        if (ev.key === "Escape") { closeModeMenu(); return; }
        const trigger = ev.target.closest && ev.target.closest(".wp-select-trigger");
        if (!trigger) return;
        if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); toggleModeMenu(); return; }
        if (!modeList || !modeList.classList.contains("open")) return;
        const opts = [...modeList.querySelectorAll(".wp-opt")];
        const current = opts.findIndex((o) => o.getAttribute("aria-selected") === "true");
        const next = ev.key === "ArrowDown" ? (current + 1) % opts.length : ev.key === "ArrowUp" ? (current - 1 + opts.length) % opts.length : -1;
        if (next >= 0) { ev.preventDefault(); opts[next].focus(); }
      });
      applyFullscreen();
    }

    const MODE_NAMES = { quiet: "安静", pill: "仅气泡", pinned: "始终展示" };

    function modeTrigger() {
      return body && body.querySelector(".wp-select-trigger");
    }
    function paintMode(value) {
      const v = MODE_NAMES[value] ? value : "quiet";
      if (modeList) {
        modeList.querySelectorAll(".wp-opt").forEach((o) =>
          o.setAttribute("aria-selected", String(o.dataset.value === v))
        );
      }
      const trig = modeTrigger();
      if (trig) trig.querySelector(".wp-select-value").textContent = MODE_NAMES[v];
    }
    // Anchors the menu to the trigger: downward (its natural direction), flipping
    // above only when the window bottom is too close. Re-run on open, on resize
    // and after a re-render.
    function placeModeMenu() {
      if (!modeList || !modeList.classList.contains("open")) return false;
      const trig = modeTrigger();
      if (!trig || !document.contains(trig)) {
        closeModeMenu();
        return false;
      }
      const t = trig.getBoundingClientRect();
      const h = modeList.offsetHeight;
      const fitsDown = t.bottom + 7 + h <= window.innerHeight - 8;
      const fitsUp = t.top - h - 7 >= 8;
      const top = fitsDown
        ? t.bottom + 7
        : fitsUp
          ? t.top - h - 7
          : Math.max(8, Math.min(window.innerHeight - h - 8, t.bottom + 7));
      modeList.style.left = Math.round(t.left) + "px";
      modeList.style.width = Math.round(t.width) + "px";
      modeList.style.top = Math.round(top) + "px";
      trig.setAttribute("aria-expanded", "true");
      return true;
    }
    function openModeMenu() {
      if (!modeList) return;
      paintMode(settings.get().displayMode);
      modeList.classList.add("open");
      placeModeMenu();
      const selected = modeList.querySelector('.wp-opt[aria-selected="true"]');
      if (selected) selected.focus();
      if (fab) fab.classList.add("tucked");
      scheduleCollapse();
    }
    function closeModeMenu() {
      if (modeList) modeList.classList.remove("open");
      if (fab) fab.classList.remove("tucked");
      const trig = modeTrigger();
      if (trig) trig.setAttribute("aria-expanded", "false");
    }
    function toggleModeMenu() {
      if (modeList && modeList.classList.contains("open")) closeModeMenu();
      else openModeMenu();
    }
    window.addEventListener("resize", () => { placeModeMenu(); placeUpdate(); });

    function unmount() {
      if (collapseTimer) clearTimeout(collapseTimer);
      if (noticeTimer) clearTimeout(noticeTimer);
      if (toastTimer) clearTimeout(toastTimer);
      collapseTimer = noticeTimer = toastTimer = null;
      toastShownKey = "";
      noticeText = "";
      closeModeMenu();
      if (root) root.remove();
      root = fab = panel = body = pill = modeList = null;
      toast = toastText = toastActions = update = null;
      // A remount rebuilds fresh elements, so a stale `true` here would mean a
      // panel that never collapses again.
      pointerOnPanel = false;
      displayNameDraft = "";
      connectionState = "online";
      settingsOpen = false;
      updatePendingRefresh = false;
    }

    function open() {
      ensureMounted();
      settingsOpen = false;
      panel.classList.add("open");
      if (pill) pill.classList.remove("show");
      render();
      placeToast();
      renderToast();
      renderUpdate();
      scheduleCollapse();
      probeClickable();
    }

    // Some video sites cover the whole page with a transparent click-catcher
    // (`elementFromPoint` finds it, but the panel still *looks* fine). That would
    // swallow every click without a single error, so it is worth a console line.
    function probeClickable() {
      setTimeout(() => {
        try {
          if (!panel || !panel.classList.contains("open") || !body) return;
          const btn = body.querySelector("#wp-create") || body.querySelector("#wp-leave");
          if (!btn) return;
          const r = btn.getBoundingClientRect();
          if (!r.width || !r.height) return;
          const mid = () => document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          const describe = (el) => {
            const tag = el.tagName + (el.id ? "#" + el.id : "");
            const cls =
              typeof el.className === "string" && el.className ? "." + el.className.trim().split(/\s+/)[0] : "";
            return `${tag}${cls} (z-index ${getComputedStyle(el).zIndex})`;
          };
          let el = mid();
          if (el && !el.closest("#wp-root")) {
            const blocker = describe(el);
            // Something transparent is lying on top of us. Being the last child
            // of <body> wins a z-index tie, which is the usual shape of this bug.
            if (!root.classList.contains("wp-fs")) {
              try {
                document.body.appendChild(root);
              } catch {
                /* ignore */
              }
              el = mid();
            }
            if (el && !el.closest("#wp-root")) {
              console.warn(`[一起看] 面板被页面元素挡住，点不动：${blocker}`);
            } else {
              console.info(`[一起看] 面板曾被 ${blocker} 遮挡，已提升层级 ✓`);
            }
          } else {
            console.info("[一起看] 面板可点击 ✓（按钮未被遮挡）");
          }
        } catch {
          /* ignore */
        }
      }, 400);
    }
    function close() {
      closeModeMenu();
      cancelCollapse();
      if (panel) panel.classList.remove("open");
      // Closing with the pointer still on the panel hides it without moving the
      // pointer, so `pointerleave` may never fire and the flag would stay set —
      // the next panel would then never collapse. Closing is the reset point.
      pointerOnPanel = false;
      // The panel is gone, so important news now has to arrive as a bubble.
      placeToast();
      renderToast();
      // When closed with no room, return the page to a fully clean state.
      if (!roomStore.inRoom() && !updateInfo) unmount();
      else updatePill(handlers.getRoomState());
      placeUpdate();
    }
    function toggle() {
      if (panel && panel.classList.contains("open")) close();
      else open();
    }

    function openSettings() {
      ensureMounted();
      settingsOpen = true;
      panel.classList.add("open");
      if (pill) pill.classList.remove("show");
      render();
      placeToast();
      renderToast();
      renderUpdate();
    }

    function closeSettings() {
      settingsOpen = false;
      render();
    }
    function cancelCollapse() {
      if (!collapseTimer) return;
      clearTimeout(collapseTimer);
      collapseTimer = null;
    }
    // :hover is the belt to pointerenter's braces. It catches the pointer that
    // never crossed a boundary (the panel opened under a stationary cursor) and
    // any environment where enter/leave is unreliable. A boolean flag is not
    // enough on its own: the flag is only true once an event has fired.
    function pointerOverPanel() {
      if (pointerOnPanel) return true;
      const hovered = (el) => Boolean(el && el.matches && el.matches(":hover"));
      if (hovered(panel)) return true;
      return Boolean(modeList && modeList.classList.contains("open") && hovered(modeList));
    }
    function scheduleCollapse() {
      cancelCollapse();
      if (settings.get().displayMode === "pinned") return;
      // Nothing to collapse. Re-arming a closed panel would only leave a timer
      // that logs 「自动收起」 about a panel nobody can see.
      if (!panel || !panel.classList.contains("open")) return;
      // The create/join panel is a form — auto-closing it (and unmounting the
      // whole UI with it) would yank the button out from under a click. It stays
      // until the user closes it; only the in-room panel gets out of the way.
      if (!roomStore.inRoom()) return;
      // Hovered: no deadline at all. Leaving starts a fresh three seconds.
      if (pointerOverPanel()) return;
      collapseTimer = setTimeout(() => {
        collapseTimer = null;
        console.info(`[一起看] 面板自动收起（${Math.round(CONFIG.panelAutoCollapseMs / 1000)} 秒）`);
        close();
      }, CONFIG.panelAutoCollapseMs);
    }

    // Fullscreen keeps only the bubble: the panel, pill and button all step
    // aside. Critically, fullscreen only paints the fullscreen element's own
    // subtree, so the root has to move *into* that element while it lasts —
    // otherwise nothing we render would be visible at all.
    function applyFullscreen() {
      if (!root) return;
      const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
      const fs = Boolean(fsEl);
      root.classList.toggle("wp-fs", fs);
      if (fs) {
        if (root.parentElement !== fsEl) {
          try {
            fsEl.appendChild(root);
          } catch {
            /* some elements refuse children; nothing we can do */
          }
        }
      } else if (root.parentElement !== document.body) {
        document.body.appendChild(root);
      }
      placeToast();
      renderToast();
      renderUpdate();
    }
    document.addEventListener("fullscreenchange", applyFullscreen);
    document.addEventListener("webkitfullscreenchange", applyFullscreen);

    function fmt(sec) {
      sec = Math.max(0, Math.floor(sec || 0));
      const m = Math.floor(sec / 60);
      const s = sec % 60;
      const h = Math.floor(m / 60);
      const mm = String(m % 60).padStart(2, "0");
      const ss = String(s).padStart(2, "0");
      return h > 0 ? `${h}:${mm}:${ss}` : `${m}:${ss}`;
    }

    // The clock has to tick on its own. Repainting only when room state arrives
    // would still make it jump once every few seconds — just to the right number.
    let paintedState = null;
    let paintedAt = 0; // when that snapshot was rendered
    let clockTimer = null;
    let clockPaintErrorLogged = false;

    // One formula for the panel clock, shared by the first paint and by every
    // tick. Having two slightly different ones is what made the value bounce: the
    // paint was uncapped and the tick was capped, so each refresh stepped back a
    // fraction and the seconds digit flickered.
    function panelClockAge(p, state, renderedAt) {
      const sinceRender = Math.max(0, (Date.now() - renderedAt) / 1000);
      const age =
        playbackAgeSec(state, p) + responseTransitSec(state) + sinceRender;
      return Math.min(CONFIG.followExtrapolateMaxSec, age);
    }

    // Extrapolation is a guess, and the guess is corrected whenever the host's
    // next report lands — which, on screen, reads as the clock ticking backwards.
    // A clock may pause, but it must never count down: hold the last value until
    // the raw position genuinely moved backwards (a seek) or playback stopped.
    const clockMemory = new Map(); // participantId -> { sec, raw }

    // `authoritative` means the numbers came from the live local player, not from
    // a guess about a remote one: no extrapolation, and no monotonic clamp.
    function displayClock(p, st, ageSec, authoritative) {
      const state = st || {};
      const raw =
        typeof state.currentTime === "number" && Number.isFinite(state.currentTime) ? state.currentTime : null;
      if (raw === null) return "—";
      const advancing = state.paused === false && !state.buffering;
      // Same reasoning as hostPositionAt: a participant on 1.5× moves through the
      // video faster than the clock we are extrapolating with.
      const rate = Number(state.rate) > 0 && Number.isFinite(Number(state.rate)) ? Number(state.rate) : 1;
      let sec = advancing ? raw + Math.max(0, ageSec) * rate : raw;
      if (!authoritative) {
        const prev = clockMemory.get(p.participantId);
        if (prev && advancing && raw >= prev.raw - 1 && sec < prev.sec) sec = prev.sec;
      }
      clockMemory.set(p.participantId, { sec, raw });
      return fmt(sec);
    }

    function paintClocks() {
      try {
        if (!panel || !paintedState) return;
        const nodes = panel.querySelectorAll(".wp-clock");
        if (!nodes.length) return;
        const room = roomStore.get();
        // A tab that is the syncing one knows its own position exactly; asking the
        // server for it would only show a copy that updates when somebody else
        // writes. A passive tab keeps the server copy, because its player is not
        // what the room is following.
        const local =
          handlers.getLocalState && handlers.isActive() ? handlers.getLocalState() : null;
        for (const node of nodes) {
          const id = node.getAttribute("data-pid");
          const p = (paintedState.participants || []).find((x) => x.participantId === id);
          if (!p) continue;
          const own = Boolean(local && room && p.participantId === room.participantId);
          const text = own
            ? displayClock(p, local, 0, true)
            : displayClock(p, p.state || {}, panelClockAge(p, paintedState, paintedAt), false);
          if (node.textContent !== text) node.textContent = text;
        }
      } catch (err) {
        // A repaint must never take the panel down with it — but a silent failure
        // would also hide why the clock stopped, so say it once.
        if (!clockPaintErrorLogged) {
          clockPaintErrorLogged = true;
          try {
            console.warn("[一起看] 面板时钟重绘失败", err);
          } catch {
            /* ignore */
          }
        }
      }
    }

    function ensureClockTicker() {
      if (clockTimer) return;
      // Twice a second: the panel then advances smoothly even when the next room
      // state is seconds away, and a missed tick is invisible.
      clockTimer = setInterval(paintClocks, 500);
    }

    // Pure: which bubble deserves the screen right now. Priority is waiting >
    // jump request > different video > plain notice, and only one shows at a
    // time. Mirrored in tests/toast.test.js.
    function toastFor(input) {
      const candidates = [];
      if (input.waitingName) {
        candidates.push({
          key: `wait:${input.waitingName}`,
          text: `等待 ${input.waitingName} 缓冲…`,
          tone: "warn",
          actions: input.isHost ? ["skip"] : []
        });
      }
      if (input.request) {
        candidates.push({
          key: `req:${input.request.id}`,
          text: `${input.request.fromName} 请求跳转至 ${input.request.label}`,
          tone: "warn",
          actions: input.isHost ? ["accept", "ignore"] : []
        });
      }
      if (input.mismatchKey || input.mismatchUrl) {
        candidates.push(
          input.forceSync
            ? {
                key: `mm:${input.mismatchKey || input.mismatchUrl}`,
                text: "已强制同步（与房主不同页面）",
                tone: "info",
                actions: ["unforce"]
              }
            : {
                key: `mm:${input.mismatchKey || input.mismatchUrl}`,
                text: "你和大家不在同一个视频",
                tone: "warn",
                actions: ["jump", "force"]
              }
        );
      }
      if (input.autoplayBlocked) {
        // The panel has its own standing bar for this. The bubble exists only
        // for the case where the panel is closed and the user would otherwise
        // get no explanation at all; toastFor skips it while the panel is open,
        // which is what keeps the sentence from appearing twice at once.
        candidates.push({
          key: "autoplay:blocked",
          text: "浏览器拦截了自动播放，点一下这个标签页就能跟上房主",
          tone: "warn",
          actions: []
        });
      }
      if (input.noticeText) {
        candidates.push({
          key: `note:${input.noticeText}`,
          text: input.noticeText,
          tone: input.noticeTone || "info",
          actions: []
        });
      }
      for (const view of candidates) {
        // Plain notices are rendered inside the open panel, where they stay
        // beside the action that caused them instead of floating over the
        // header when a tall panel reaches the top of the viewport.
        if (input.panelOpen && !view.actions.length) continue;
        // With the panel open, every action bubble has the same buttons sitting
        // in the panel right above it (different-video / waiting / request bars),
        // so the bubble would just be a duplicate — and one that steals the click.
        // Skipping a candidate rather than the whole bubble matters: a plain
        // notice has no counterpart in the panel, so it still has to get through.
        if (input.panelOpen && view.actions.length) continue;
        return view;
      }
      return null;
    }

    const TOAST_BUTTONS = {
      accept: { label: "跟随 TA", primary: true, run: () => handlers.acceptSeekRequest() },
      ignore: { label: "忽略", primary: false, run: () => handlers.ignoreSeekRequest() },
      skip: { label: "不等了，继续播放", primary: false, run: () => handlers.skipWait() },
      jump: { label: "跳转到一起看的视频", primary: true, run: () => handlers.jumpToHostVideo() },
      force: { label: "强制同步", primary: false, run: () => forceSyncHere() },
      unforce: { label: "取消强制同步", primary: false, run: () => setForceSync(false) }
    };

    // "These two pages are the same video, follow anyway" — a per-member choice
    // that also tells the room (so their jump requests still count).
    function setForceSync(value) {
      settings.update({ forceSync: value });
      toastShownKey = ""; // the bubble should reflect the new state right away
      render();
      renderToast();
    }

    // "Follow on this page anyway" is a member choice, but only the tab that
    // owns sync can actually follow. An inactive tab must take over (or resume)
    // first; both the panel's mismatch card and the closed-panel toast use this.
    function forceSyncHere() {
      settings.update({ forceSync: true });
      if (!handlers.isActive()) handlers.activate();
      setForceSync(true);
    }

    function hideToast() {
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = null;
      if (toast) toast.classList.remove("show");
      updatePill(handlers.getRoomState());
    }

    // The bubble shares the corner with the panel and the pill, so it stacks
    // above them instead of covering them.
    function placeToast() {
      if (!toast || !root) return;
      if (root.classList.contains("wp-fs")) {
        toast.style.bottom = ""; // fullscreen: CSS pins it to the top-right
        return;
      }
      let lift = 0;
      if (panel && panel.classList.contains("open")) {
        lift += Math.round(panel.getBoundingClientRect().height) + 12;
      }
      if (pill && pill.classList.contains("show")) {
        lift += Math.round(pill.getBoundingClientRect().height) + 8;
      }
      // Clamp so a tall panel cannot push the bubble off the top of the screen.
      const h = toast.offsetHeight || 40;
      const maxBottom = Math.max(8, window.innerHeight - h - 8);
      toast.style.bottom = `${Math.min(54 + lift, maxBottom)}px`;
    }

    function placeUpdate() {
      if (!update || !root) return;
      if (root.classList.contains("wp-fs")) {
        update.style.bottom = "";
        return;
      }
      let lift = 54;
      if (panel && panel.classList.contains("open")) lift += Math.round(panel.getBoundingClientRect().height) + 12;
      if (toast && toast.classList.contains("show")) lift += Math.round(toast.getBoundingClientRect().height) + 8;
      const h = update.offsetHeight || 90;
      const maxBottom = Math.max(8, window.innerHeight - h - 8);
      update.style.bottom = `${Math.min(lift, maxBottom)}px`;
    }

    function renderUpdate() {
      if (!update || !root || !updateInfo) return;
      update.innerHTML = updatePendingRefresh
        ? `<strong>更新页面已打开</strong>
        <p>请在新页面确认安装，完成后刷新当前页面。</p>
        <div class="wp-update-actions">
          <button class="primary" id="wp-update-refresh">刷新页面</button>
          <button class="secondary" id="wp-update-log">查看更新日志</button>
        </div>`
        : `<strong>发现新版本 v${escapeHtml(updateInfo.latest)}</strong>
        <p>为避免房间版本不一致，请尽快更新脚本。</p>
        <div class="wp-update-actions">
          <button class="primary" id="wp-update-now">立即更新</button>
          <button class="secondary" id="wp-update-log">查看更新日志</button>
        </div>`;
      update.classList.add("show");
      const updateNow = update.querySelector("#wp-update-now");
      if (updateNow) updateNow.addEventListener("click", () => {
        handlers.openUpdate(updateInfo.url);
        updatePendingRefresh = true;
        renderUpdate();
      });
      const updateRefresh = update.querySelector("#wp-update-refresh");
      if (updateRefresh) updateRefresh.addEventListener("click", () => window.location.reload());
      update.querySelector("#wp-update-log").addEventListener("click", () => handlers.openUpdate(SCRIPT_CHANGELOG_URL));
      placeUpdate();
    }

    // Every bubble shows once and then hides itself — it is a heads-up, not
    // something the user has to dismiss. The panel keeps the full detail.
    function renderToast() {
      if (!toast || !root) return;
      const room = roomStore.get();
      const waiting = handlers.getWaitingFor ? handlers.getWaitingFor() : null;
      const request = handlers.getSeekRequest ? handlers.getSeekRequest() : null;
      const mismatch = handlers.getMismatchHost ? handlers.getMismatchHost() : null;
      const view = toastFor({
        waitingName: waiting ? waiting.name : "",
        request: request ? { id: request.id, fromName: request.fromName, label: fmt(request.time) } : null,
        mismatchUrl: mismatch && mismatch.url ? mismatch.url : "",
        // Bubble identity: the *video*, not its URL. A page whose query string
        // churns between reports would otherwise re-fire the same warning forever.
        mismatchKey: mismatch ? mismatch.videoKey || mismatch.url || "" : "",
        noticeText: noticeText,
        noticeTone: noticeTone,
        // The panel renders this as a standing bar; the bubble only covers the
        // case where the panel is closed, and toastFor drops it when it is open.
        autoplayBlocked: Boolean(handlers.autoplayBlocked && handlers.autoplayBlocked()),
        forceSync: Boolean(settings.get().forceSync),
        isHost: Boolean(room && room.role === "host"),
        panelOpen: Boolean(panel && panel.classList.contains("open"))
      });

      if (!view) {
        hideToast();
        toastShownKey = "";
        placeUpdate();
        return;
      }
      if (view.key === toastShownKey) return; // it already had its moment
      toastShownKey = view.key;
      toastText.textContent = view.text;
      toastActions.innerHTML = "";
      for (const id of view.actions) {
        const spec = TOAST_BUTTONS[id];
        if (!spec) continue;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.textContent = spec.label;
        if (spec.primary) btn.className = "primary";
        btn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          // 「跳转到一起看的视频」 opens a *new* tab, so it is the one action that
          // must not fire from anything but a real pointer press. A focused
          // button fires on Enter/Space with `detail === 0`, and so does a
          // synthetic `.click()` — both are exactly the "I never clicked that"
          // reports. Everything else here only nudges the player, where a
          // keyboard click is harmless and convenient.
          if (id === "jump" && !(ev.isTrusted && ev.detail > 0)) {
            diagnostic("忽略非指针点击的跳转按钮", {
              trusted: Boolean(ev.isTrusted),
              detail: ev.detail
            });
            return;
          }
          hideToast();
          spec.run();
        });
        toastActions.appendChild(btn);
      }
      toastActions.style.display = view.actions.length ? "flex" : "none";
      toast.className = `wp-glass tone-${view.tone} show`;
      // Settle the pill first, then stack the bubble above it.
      updatePill(handlers.getRoomState());
      placeToast();
      placeUpdate();
      toastTimer = setTimeout(() => {
        toastTimer = null;
        if (toast) toast.classList.remove("show");
        // The pill shares this corner, so give it its spot back.
        updatePill(handlers.getRoomState());
      }, CONFIG.toastMs);
    }

    // There is no separate notice line any more: every message becomes a bubble.
    // `setNotice` therefore just records the text/tone and re-renders the bubble.
    function setNotice(text, persist, tone, force) {
      noticeText = text || "";
      noticeTone = tone || "info";
      // Event-like notices (a host drag, someone else's jump) should bubble every
      // time they happen, even though the text is identical: forget the "already
      // shown" marker so this one gets its own bubble.
      if (force && noticeText) toastShownKey = "";
      if (noticeTimer) clearTimeout(noticeTimer);
      noticeTimer = null;
      if (noticeText && !persist) {
        // Forget a transient message after a few seconds, so it cannot bubble
        // again later on. Same clock as the bubble: one sentence should not live
        // 4 seconds in the panel and 9 in the corner, or moving the panel out of
        // the way would look like the message came back.
        noticeTimer = setTimeout(() => {
          noticeTimer = null;
          noticeText = "";
          if (panel && panel.classList.contains("open")) render();
          renderToast();
        }, CONFIG.toastMs);
      }
      if (panel && panel.classList.contains("open")) render();
      renderToast();
    }

    function setUpdate(info) {
      updateInfo = info || null;
      if (!updateInfo) return;
      updatePendingRefresh = false;
      ensureMounted();
      setFabState(roomStore.inRoom() ? "in-room" : "idle");
      renderUpdate();
    }

    function setFabState(kind) {
      if (!fab) return;
      fab.classList.toggle("in-room", kind === "in-room");
      fab.classList.toggle("error", kind === "error");
    }

    function setFabVisible(visible) {
      if (!fab) return;
      fab.style.display = visible ? "" : "none";
    }

    function setConnectionState(state) {
      const next = state === "offline" ? "offline" : "online";
      // Called with "online" on every poll. Rendering on an unchanged state
      // rebuilt the open settings panel every few seconds and defeated the
      // `!settingsOpen` guard in onRoomUpdate right above it.
      if (connectionState === next) return;
      connectionState = next;
      if (root && panel && panel.classList.contains("open")) render();
    }

    // How many people in this room are actually present, and how many the room
    // still remembers. The pill used to show the plain length of the participant
    // list, which counts rows the server has not deleted yet — a room where
    // everybody left still advertised 「3 人」. Presence is decided exactly the way
    // the panel decides it (see participantRowFlags), so the two can never
    // disagree about who is in the room.
    function roomPresence(roomState) {
      const participants = (roomState && roomState.participants) || [];
      let online = 0;
      for (const p of participants) {
        // Presence is only about "have we heard anything from this row", so the
        // playback age it would otherwise need is passed as unknown: the row is
        // present or not, regardless of what it was last playing.
        const ageMs = presenceAgeSec(roomState, p) * 1000;
        const flags = participantRowFlags({
          status: p.status,
          role: p.role,
          state: p.state || {},
          ageMs,
          // Presence does not depend on the video or on who is playing, so both
          // are moot here: somebody watching the panel with no tab in charge
          // still counts as present.
          signal: undefined,
          hostVideoKey: null,
          staleMs: CONFIG.presenceWindowMs
        });
        if (!flags.inactive) online += 1;
      }
      return { online, total: participants.length };
    }

    // 「▶ 2 人」 when everyone is there, 「▶ 2/4 人」 when some are not: the room's
    // size still matters (it is who you invited), but the count that has to be
    // readable at a glance is how many are actually watching.
    function pillLabel({ online, total }) {
      if (total <= 0) return "▶ 0 人";
      return online >= total ? `▶ ${online} 人` : `▶ ${online}/${total} 人`;
    }

    function updatePill(roomState) {
      if (!pill) return;
      const mode = settings.get().displayMode;
      // The pill and the panel share the same corner — while the panel is open
      // the pill would only show up as a blurry smudge behind the glass. A
      // bubble does not suppress it: the bubble stacks above it instead.
      const panelOpen = Boolean(panel && panel.classList.contains("open"));
      if ((mode !== "pill" && mode !== "pinned") || !roomStore.inRoom() || panelOpen) {
        pill.classList.remove("show");
        return;
      }
      const label = pillLabel(roomPresence(roomState));
      // Only touch the DOM when it changes: this runs on every poll.
      if (pill.textContent !== label) pill.textContent = label;
      pill.classList.add("show");
    }

    // A slow request must not look like a dead button: the label changes until
    // the flow finishes (success re-renders the panel, failure re-renders it too).
    function setBusy(btn, label) {
      if (!btn) return;
      btn.disabled = true;
      btn.textContent = label;
    }

    function inlineNoticeMarkup() {
      if (!noticeText) return "";
      const tone = noticeTone === "error" || noticeTone === "warn" ? noticeTone : "info";
      return `<div class="wp-inline-notice tone-${tone}" role="status">${escapeHtml(noticeText)}</div>`;
    }

    function renderIdle() {
      const cfg = settings.get();
      const lastRoom = roomStore.last();
      if (!displayNameDraft && cfg.displayName) displayNameDraft = cfg.displayName;
      body.innerHTML = `
        <div class="wp-panel-head">
          <div class="wp-panel-title">一起看</div>
          <div class="wp-h-actions"><button class="ghost wp-icon-button" id="wp-settings" title="设置" aria-label="设置">
            <svg class="wp-icon" viewBox="0 0 1024 1024" aria-hidden="true"><path fill="#8a8a8a" d="M449.194667 82.346667a128 128 0 0 1 125.610666 0l284.16 160a128 128 0 0 1 65.194667 111.530666v316.245334a128 128 0 0 1-65.194667 111.530666l-284.16 160a128 128 0 0 1-125.610666 0l-284.16-160a128 128 0 0 1-65.194667-111.530666V353.877333A128 128 0 0 1 165.034667 242.346667z m83.754666 74.410666a42.666667 42.666667 0 0 0-41.898666 0L206.933333 316.714667a42.666667 42.666667 0 0 0-21.76 37.162666v316.245334a42.666667 42.666667 0 0 0 21.76 37.162666l284.16 160a42.666667 42.666667 0 0 0 41.898667 0l284.16-160a42.666667 42.666667 0 0 0 21.76-37.162666V353.877333a42.666667 42.666667 0 0 0-21.76-37.162666zM512 341.333333a170.666667 170.666667 0 1 1 0 341.333334 170.666667 170.666667 0 0 1 0-341.333334z m0 85.333334a85.333333 85.333333 0 1 0 0 170.666666 85.333333 85.333333 0 0 0 0-170.666666z"/></svg>
          </button></div>
        </div>
        <div class="wp-sub">创建房间或输入房间码，和朋友同步进度</div>
        ${inlineNoticeMarkup()}
        <div class="wp-idle-form">
          <div class="wp-idle-create">
            <div class="row"><input id="wp-name" placeholder="你的昵称" value="${escapeHtml(displayNameDraft)}" maxlength="20" autocomplete="off" aria-describedby="wp-name-error"></div>
            <div class="row">
              <button class="action" id="wp-create" style="width:100%">创建房间</button>
            </div>
          </div>
          <div id="wp-name-error" class="wp-input-error" role="alert" hidden>请输入昵称</div>
          <div class="wp-idle-divider" aria-hidden="true"><span>或加入已有房间</span></div>
          <div class="wp-idle-join">
            <input class="wp-room-code-input" id="wp-join-code" placeholder="房间码" maxlength="6" minlength="6" style="text-transform:uppercase">
            <button class="ghost" id="wp-join">加入</button>
          </div>
          ${lastRoom && lastRoom.recoveryToken ? `<div class="wp-idle-resume"><button class="ghost" id="wp-resume">进入上次的房间（${escapeHtml(lastRoom.roomId || "") }）</button></div>` : ""}
        </div>
      `;
      const nameInput = body.querySelector("#wp-name");
      const nameError = body.querySelector("#wp-name-error");
      const validateName = () => {
        const value = Array.from(nameInput.value.trim()).slice(0, 20).join("");
        nameInput.value = value;
        const invalid = !value;
        nameInput.classList.toggle("wp-invalid", invalid);
        nameError.hidden = !invalid;
        return !invalid;
      };
      nameInput.addEventListener("input", (e) => {
        e.target.value = Array.from(e.target.value).slice(0, 20).join("");
        displayNameDraft = e.target.value;
        settings.update({ displayName: e.target.value });
        if (e.target.value.trim()) validateName();
      });
      setTimeout(() => nameInput.focus(), 0);
      body.querySelector("#wp-settings").addEventListener("click", openSettings);
      const resumeBtn = body.querySelector("#wp-resume");
      if (resumeBtn) resumeBtn.addEventListener("click", () => handlers.resume(lastRoom));
      // Proof that the click actually reached the button. If the user reports
      // "clicking does nothing" and this never appears, something is covering the
      // panel (see the overlay probe in open()) — not a logic bug.
      body.querySelector("#wp-create").addEventListener("click", (ev) => {
        console.info("[一起看] 已点击「创建房间」");
        if (!validateName()) return;
        setBusy(ev.currentTarget, "创建中…");
        handlers.create();
      });
      body.querySelector("#wp-join").addEventListener("click", (ev) => {
        if (!validateName()) return;
        const codeInput = body.querySelector("#wp-join-code");
        const code = codeInput.value.trim().toUpperCase();
        console.info("[一起看] 已点击「加入」，房间码:", code);
        if (!/^[A-Z0-9]{6}$/.test(code)) {
          codeInput.focus();
          setNotice("请输入6位房间码", false, "error", true);
          return;
        }
        setBusy(ev.currentTarget, "加入中…");
        handlers.join(code);
      });
    }

    // The room code button. Kept as a separate name because its wording is its
    // own ("房间码"), but the copying itself is the module-level helper so the
    // manager menu and the panel can never drift apart again.
    function copyFallback(text) {
      const result = copyText(text);
      setNotice(result.ok ? "房间码已复制" : "请手动复制房间码");
    }

    // What the row for one participant may say. Pure so the rules can be tested
    // without a DOM, and because these verdicts kept contradicting each other
    // when they lived inline: a departed member showed 「已离开」 and
    // 「不在同一视频」 and their last position, all at once.
    //
    // Two independent facts, deliberately not derived from one another:
    //   - present : the person still has the room open (any tab pings)
    //   - playback: a tab of theirs is driving the player, and how recently
    // A member who joined but never took over is present with no playback at all;
    // that used to be indistinguishable from offline, because only the syncing tab
    // wrote anything.
    //
    // `inactive` (= not present) gates anything describing "what somebody is doing
    // now". `signal` then says how much we know about their playback, using the
    // exact same three states the follower acts on — so a row can never claim the
    // position is current while the follower has already stopped trusting it.
    //
    //   signal "live"    fresh playback      → show the clock ticking
    //   signal "stale"   playback aged out   → time frozen + 「延迟」
    //   signal "offline" no playback / gone  → 「未同步」 (or nothing, if the row
    //                                          itself is inactive)
    function participantRowFlags({
      status,
      role,
      state,
      ageMs,
      signal,
      hostVideoKey,
      staleMs
    }) {
      const st = state || {};
      const explicitlyLeft = status === "left";
      const fresh = ageMs < staleMs;
      const confirmedOffline = status === "offline" || (!explicitlyLeft && !fresh);
      const isHost = role === "host";
      const inactive = explicitlyLeft || confirmedOffline;

      const statusLabel = !inactive
        ? ""
        : explicitlyLeft
          ? "已离开"
          : "已离线";

      // Playback freshness, expressed as the same three states the follower uses.
      const playback = inactive ? "offline" : signal || "offline";
      const syncing = playback === "live";
      const lagging = playback === "stale";
      // Nothing is driving a player at all (no tab, or it never reported).
      const idle = !inactive && playback === "offline";

      // Whether somebody is on the same video says nothing about a person who is
      // not playing anything.
      const differs =
        !inactive && syncing && Boolean(hostVideoKey && st.videoKey && st.videoKey !== hostVideoKey);
      const forced = differs && Boolean(st.forceSync);
      const mismatch = !inactive && syncing && role !== "host" && differs && !forced;

      return {
        inactive,
        live: !inactive,
        playback,
        syncing,
        lagging,
        idle,
        explicitlyLeft,
        isHost,
        statusLabel,
        differs,
        forced,
        mismatch,
        rate: Number(st.rate) > 0 && Number.isFinite(Number(st.rate)) ? Number(st.rate) : 1,
        paused: st.paused
      };
    }

    // Builds the in-room panel markup. Pure: it reads state and returns a string,
    // so render() can compare the result against what is already on screen and
    // skip the rebuild entirely when nothing changed. Any binding that depends on
    // which buttons exist lives in renderRoomPanel(). The ticker's snapshot is
    // taken by render(), not here — keeping it out is what makes the comparison
    // above a pure string compare.
    function buildRoomPanel(roomState) {
      const room = roomStore.get();
      const cfg = settings.get();
      const detected = handlers.isVideoDetected();
      const active = handlers.isActive();
      // No snapshot yet. That is a different fact from "nobody is hosting", and
      // saying 「房间暂时没有房主」 here is what made every page load and every join
      // flash a claim that was simply false: the room did have a host, we had not
      // heard from the server yet. Stay quiet about what we do not know.
      //
      // A snapshot that belongs to a *different* room counts as none: `lastRoomState`
      // is only ever replaced by a successful fetch, so right after joining a new
      // room the panel would otherwise describe the previous room's roster — the
      // same mistake one room over.
      const loading = roomState == null || roomState.roomId !== room.roomId;
      const participants = (roomState && roomState.participants) || [];
      const hostParticipant =
        participants.find((p) => p.participantId === (roomState && roomState.hostParticipantId)) ||
        participants.find((p) => p.role === "host") ||
        null;
      // Gone means "we heard nothing at all" — reports or heartbeats. Measured on
      // the row's refresh time, not on the last playback report, so a host who
      // keeps the room open without a player stays present.
      const hostAgeMs = hostParticipant ? presenceAgeSec(roomState, hostParticipant) * 1000 : 0;
      const hostLeft = Boolean(hostParticipant && hostParticipant.status === "left");
      const hostOffline = Boolean(
        hostParticipant &&
        !hostLeft &&
        (hostParticipant.status === "offline" || hostAgeMs >= CONFIG.presenceWindowMs)
      );
      // Present but not driving a player. The room has no timeline while this
      // lasts, so members stop following — but the host has NOT gone, and
      // offering 「成为房主」 here is what produced 「你是房主」 and 「房主已离线」 on
      // screen at the same time.
      //
      // Three separate questions, and mixing them up is what made the panel claim
      // 「未同步」 for a host who was plainly playing:
      //   · has this person published a position at all?  → no player ⇒ 未同步
      //   · is that position fresh enough to move a player to? → the 3.5s cap
      //     inside applyFollow, which is what `followSignalState` answers
      //   · are their reports still arriving? → the label, on
      //     playbackLabelStaleMs (10s), because reports are 3s apart
      const hostState = (hostParticipant && hostParticipant.state) || null;
      const hostPlayback = playbackFacts(hostState, roomState, CONFIG);
      // No position published at all (a player-less page): nothing to follow, so
      // this is the 「未同步」 case and not a freshness problem.
      const hostIdle = Boolean(hostParticipant && !hostLeft && !hostOffline && hostPlayback === null);
      // `hostIdle` cannot answer this one on its own: a room with no host row at
      // all also has `hostPlayback === null`, and reading `.ageSec` off it is what
      // crashed the panel for every host-less room.
      const hostPlaybackSignal =
        hostPlayback === null
          ? "offline"
          : playbackLabelSignal(hostPlayback.ageSec, hostAgeMs / 1000, CONFIG, hostPlayback.frozen);
      const hostSyncing = Boolean(
        hostParticipant && !hostLeft && !hostOffline && !hostIdle && hostPlaybackSignal === "live"
      );
      // Reports are arriving, just not recently enough to trust the position.
      // Deliberately NOT called 未同步: the host is syncing, we are merely behind.
      const hostLagging = Boolean(
        hostParticipant && !hostLeft && !hostOffline && !hostIdle && hostPlaybackSignal === "stale"
      );
      // A room with no host row at all is not a room with a host: leaving (or being
      // removed) clears the pointer and deletes the row, so there is nothing left
      // to test for silence. Without this the panel showed no status bar and no
      // host at once, and the only 成为房主 button in the UI was never rendered —
      // the room could not be taken over by anybody, ever.
      const hostAbsent = !hostParticipant;
      // Somebody is only "absent" when the row is gone or silent — never merely
      // because it stopped playing.
      const hostCanBeClaimed = room.role !== "host" && (hostAbsent || hostLeft || hostOffline);
      const hostStatusText = hostAbsent
        ? "房间暂时没有房主"
        : hostLeft
          ? "房主已离开"
          : hostOffline
            ? "房主已离线"
            : hostIdle
              ? "房主未在同步"
              : hostLagging
                ? "房主进度延迟"
                : "";
      const hostStatusBar = hostStatusText
        ? '<div id="wp-host-status" class="' + (hostCanBeClaimed ? "claimable" : "") + '">' +
            '<span>' + hostStatusText + '</span>' +
            (hostCanBeClaimed ? '<button class="ghost wp-claim-host' + (claimingHost ? ' is-loading' : '') + '"' + (claimingHost ? ' disabled aria-busy="true"' : '') + '>' +
              (claimingHost ? '<span class="wp-spinner" aria-hidden="true"></span>正在成为房主…' : '成为房主') +
            '</button>' : "") +
          '</div>'
        : "";
      const hostKey = (() => {
        const h =
          participants.find((p) => p.participantId === (roomState && roomState.hostParticipantId)) ||
          participants.find((p) => p.role === "host");
        return h && h.state ? h.state.videoKey : null;
      })();

      const list = participants
        .map((p) => {
          // Two different ages, because a row answers two different questions.
          //  · `age`  — has this person been heard from at all? Reports and pings
          //             both count, so a tab watching the panel stays present.
          //  · below — how much we know about their *playback*, from `syncedAt`
          //             only, so a heartbeat cannot make an old position look live.
          const age = presenceAgeSec(roomState, p) * 1000;
          const st = p.state || {};
          // How much we know about this person's playback. Derived from `syncedAt`
          // (stamped on every playback report) and NOT from the row's `updatedAt`:
          // a presence ping also refreshes `updatedAt`, so using that would call
          // somebody "syncing" merely because a background tab is alive.
          //
          // `null` = nothing to follow at all, which is the only case that deserves
          // 「未同步」. Otherwise this is just an age, and the label threshold
          // decides between 「」and 「延迟」 — see playbackLabelSignal.
          const facts = playbackFacts(st, roomState, CONFIG);
          const playbackSignal =
            facts === null
              ? "offline"
              : playbackLabelSignal(facts.ageSec, age / 1000, CONFIG, facts.frozen);
          // Only the clock comes from the live player; the tags above (video key,
          // force-sync, mismatch) stay on the reported state so they keep their
          // meaning.
          const localSelf =
            active && room && p.participantId === room.participantId ? handlers.getLocalState() : null;
          // Every "is this person present / syncing / on the right video" verdict
          // comes from one place, so the labels cannot contradict each other.
          //
          // This tab is the exception: its own row is drawn from the live player,
          // so a report that merely failed to reach the server (a dropped link, a
          // long stall before the next heartbeat) must not mask a player the user
          // is looking at. "I am right here, and I am playing" does not need the
          // server's opinion.
          const flags = participantRowFlags({
            status: localSelf ? "active" : p.status,
            role: p.role,
            state: st,
            ageMs: localSelf ? 0 : age,
            signal: localSelf ? "live" : playbackSignal,
            hostVideoKey: hostKey,
            staleMs: CONFIG.presenceWindowMs
          });
          const { inactive, live, syncing, lagging, idle, isHost, forced, mismatch } = flags;
          const clockState = localSelf || st;
          // A playback indicator, a position and a speed badge all describe what
          // somebody is doing *now*. A row that is not present, or is present but
          // not driving any player, shows neither (see participantRowFlags).
          const playing = clockState.paused === false ? "▶" : "⏸";
          // Say it out loud when somebody is not at 1×: otherwise a 1.5× host just
          // looks like the room keeps drifting for no reason.
          const rateValue = flags.rate;
          const rateBadge =
            syncing && Math.abs(rateValue - 1) >= 0.01
              ? `<span class="wp-rate">${Math.round(rateValue * 100) / 100}×</span>`
              : "";
          // A member who picked their own speed is about to be pulled back to the
          // host's, so say it rather than letting the switch look arbitrary.
          const rateHolding =
            syncing && localSelf && room.role !== "host" && handlers.manualRateProtectionLeftMs() > 0
              ? `<span class="wp-rate wp-rate-holding" title="稍后回到房主倍速">暂停跟随倍速</span>`
              : "";
          const tag = forced
            ? '<span class="wp-mismatch-tag wp-forced">强制同步</span>'
            : mismatch
              ? '<span class="wp-mismatch-tag">不在同一视频</span>'
              : "";
          const transfer = room.role === "host" && p.role !== "host" && p.status === "active"
            ? `<button class="wp-transfer" data-participant="${escapeHtml(p.participantId)}">转让</button>` : "";
          // Hosts can clear a row that is already gone. This is the only way to
          // tidy up the roster: joining mints a new identity every time, so
          // coming back to a room you left leaves the old row (and its nickname)
          // sitting there forever. Deliberately NOT offered for a participant
          // who is still here — that would be a kick, not a clean-up.
          const removable = room.role === "host" && !isHost && inactive;
          const claim = "";
          const statusTag = flags.statusLabel
            ? `<span class="wp-status-tag">${flags.statusLabel}</span>`
            : "";
          // Present, but nothing of theirs is driving the player. Shown as a plain
          // state, not a warning: it is a normal thing for somebody who joined and
          // has not picked a tab yet.
          const idleTag = idle ? '<span class="wp-status-tag wp-idle-tag">未同步</span>' : "";
          // Their playback write aged out: we still show the last known position,
          // frozen, and say why it is not moving. Deliberately quieter than 未同步
          // and than a warning — it usually clears itself within a heartbeat.
          //
          // Hosts only. 「延迟」 answers "why is the clock I am following standing
          // still", and only the host's clock is followed by anybody (applyFollow
          // never reads a member's position). On a member row the same word would
          // describe a number nobody is using, and it fired for every backgrounded
          // member tab — throttled timers write every 15–25s, so the tag came and
          // went on its own. 「在同步」/「未同步」/「已离线」 already say everything
          // a member row needs to say.
          const lagTag = lagging && isHost ? '<span class="wp-status-tag wp-lag-tag">延迟</span>' : "";
          const removeButton = removable
            ? `<button class="wp-remove" data-participant="${escapeHtml(p.participantId)}" data-name="${escapeHtml(
                p.displayName || "朋友"
              )}" title="移除这条已离开的记录" aria-label="移除这条已离开的记录">移除</button>`
            : "";
          const hostTag = isHost
            ? `<span class="wp-host-tag${inactive ? " inactive" : ""}">房主</span>`
            : "";
          // The dot answers one question at a glance: is this person's playback
          // what the room is following right now? It used to be green for
          // everyone still connected, which made 未同步 and 延迟 look identical to
          // 在同步 — the same green dot with a different tag beside it. The colour
          // now matches the tag, and the title spells it out so the dot does not
          // depend on colour alone.
          const dot = inactive
            ? { cls: "stale", title: "已离开房间" }
            : mismatch
              ? { cls: "mismatch", title: "不在房主的视频" }
              : idle
                ? { cls: "pending", title: "在线，但没有在播放" }
                : lagging
                  ? { cls: "pending", title: "在线，进度更新较慢" }
                  : syncing
                    ? { cls: "fresh", title: "在线，正在同步" }
                    : { cls: "pending", title: "在线，但没有在播放" };
          return `<div class="wp-p">
            <span class="wp-dot ${dot.cls}" title="${dot.title}"></span>
            <span class="wp-name${mismatch ? " wp-mismatch" : ""}">${escapeHtml(p.displayName || "朋友")}${
            `${hostTag}${statusTag}${idleTag}${lagTag}${tag}`}</span>
            <span class="wp-time">${
              inactive
                ? removeButton
                : idle
                  ? ""
                  : // syncing or lagging: both have a last-known position worth
                    // showing. It is frozen rather than extrapolated while lagging —
                    // paintClocks() reads the same state, so the two agree.
                    // The clock starts empty on purpose: it is the one value that
                    // changes between polls, and paintClocks() fills it immediately
                    // after the markup lands. Leaving it out of the template keeps
                    // two renders of an unchanged room byte-identical, so nothing
                    // gets rebuilt just to move a digit.
                    `${transfer}${playing} <span class="wp-clock" data-pid="${escapeHtml(p.participantId)}"></span>${rateBadge}${rateHolding}${claim}`
            }</span>
          </div>`;
        })
        .join("");

      // Sync is never taken over automatically, so a tab that is not the chosen one
      // always offers the button. The wording has to tell four states apart:
      // nobody owns sync (where a member lands right after joining), somebody else
      // owns it, the recorded owner has been silent for minutes (closed or
      // crashed — but *not* merely backgrounded, which is why that threshold is
      // minutes), and the leftover case where the record still names this very tab
      // even though nothing is running here. That last one used to read 「同步正在
      // 另一个标签页进行」 — about ourselves, and about a tab that is doing nothing.
      const mismatchHost = handlers.getMismatchHost();
      // The warning (and the jump button inside it) matters most exactly when this
      // tab is NOT the syncing one — right after joining, say: jumping opens the
      // shared video in a new tab and hands the job to it. Only the wording has to
      // differ, because a tab that was never following has not "paused following".
      const differentVideo = room.role !== "host" && Boolean(mismatchHost && mismatchHost.url);

      const ownerTab = active ? null : handlers.ownerTabId();
      const abandoned = Boolean(ownerTab && handlers.ownerLooksAbandoned());
      const mineLeftover =
        Boolean(ownerTab) && !abandoned && Boolean(handlers.ownerIsThisTab && handlers.ownerIsThisTab());
      const otherTabSyncing = !active && Boolean(ownerTab) && !abandoned && !mineLeftover;

      // When a member is on a different video and no other tab is syncing yet,
      // offering 「同步当前标签页」 is a dead end (activating immediately pauses
      // on mismatch). Collapse into the single mismatch card so only one primary
      // action competes for attention.
      const hideStandbyForMismatch = !active && differentVideo && !otherTabSyncing;
      const standbyBlock =
        active || hideStandbyForMismatch
          ? ""
          : (() => {
              const hint = !ownerTab
                ? "还没有标签页接管同步"
                : abandoned
                  ? "上次同步的标签页似乎已关闭"
                  : mineLeftover
                    ? "同步已停止，可以重新接管"
                    : "同步正在另一个标签页进行";
              return `<div id="wp-standby">
                <span class="wp-standby-title">当前标签页未在同步</span>
                <span class="wp-standby-hint">${hint}</span>
                <button class="action" id="wp-activate">同步当前标签页</button>
              </div>`;
            })();

      // Conversely, when another tab is already syncing the room, this tab is
      // just side-browsing — keep the calm standby card and skip the orange bar.
      const mismatchBar =
        !differentVideo || otherTabSyncing
          ? ""
          : !active
            ? `<div id="wp-mismatch-bar">当前未同步，你和大家不在同一个视频。
                <button id="wp-goto">跳转到一起看的视频</button>${
                  detected ? '<button class="ghost" id="wp-force">仍在此页强制同步</button>' : ""
                }</div>`
            : cfg.forceSync
              ? `<div id="wp-mismatch-bar" class="info">已强制同步：你和房主不在同一页面，进度仍会跟随。
                  <button class="ghost" id="wp-unforce">取消强制同步</button></div>`
              : `<div id="wp-mismatch-bar">你和大家不在同一个视频，已暂停跟随。
                  <button id="wp-goto">跳转到一起看的视频</button>
                  <button class="ghost" id="wp-force">强制同步</button></div>`;

      // Host only: somebody dragged their bar and wants the room to follow.
      const seekReq = handlers.getSeekRequest();
      const requestBar = seekReq
        ? `<div id="wp-seek-req"><b>${escapeHtml(seekReq.fromName)}</b> 请求跳转至 ${fmt(seekReq.time)}
            <div class="row">
              <button class="action" id="wp-req-accept">跟随 TA</button>
              <button class="ghost" id="wp-req-ignore">忽略</button>
            </div></div>`
        : "";

      // The host came back after a long silence and the two sides are now far
      // apart. Asking is the only safe move: jumping automatically would teleport
      // a member who has legitimately watched on for ten minutes.
      // `driftSec` is host position minus ours, so a positive number means the
      // host is further along — read it from the number itself, not from who
      // "should" be ahead.
      const resume = room.role !== "host" ? handlers.getPendingHostResume() : null;
      const resumeBar = resume
        ? `<div id="wp-resume-bar">房主已恢复，当前相差 ${fmt(
            Math.abs(resume.driftSec)
          )}${resume.driftSec > 0 ? "（房主在前面）" : "（你在前面）"}
            <div class="row">
              <button class="action" id="wp-resume-follow">同步到房主</button>
              <button class="ghost" id="wp-resume-keep">继续自己看</button>
            </div></div>`
        : "";

      // Everyone: somebody's playback is stuck, so we all wait for them.
      const waiting = handlers.getWaitingFor();
      const waitBar = waiting
        ? `<div id="wp-wait-bar">等待 ${escapeHtml(waiting.name)} 缓冲…${
            room.role === "host" ? '<button class="ghost" id="wp-skip-wait">不等了，继续播放</button>' : ""
          }</div>`
        : "";
      const connectionBar = connectionState === "offline"
        ? `<div class="wp-connection" role="status"><span>同步连接中断</span><button class="ghost" id="wp-retry">重试</button></div>`
        : "";
      // A standing condition gets a standing bar. The bubble version of this
      // message vanished after a few seconds, which is exactly the wrong
      // lifetime: the tab keeps refusing to play until it is clicked, no matter
      // how long the user takes to look at it.
      const autoplayBar = handlers.autoplayBlocked && handlers.autoplayBlocked()
        ? `<div class="wp-connection" role="status"><span>浏览器拦截了自动播放，点一下这个标签页就能跟上房主</span></div>`
        : "";
      const canSyncHost = room.role !== "host" && detected && active && !mismatchHost;
      const followerControls = room.role === "host"
        ? ""
        : `${canSyncHost ? '<div class="row"><button class="ghost" id="wp-jump" style="width:100%">同步房主进度</button></div>' : ""}
        <label class="wp-toggle"><input type="checkbox" id="wp-follow-progress" ${
          cfg.autoFollowProgress ? "checked" : ""
        }><span class="wp-box"></span><span>自动跟随房主进度</span>
          <span class="wp-hint">漂移 &gt; ${CONFIG.driftThresholdSec} 秒，含倍速</span></label>
        <label class="wp-toggle"><input type="checkbox" id="wp-follow-pp" ${
          cfg.followPlayPause ? "checked" : ""
        }><span class="wp-box"></span><span>跟随房主播放/暂停</span></label>`;
      const autoOpenToggle = room.role === "host"
        ? ""
        : `<label class="wp-toggle"><input type="checkbox" id="wp-auto-open-host" ${
            cfg.autoOpenHostVideo ? "checked" : ""
          }><span class="wp-box"></span><span>自动打开房主视频</span>
            <span class="wp-hint">房主切换时</span></label>`;

      const html = `
        <div class="wp-panel-head">
          <div class="wp-panel-title"><span>房间</span><span id="wp-code">${escapeHtml(room.roomId)}</span></div>
          <div class="wp-h-actions"><button class="ghost wp-icon-button" id="wp-copy" title="复制房间码" aria-label="复制房间码"><svg class="wp-icon" viewBox="0 0 1024 1024" aria-hidden="true"><path fill="#8a8a8a" d="M661.333333 234.666667A64 64 0 0 1 725.333333 298.666667v597.333333a64 64 0 0 1-64 64h-469.333333A64 64 0 0 1 128 896V298.666667a64 64 0 0 1 64-64z m-21.333333 85.333333H213.333333v554.666667h426.666667v-554.666667z m191.829333-256a64 64 0 0 1 63.744 57.856l0.256 6.144v575.701333a42.666667 42.666667 0 0 1-85.034666 4.992l-0.298667-4.992V149.333333H384a42.666667 42.666667 0 0 1-42.368-37.674666L341.333333 106.666667a42.666667 42.666667 0 0 1 37.674667-42.368L384 64h447.829333z"/></svg></button><button class="ghost wp-icon-button" id="wp-settings" title="设置" aria-label="设置">
            <svg class="wp-icon" viewBox="0 0 1024 1024" aria-hidden="true"><path fill="#8a8a8a" d="M449.194667 82.346667a128 128 0 0 1 125.610666 0l284.16 160a128 128 0 0 1 65.194667 111.530666v316.245334a128 128 0 0 1-65.194667 111.530666l-284.16 160a128 128 0 0 1-125.610666 0l-284.16-160a128 128 0 0 1-65.194667-111.530666V353.877333A128 128 0 0 1 165.034667 242.346667z m83.754666 74.410666a42.666667 42.666667 0 0 0-41.898666 0L206.933333 316.714667a42.666667 42.666667 0 0 0-21.76 37.162666v316.245334a42.666667 42.666667 0 0 0 21.76 37.162666l284.16 160a42.666667 42.666667 0 0 0 41.898667 0l284.16-160a42.666667 42.666667 0 0 0 21.76-37.162666V353.877333a42.666667 42.666667 0 0 0-21.76-37.162666zM512 341.333333a170.666667 170.666667 0 1 1 0 341.333334 170.666667 170.666667 0 0 1 0-341.333334z m0 85.333334a85.333333 85.333333 0 1 0 0 170.666666 85.333333 85.333333 0 0 0 0-170.666666z"/></svg>
          </button></div>
        </div>
        <div class="wp-sub">${room.role === "host" ? "你是房主" : "参与者"} ·
          ${detected ? "已检测到播放器" : "未检测到播放器"}</div>
        ${inlineNoticeMarkup()}
        ${loading ? "" : hostStatusBar}
        ${autoplayBar}
        ${connectionBar}
        ${standbyBlock}
        ${mismatchBar}
        ${waitBar}
        ${requestBar}
        ${resumeBar}
        <div id="wp-list">${
          loading
            ? '<div class="wp-empty">正在获取房间状态…</div>'
            : list || '<div class="wp-empty">暂无参与者</div>'
        }</div>
        ${followerControls}
        ${autoOpenToggle}
        ${
          room.role === "host"
            ? `<label class="wp-toggle"><input type="checkbox" id="wp-auto-accept" ${
                cfg.seekRequestAutoAccept ? "checked" : ""
              }><span class="wp-box"></span><span>自动接受成员拖动</span>
                <span class="wp-hint">不再逐次询问</span></label>`
            : ""
        }
        <button class="ghost" id="wp-leave">离开房间</button>
      `;
      return html;
    }

    // Puts the room panel on screen and wires its buttons. Only ever called when
    // the markup actually differs, because replacing innerHTML is what costs us
    // the pointer's :hover state.
    function renderRoomPanel(html, roomState) {
      const seekReq = handlers.getSeekRequest();
      const room = roomStore.get();
      body.innerHTML = html;
      const activateBtn = body.querySelector("#wp-activate");
      if (activateBtn) activateBtn.addEventListener("click", () => handlers.activate());
      const gotoBtn = body.querySelector("#wp-goto");
      if (gotoBtn) gotoBtn.addEventListener("click", () => handlers.jumpToHostVideo());
      const forceBtn = body.querySelector("#wp-force");
      if (forceBtn) forceBtn.addEventListener("click", () => forceSyncHere());
      const unforceBtn = body.querySelector("#wp-unforce");
      if (unforceBtn) unforceBtn.addEventListener("click", () => setForceSync(false));
      const retryBtn = body.querySelector("#wp-retry");
      if (retryBtn) retryBtn.addEventListener("click", async () => {
        retryBtn.disabled = true;
        retryBtn.textContent = "重试中…";
        await handlers.retrySync();
        if (body && body.contains(retryBtn)) {
          retryBtn.disabled = false;
          retryBtn.textContent = "重试";
        }
      });
      body.querySelector("#wp-copy").addEventListener("click", () => {
        const done = () => setNotice("房间码已复制");
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(room.roomId).then(done).catch(() => copyFallback(room.roomId));
        } else copyFallback(room.roomId);
      });
      body.querySelector("#wp-settings").addEventListener("click", openSettings);
      body.querySelectorAll(".wp-transfer").forEach((button) => {
        button.addEventListener("click", () => handlers.transferHost(button.dataset.participant));
      });
      body.querySelectorAll(".wp-remove").forEach((button) => {
        button.addEventListener("click", () =>
          handlers.removeParticipant(button.dataset.participant, button.dataset.name)
        );
      });
      body.querySelectorAll(".wp-claim-host").forEach((button) => {
        button.addEventListener("click", () => handlers.claimHost());
      });
      const jumpBtn = body.querySelector("#wp-jump");
      if (jumpBtn) jumpBtn.addEventListener("click", () => handlers.jumpToHost());
      const followProgress = body.querySelector("#wp-follow-progress");
      if (followProgress) followProgress.addEventListener("change", (e) =>
        settings.update({ autoFollowProgress: e.target.checked })
      );
      const followPlayPause = body.querySelector("#wp-follow-pp");
      if (followPlayPause) followPlayPause.addEventListener("change", (e) =>
        settings.update({ followPlayPause: e.target.checked })
      );
      const autoOpenHost = body.querySelector("#wp-auto-open-host");
      if (autoOpenHost) autoOpenHost.addEventListener("change", (e) =>
        settings.update({ autoOpenHostVideo: e.target.checked })
      );
      const autoAcceptBox = body.querySelector("#wp-auto-accept");
      if (autoAcceptBox) {
        autoAcceptBox.addEventListener("change", (e) =>
          settings.update({ seekRequestAutoAccept: e.target.checked })
        );
      }
      // The co-op bars only exist while they are relevant.
      const acceptReq = body.querySelector("#wp-req-accept");
      if (acceptReq) {
        acceptReq.addEventListener("click", () => handlers.acceptSeekRequest(seekReq && seekReq.id));
      }
      const ignoreReq = body.querySelector("#wp-req-ignore");
      if (ignoreReq) {
        ignoreReq.addEventListener("click", () => handlers.ignoreSeekRequest(seekReq && seekReq.id));
      }
      const skipWaitBtn = body.querySelector("#wp-skip-wait");
      if (skipWaitBtn) skipWaitBtn.addEventListener("click", () => handlers.skipWait());
      const resumeFollow = body.querySelector("#wp-resume-follow");
      if (resumeFollow) resumeFollow.addEventListener("click", () => handlers.resolveHostResume(true));
      const resumeKeep = body.querySelector("#wp-resume-keep");
      if (resumeKeep) resumeKeep.addEventListener("click", () => handlers.resolveHostResume(false));
      body.querySelector("#wp-leave").addEventListener("click", () => handlers.leave());
    }

    function renderSettings() {
      const prevHelpOpen = Boolean(body.querySelector(".wp-menu-help[open]"));
      const prevBlockedList = body.querySelector(".wp-blocked-list");
      const prevBlockedScrollTop = prevBlockedList ? prevBlockedList.scrollTop : 0;
      const cfg = settings.get();
      const diagCount = diagLog.count();
      const allowedSites = siteMatch.listAll().allowed;
      const allowedSitesMarkup = allowedSites.length
        ? `<div class="wp-blocked-sites-title"><span>已允许域名</span><button class="ghost wp-blocked-clear" id="wp-clear-blocked">全部解除</button></div><div class="wp-blocked-list">${allowedSites
            .map(
              (host) => `<div class="wp-blocked-row"><span class="wp-blocked-host" title="${escapeHtml(host)}">${escapeHtml(
                host
              )}</span><button class="ghost wp-icon-button wp-unblock-site" data-host="${escapeHtml(host)}" title="解除" aria-label="解除">
                <svg class="wp-icon" viewBox="0 0 1024 1024" aria-hidden="true"><path fill="#8a8a8a" d="M878.54 226.544h-40.717v651.469c0 44.976-36.458 81.434-81.434 81.434H267.787c-44.976 0-81.434-36.458-81.434-81.434V226.544h-40.717c-22.488 0-40.717-18.229-40.717-40.717s18.229-40.717 40.717-40.717h244.301c0-44.976 36.458-81.434 81.434-81.434h81.434c44.976 0 81.434 36.458 81.434 81.434H878.54c22.488 0 40.717 18.229 40.717 40.717s-18.229 40.717-40.717 40.717z m-122.151 0H267.787v651.469h488.602V226.544z m-325.734 81.434c22.488 0 40.717 18.229 40.717 40.717v407.168c0 22.488-18.229 40.717-40.717 40.717s-40.717-18.229-40.717-40.717V348.695c0-22.488 18.229-40.717 40.717-40.717z m162.867 0c22.488 0 40.717 18.229 40.717 40.717v407.168c0 22.488-18.229 40.717-40.717 40.717s-40.717-18.229-40.717-40.717V348.695c0-22.488 18.229-40.717 40.717-40.717z"/></svg>
              </button></div>`
            ).join("")}</div>`
        : '<div class="wp-blocked-sites-title"><span>已允许域名</span></div><div class="wp-blocked-empty">暂无已允许域名</div>';
      body.innerHTML = `
        <h4><button class="ghost wp-back" id="wp-settings-back" aria-label="返回">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>
        </button><span>设置</span></h4>
        ${inlineNoticeMarkup()}
        <div class="wp-settings-row">
          <span class="wp-settings-label">始终展示悬浮球</span>
          <label class="wp-toggle wp-toggle-compact wp-settings-control"><input type="checkbox" id="wp-show-ball" ${
            cfg.showFloatingBall ? "checked" : ""
          }><span class="wp-box"></span><span class="sr-only">始终展示悬浮球</span></label>
        </div>
        <div class="wp-field-hint wp-settings-hint">关闭后不会自动出现悬浮球，可在油猴菜单点击「开始一起看」手动打开。</div>
        <details class="wp-menu-help"${prevHelpOpen ? " open" : ""}>
          <summary>查看油猴菜单示意图</summary>
          <div class="wp-menu-diagram">
            <div class="browser">
              <div class="addressbar">
                <svg class="ab-lock" viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="#8a93a6" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>
                <span class="ab-url">www.bilibili.com</span>
                <span class="ab-exts"><span class="ab-tm"><svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><rect x="1" y="1" width="22" height="22" rx="6" fill="#222"/><circle cx="7.5" cy="17.2" r="5.2" fill="#fff"/><circle cx="16.5" cy="17.2" r="5.2" fill="#fff"/><circle cx="7.5" cy="17.2" r="3.3" fill="#222"/><circle cx="16.5" cy="17.2" r="3.3" fill="#222"/></svg></span></span>
              </div>
              <div class="menu">
                <div class="menu-head"><span class="menu-name">一起看 · 视频同步</span><span class="menu-switch"></span></div>
                <div class="menu-row on">
                  <svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 5.5v13l10-6.5z"/><path d="M19 6v12"/></svg>
                  <span>开始一起看</span>
                </div>
                <div class="menu-row">
                  <svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="8.5"/><path d="M6 6l12 12"/></svg>
                  <span>屏蔽当前域名</span>
                </div>
              </div>
            </div>
          </div>
        </details>
        <div class="wp-blocked-sites">
          ${allowedSitesMarkup}
        </div>
        <div class="wp-settings-row">
          <span class="wp-settings-label">展示模式</span>
          <span class="wp-settings-control wp-settings-select">
            <span class="wp-select">
              <button type="button" class="wp-select-trigger" aria-haspopup="listbox"
                      aria-expanded="false" aria-label="展示模式">
                <span class="wp-select-value">${MODE_NAMES[cfg.displayMode] || MODE_NAMES.quiet}</span><span class="wp-chev" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg></span>
              </button>
            </span>
          </span>
        </div>
        <div class="wp-settings-row"><span class="wp-settings-label">检查更新</span><span class="wp-settings-control"><button class="ghost" id="wp-check-update">检查</button></span></div>
        <div class="wp-settings-row"><span class="wp-settings-label">官网</span><span class="wp-settings-control"><button class="ghost" id="wp-open-site">打开</button></span></div>
        <div class="wp-settings-row"><span class="wp-settings-label">当前版本</span><span class="wp-settings-control wp-version">v${escapeHtml(
          versionChecker.current()
        )}</span></div>
        <div class="wp-settings-row">
          <span class="wp-settings-label">诊断日志<span class="wp-settings-sub">${
            diagCount ? `已记录 ${diagCount} 条` : "还没有记录"
          }</span></span>
          <span class="wp-settings-control wp-settings-actions">
            <button class="ghost" id="wp-export-diag" ${diagCount ? "" : "disabled"}>导出</button>
            <button class="ghost" id="wp-clear-diag" ${diagCount ? "" : "disabled"}>清空</button>
          </span>
        </div>
        <div class="wp-field-hint wp-settings-hint">出问题时把这份日志发给开发者，不用一直开着控制台。</div>
      `;
      const nextBlockedList = body.querySelector(".wp-blocked-list");
      if (nextBlockedList && prevBlockedScrollTop) {
        nextBlockedList.scrollTop = prevBlockedScrollTop;
      }
      body.querySelector("#wp-settings-back").addEventListener("click", closeSettings);
      body.querySelector("#wp-show-ball").addEventListener("change", (event) => {
        settings.update({ showFloatingBall: event.target.checked });
        if (!event.target.checked && !roomStore.inRoom()) close();
      });
      body.querySelectorAll(".wp-unblock-site").forEach((button) => {
        button.addEventListener("click", () => {
          siteMatch.unblock(button.dataset.host || "");
          render();
        });
      });
      const clearBlocked = body.querySelector("#wp-clear-blocked");
      if (clearBlocked) {
        clearBlocked.addEventListener("click", () => {
          allowedSites.forEach((host) => siteMatch.unblock(host));
          render();
        });
      }
      body.querySelector("#wp-open-site").addEventListener("click", () => handlers.openUpdate(SCRIPT_HOME_URL));
      body.querySelector("#wp-check-update").addEventListener("click", async (event) => {
        setBusy(event.currentTarget, "检查中…");
        const found = await handlers.checkUpdate(true);
        if (found) setUpdate(found);
        else setNotice("当前已是最新版本");
        if (body && body.contains(event.currentTarget)) {
          event.currentTarget.disabled = false;
          event.currentTarget.textContent = "检查";
        }
      });
      paintMode(cfg.displayMode);
      // The black box's two handles live here rather than in the userscript menu:
      // they are a support tool, not something a normal user should have to see.
      // "复制" is the one that matters — it lets somebody hand us a real trace days
      // after an intermittent bug, without having had devtools open at the time.
      // "导出" is the one that matters — it writes the whole trace to a text
      // file so somebody can hand us a real trace days after an intermittent
      // bug, without having had devtools open at the time. It deliberately
      // does not copy to the clipboard.
      const exportDiag = body.querySelector("#wp-export-diag");
      if (exportDiag) {
        exportDiag.addEventListener("click", () => {
          const count = diagLog.count();
          if (!count) {
            setNotice("还没有诊断日志");
            return;
          }
          const text = diagLog.text();
          const filename = diagnosticFileName();
          const result = downloadTextFile(text, filename);
          if (result.ok) {
            setNotice(`已导出 ${count} 条诊断日志：${filename}`);
            return;
          }
          diagnostic("诊断日志导出失败", { method: result.method, count });
          setNotice("诊断日志导出失败，请重试", false, "warn");
        });
      }
      const clearDiag = body.querySelector("#wp-clear-diag");
      if (clearDiag) {
        clearDiag.addEventListener("click", () => {
          // One confirmation, deliberately: this buffer is usually the only copy
          // of a trace that took days to catch, and the button sits one slip away
          // from 「复制」.
          let ok = true;
          try {
            ok = window.confirm(`确定清空这 ${diagLog.count()} 条诊断日志吗？清空后无法恢复。`);
          } catch {
            ok = true;
          }
          if (!ok) return;
          diagLog.clear();
          setNotice("诊断日志已清空");
        });
      }
      body.querySelector(".wp-select-trigger").addEventListener("click", (event) => {
        event.stopPropagation();
        toggleModeMenu();
      });
    }

    function render() {
      if (!body) return;
      if (settingsOpen) {
        renderSettings();
        lastPanelHtml = "";
        lastPanelRoomId = "";
      } else if (roomStore.inRoom()) {
        const room = roomStore.get();
        const roomState = handlers.getRoomState();
        // One snapshot for the ticker, taken here so buildRoomPanel stays pure.
        paintedState = roomState;
        paintedAt = Date.now();
        ensureClockTicker();
        const html = buildRoomPanel(roomState);
        const sameRoom = lastPanelRoomId === (room && room.roomId);
        // Compare BEFORE touching the DOM. Rebuilding the panel replaces the
        // element under the pointer, which clears :hover and re-runs the row's
        // fade-in — that is the once-per-poll flash seen while resting on a
        // 「移除」 button. Between two polls only the clock moves, and paintClocks()
        // already patches it in place, so the markup is byte-identical and there
        // is nothing to rebuild.
        if (sameRoom && lastPanelHtml && html === lastPanelHtml) {
          paintClocks();
          placeModeMenu();
          placeUpdate();
          return;
        }
        lastPanelHtml = html;
        lastPanelRoomId = room && room.roomId;
        // Writing innerHTML is what binds the events (see renderRoomPanel).
        renderRoomPanel(html, roomState);
      } else {
        renderIdle();
        lastPanelHtml = "";
        lastPanelRoomId = "";
      }
      // body was rebuilt — keep an open menu re-anchored to its new trigger.
      placeModeMenu();
      placeUpdate();
    }

    return {
      // Register handlers without rendering anything (page stays clean).
      mount(h) {
        handlers = h;
        // The sync engine owns the polling loop, while the panel owns the
        // navigation action. Wire the callback here so an automatic host-video
        // change reaches the same handler as the manual button.
        if (typeof h.jumpToHostVideo === "function") {
          syncEngine.onHostVideoChange = (state) => h.jumpToHostVideo(state);
        }
      },
      // Show the panel because the user is in a room (FAB visible, panel open).
      showForRoom() {
        ensureMounted();
        settingsOpen = false;
        setFabState("in-room");
        open();
      },
      showFloatingBall() {
        ensureMounted();
        settingsOpen = false;
        setFabVisible(true);
        setFabState(roomStore.inRoom() ? "in-room" : "idle");
        updatePill(handlers.getRoomState());
        renderUpdate();
      },
      showUpdateOnly() {
        ensureMounted();
        settingsOpen = false;
        setFabVisible(false);
        updatePill(null);
        renderUpdate();
      },
      // Open the create/join panel on demand (e.g. from the userscript menu).
      open,
      openSettings,
      closeSettings,
      close,
      render,
      unmount,
      setNotice,
      setClaimingHost(value) {
        claimingHost = Boolean(value);
        render();
      },
      setUpdate,
      hasUpdate: () => Boolean(updateInfo),
      setConnectionState,
      setFabState,
      onRoomUpdate(roomState) {
        if (!root) return; // nothing mounted -> nothing to update
        setConnectionState("online");
        setFabState(roomStore.inRoom() ? "in-room" : "idle");
        if (panel.classList.contains("open") && !settingsOpen) {
          // No hover juggling needed any more: render() compares the markup it
          // would produce against what is already on screen and leaves the DOM
          // alone when only the clock moved. Deferring the rebuild while the
          // pointer rested on a row was the old workaround, and its pointerout
          // fallback is what caused the once-per-poll flash this replaces.
          render();
        }
        updatePill(roomState);
        renderToast();
      }
    };
  })();

  function escapeHtml(s) {
    return String(s == null ? "" : s).replace(
      /[&<>"']/g,
      (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])
    );
  }

  // ===========================================================================
  // Wiring
  // ===========================================================================
  function noticeForError(kind) {
    switch (kind) {
      case "sync-unavailable":
        return "连不上同步服务（检查网络/代理）";
      case "host-offline":
        return "房主已离线";
      case "host-left":
        return "房主已离开";
      case "Room not found":
        return "房间不存在";
      case "Participant not found":
        return "参与者不存在";
      case "Recovery expired":
        return "上次房间已过期，请创建新房间";
      case "Invalid recovery token":
        return "上次房间凭证无效，请创建新房间";
      case "Participant token required":
        return "成员凭证无效，请重新加入房间";
      case "Host is still active":
        return "房主仍在线，暂时不能接管";
      case "Participant is still active":
        return "对方还在线，暂时不能移除";
      case "Cannot remove the host":
        return "不能移除房主";
      case "Invalid host token":
      case "Host token required":
        return "房主凭证无效";
      default:
        // Server errors arrive as English text or a bare "HTTP 500".
        if (typeof kind === "string" && /^HTTP \d+$/.test(kind)) {
          const status = Number(kind.slice(5));
          return status >= 500 ? `同步服务异常（${kind}）` : `请求被拒绝（${kind}）`;
        }
        return kind || "";
    }
  }

  // Re-entering a room this browser still holds a recovery token for: the server
  // keeps the original participant id, and re-inserts the row under that id when
  // it has been deleted (a 移除 by the host, an explicit leave). Shared by the
  // 「进入上次的房间」 button and by join() when the typed code is that same room —
  // going through joinRoom instead would mint a new id and leave the old row
  // behind as a second entry for one person.
  async function resumeIntoRoom(lastRoom) {
    try {
      if (!lastRoom || !lastRoom.roomId || !lastRoom.recoveryToken) throw new Error("Recovery expired");
      const res = await apiClient.resumeRoom(lastRoom.roomId, lastRoom.recoveryToken);
      roomStore.save({
        roomId: res.roomId,
        participantId: res.participantId,
        role: res.role,
        // Same rule as the report-path recovery: no credential came back, so
        // the one we were holding is not the room's any more. Keep `null` and
        // let the first poll claim a real one instead of writing with a token
        // the server has already stopped accepting.
        hostToken: res.hostToken || null,
        participantToken: res.participantToken,
        recoveryToken: res.recoveryToken || lastRoom.recoveryToken
      });
      syncEngine.activateOnLoad();
      panelUi.setNotice("");
      panelUi.showForRoom();
    } catch (err) {
      diagnostic("恢复房间失败", {
        roomId: lastRoom && lastRoom.roomId,
        message: err && err.message
      });
      if (err && (err.message === "Recovery expired" || err.message === "Invalid recovery token")) {
        roomStore.clearLast();
      }
      panelUi.setNotice(noticeForError(err.message), true, "error", true);
      panelUi.render();
    }
  }

  panelUi.mount({
    isVideoDetected: () => syncEngine.detectVideo(),
    getRoomState: () => syncEngine.getRoomState(),
    // Our own row is drawn from the live player rather than the server's copy.
    getLocalState: () => syncEngine.getLocalState(),
    isActive: () => syncEngine.isActive(),
    ownerLooksAbandoned: () => syncEngine.ownerLooksAbandoned(),
    ownerTabId: () => syncEngine.ownerTabId(),
    ownerIsThisTab: () => syncEngine.ownerIsThisTab(),
    getMismatchHost: () => syncEngine.getMismatchHost(),
    autoplayBlocked: () => syncEngine.autoplayBlocked(),
    manualRateProtectionLeftMs: () => syncEngine.manualRateProtectionLeftMs(),
    getSeekRequest: () => syncEngine.getSeekRequest(),
    getPendingHostResume: () => syncEngine.getPendingHostResume(),
    resolveHostResume: (accept) => syncEngine.resolveHostResume(accept),
    acceptSeekRequest: (id) => syncEngine.acceptSeekRequest(id),
    ignoreSeekRequest: (id) => syncEngine.ignoreSeekRequest(id),
    getWaitingFor: () => syncEngine.getWaitingFor(),
    skipWait: () => syncEngine.skipWait(),
    retrySync: () => syncEngine.fetchNow(),
    openUpdate(url) {
      if (!url) return;
      window.open(url, "_blank", "noopener");
    },
    checkUpdate: (force) => versionChecker.check(Boolean(force)),
    async activate() {
      const activated = await syncEngine.activate();
      if (!activated) {
        panelUi.setNotice("当前标签页是重复打开的页面，请使用原同步标签页", false, "warn", true);
        panelUi.render();
        return;
      }
      panelUi.setNotice("已在当前标签同步");
      panelUi.render();
      panelUi.setFabState("in-room");
    },
    jumpToHostVideo(targetState = null) {
      const host = targetState || syncEngine.getMismatchHost();
      if (!host || !host.url) return;
      const mode = targetState ? "auto" : "manual";
      const room = roomStore.get();
      const videoKey = host.videoKey || (host.state && host.state.videoKey) || "";
      diagnostic("导航请求", {
        mode,
        url: host.url,
        videoKey,
        currentUrl: location.href,
        roomId: room && room.roomId,
        // Which tab asked. Two lines with the same tab but different instances are
        // the fingerprint of a duplicated tab, which is one of the two ways this
        // could ever produce a second window.
        tabId: syncOwner.tabId,
        instanceId: syncOwner.instanceId,
        visibility: (() => { try { return document.visibilityState; } catch { return "?"; } })(),
        copies: (() => { try { return document.querySelectorAll("#wp-root").length; } catch { return -1; } })(),
        stack: (() => { try { return String(new Error().stack || "").split("\n").slice(1, 6).join(" | "); } catch { return ""; } })()
      });
      if (targetState) {
        // One jump at a time, across every tab and origin. Without this each member
        // tab decides independently and navigates, which is what "跳了，而且后台那个
        // 也跳了" looks like from the user's side.
        const claim = navigationClaim.claim({ roomId: room && room.roomId, url: host.url, videoKey });
        if (!claim.ok) {
          diagnostic("放弃自动跳转：另一个标签页已在跳转", {
            reason: claim.reason,
            claimedBy: claim.by,
            url: host.url,
            videoKey
          });
          // The other tab is already moving the room. Staying put leaves this tab
          // showing 「你和大家不在同一个视频」 with its button, which is recoverable;
          // a second navigation is not.
          return;
        }
      }
      try { siteMatch.block(new URL(host.url).hostname); } catch { /* malformed remote URL is handled below */ }
      // The target page can only take over if the script runs there, so match its
      // domain for the user — they just asked to move the room to it.
      // Pause the current (unrelated) video, hand the job to the tab we are about
      // to open (it is the tab the user meant, so it takes over on load), then
      // open the shared video. This is the one automatic hand-off in the whole
      // design, and it is one-shot: a plain new tab never matches it.
      syncEngine.pauseLocal();
      syncEngine.releaseForHandoff(host.url);
      if (targetState) {
        const navigation = { roomId: room && room.roomId, videoKey, url: host.url, at: Date.now() };
        try {
          const previous = JSON.parse(sessionStorage.getItem(CONFIG.autoNavigationKey) || "null");
          if (
            previous &&
            previous.roomId === navigation.roomId &&
            previous.videoKey === navigation.videoKey &&
            previous.url === navigation.url &&
            Date.now() - (Number(previous.at) || 0) < 30000
          ) {
            diagnostic("忽略重复的自动导航请求", navigation);
            return;
          }
          sessionStorage.setItem(CONFIG.autoNavigationKey, JSON.stringify(navigation));
        } catch {
          /* Navigation still proceeds when sessionStorage is unavailable. */
        }
        panelUi.setNotice("房主已切换视频，正在打开新视频");
        try {
          sessionStorage.setItem(CONFIG.handoffSessionKey, JSON.stringify({
            roomId: room && room.roomId,
            url: host.url,
            at: Date.now()
          }));
        } catch {
          /* GM handoff remains the primary path when sessionStorage is unavailable. */
        }
        diagnostic("导航出发", { via: "location.assign", url: host.url });
        window.location.assign(host.url);
      } else {
        // A manual jump opens a new tab. The original tab remains passive and
        // keeps the “当前标签页未在同步” action available.
        // A manual click is the user's explicit intent, so it is never blocked —
        // but a collision is worth recording, because it is the fingerprint of a
        // click nobody meant to make (a stray Enter/Space on a focused button, a
        // mis-tap right where the collapsed panel used to be).
        const conflict = navigationClaim.claim({ roomId: room && room.roomId, url: host.url, videoKey });
        if (!conflict.ok) {
          diagnostic("手动跳转与另一个标签页的自动跳转重叠", {
            reason: conflict.reason,
            claimedBy: conflict.by,
            url: host.url
          });
        }
        const opened = window.open(host.url, "_blank", "noopener");
        diagnostic("导航出发", { via: "window.open", opened: Boolean(opened), url: host.url });
      }
    },
    // Each step of the flow logs, so a "click did nothing" report can be pinned
    // down: no log at all = the click never reached the button (something is
    // lying on top of the panel); a log that stops halfway = the culprit is the
    // step after it.
    async create() {
      try {
        console.info("[一起看] 创建房间：1/4 开始");
        const name = settings.get().displayName.trim();
        if (!name) throw new Error("displayName is required");
        const res = await apiClient.createRoom(name);
        console.info("[一起看] 创建房间：2/4 服务端已返回", res);
        roomStore.save({
          roomId: res.roomId,
          participantId: res.participantId,
          role: "host",
          hostToken: res.hostToken,
          participantToken: res.participantToken,
          recoveryToken: res.recoveryToken
        });
        registerMenuCommands();
        console.info("[一起看] 创建房间：3/4 已保存房间", roomStore.get());
        // Creating a room *is* an explicit "I want to sync here" — the host is the
        // timeline. Joining is not: see join() below.
        await syncEngine.activate();
        panelUi.setNotice("");
        panelUi.showForRoom();
        console.info("[一起看] 创建房间：4/4 完成，房间码", res.roomId);
      } catch (err) {
        console.error("[一起看] 创建房间失败:", err);
        // `persist` so the message stays in the panel until the next attempt:
        // a failure the user must act on cannot quietly disappear after four
        // seconds while they look for the button again. `force` clears the
        // "already shown" marker, otherwise the identical text would be treated
        // as a repeat and swallowed.
        panelUi.setNotice(noticeForError(err.message), true, "error", true);
        // Put the button back (it still says 创建中…).
        panelUi.render();
      }
    },
    async join(code) {
      try {
        console.info("[一起看] 加入房间：1/4 开始，房间码", code);
        const name = settings.get().displayName.trim();
        if (!name) throw new Error("displayName is required");
        // Typing the code of the room we already have a recovery token for is the
        // same intent as pressing 「进入上次的房间」 — and joining would mint a NEW
        // participant id, leaving the old row behind as a second entry for one
        // person. Recover the identity instead; `resumeRoom` re-inserts the row
        // under its original id when it has been deleted.
        const last = roomStore.last();
        if (last && last.roomId === code && last.recoveryToken) {
          console.info("[一起看] 加入房间：这间房我上次来过，改用恢复身份", code);
          await resumeIntoRoom(last);
          return;
        }
        const res = await apiClient.joinRoom(code, name);
        console.info("[一起看] 加入房间：2/4 服务端已返回", res);
        roomStore.save({
          roomId: res.roomId,
          participantId: res.participantId,
          role: "participant",
          participantToken: res.participantToken,
          recoveryToken: res.recoveryToken
        });
        registerMenuCommands();
        console.info("[一起看] 加入房间：3/4 已保存房间", roomStore.get());
        // Joining does *not* start syncing: the member first has to be on the right
        // video anyway. The panel shows the room plus a 「同步当前视频」 button, and
        // pressing 「跳转到一起看的视频」 hands the job to the tab that opens the
        // shared video — that is the tab the user means.
        syncEngine.activateOnLoad();
        panelUi.setNotice("");
        panelUi.showForRoom();
        console.info("[一起看] 加入房间：4/4 完成（等待选择同步标签）");
      } catch (err) {
        console.error("[一起看] 加入房间失败:", err);
        panelUi.setNotice(noticeForError(err.message), true, "error", true);
        panelUi.render();
      }
    },
    async resume(lastRoom) {
      await resumeIntoRoom(lastRoom);
    },
    leave() {
      const room = roomStore.get();
      if (room) roomStore.announceLeave(room.roomId, room.participantId);
      // Best effort, fire-and-forget: the server removes our row so that coming back
      // later does not leave an "offline ghost" of ourselves next to the new one.
      // Leaving must never depend on the network succeeding.
      if (room) apiClient.leaveRoom(room.roomId, room.participantId, room.hostToken, room.participantToken).catch(() => {});
      // Also releases the cross-tab lock, so another tab can take over cleanly.
      syncEngine.leaveRoom();
      roomStore.clear();
      registerMenuCommands();
      // Forcing sync is a decision about *this* room's videos, so it does not
      // follow you into the next one.
      settings.update({ forceSync: false });
      // Keep the entry point visible when the user has enabled the persistent
      // floating ball. The previous branch only kept it for update notices, so
      // leaving a room unexpectedly removed the ball even though the setting was
      // still on.
      if (settings.get().showFloatingBall) {
        panelUi.showFloatingBall();
        // showFloatingBall keeps the FAB visible but intentionally does not
        // rebuild an already open panel. After leaving, rebuild it now so the
        // stale room view cannot remain on screen until the next interaction.
        panelUi.render();
      }
      else if (panelUi.hasUpdate()) panelUi.showUpdateOnly();
      else panelUi.unmount();
    },
    jumpToHost() {
      syncEngine.jumpToHost();
      panelUi.setNotice("已同步房主进度");
    },
    async transferHost(targetParticipantId) {
      const room = roomStore.get();
      if (!room || room.role !== "host") return;
      if (!window.confirm("确定把房主转让给这位成员吗？")) return;
      try {
        diagnostic("开始转让房主", { roomId: room.roomId, targetParticipantId });
        await apiClient.transferHost(room.roomId, room.hostToken, targetParticipantId);
        // The former host remains a member and should keep this tab as the
        // selected playback tab. The new host still owns authority; this tab
        // follows that host through the normal member path.
        roomStore.save({ ...room, role: "participant", hostToken: null });
        diagnostic("房主转让完成，当前标签切换为成员", { roomId: room.roomId });
        await syncEngine.activate();
        await syncEngine.fetchNow();
        panelUi.render();
      } catch (err) {
        panelUi.setNotice(noticeForError(err.message), false, "error", true);
        panelUi.render();
      }
    },
    async removeParticipant(targetParticipantId, targetName) {
      const room = roomStore.get();
      if (!room || room.role !== "host") return;
      if (!targetParticipantId) return;
      const label = targetName ? `「${targetName}」` : "这条记录";
      if (!window.confirm(`确定移除 ${label} 吗？\n\n只清除这条已经离开的记录，对方如果还在，可以重新加入。`)) return;
      try {
        await apiClient.removeParticipant(room.roomId, targetParticipantId, room.hostToken);
        await syncEngine.fetchNow();
        panelUi.render();
      } catch (err) {
        panelUi.setNotice(noticeForError(err.message), false, "error", true);
        panelUi.render();
      }
    },
    async claimHost() {
      const room = roomStore.get();
      if (!room) return;
      if (!room.participantToken) {
        diagnostic("成为房主失败：当前成员凭证缺失", { roomId: room.roomId, participantId: room.participantId });
        panelUi.setNotice("当前成员凭证已失效，请重新进入房间", false, "error", true);
        return;
      }
      diagnostic("开始成为房主", { roomId: room.roomId, participantId: room.participantId });
      panelUi.setClaimingHost(true);
      try {
        const res = await apiClient.claimHost(room.roomId, room.participantId, room.participantToken);
        roomStore.save({ ...room, role: "host", hostToken: res.hostToken });
        await syncEngine.activate();
        diagnostic("成为房主成功", { roomId: room.roomId, participantId: room.participantId });
        panelUi.render();
      } catch (err) {
        diagnostic("成为房主失败", {
          roomId: room.roomId,
          participantId: room.participantId,
          message: err && err.message,
          status: err && err.status
        });
        panelUi.setNotice(noticeForError(err.message), false, "error", true);
        panelUi.render();
      } finally {
        panelUi.setClaimingHost(false);
      }
    }
  });

  syncEngine.onUpdate = (roomState) => panelUi.onRoomUpdate(roomState);
  roomStore.onLeave((event) => {
    const room = roomStore.get();
    if (!room || !event || room.roomId !== event.roomId || room.participantId !== event.participantId) return;
    diagnostic("其他标签页已离开房间，本标签页同步退出", {
      roomId: event.roomId,
      participantId: event.participantId
    });
    syncEngine.leaveRoom();
    roomStore.clear();
    settings.update({ forceSync: false });
    registerMenuCommands();
    if (settings.get().showFloatingBall) {
      panelUi.showFloatingBall();
      panelUi.render();
    } else if (panelUi.hasUpdate()) {
      panelUi.showUpdateOnly();
    } else {
      panelUi.unmount();
    }
  });
  syncEngine.onError = (kind) => {
    panelUi.setNotice(noticeForError(kind), false, "error");
    if (kind === "sync-unavailable") {
      panelUi.setFabState("error");
      panelUi.setConnectionState("offline");
    }
  };
  syncEngine.onMismatch = () => {
    // The panel's own bar already carries this message *and* the button, so it is
    // not repeated anywhere else; every message is a bubble now.
    panelUi.render();
  };
  syncEngine.onNotice = (text, tone) => panelUi.setNotice(text, false, tone, true);
  syncEngine.onSeekRequest = (req) => {
    if (req.accepted) {
      panelUi.setNotice(req.auto ? `已自动跟随「${req.fromName}」的进度` : `已跟随「${req.fromName}」的进度`);
      panelUi.render();
      return;
    }
    if (req.ignored) {
      panelUi.setNotice(`已忽略「${req.fromName}」的跳转请求`);
      panelUi.render();
      return;
    }
    // A fresh request: the bubble carries the buttons, so the panel does not
    // need to jump open. It re-renders in case it happens to be open already.
    panelUi.render();
  };

  // The script may run on any non-blocked page, but it only mounts UI or starts
  // network work after finding a video or receiving an explicit menu action.
  let started = false;
  let featureActive = false;
  let videoProbeTimer = null;

  function activateFeature(force, automatic) {
    if (featureActive) return true;
    const room = roomStore.get();
    const hasVideo = syncEngine.detectVideo();
    if (!room && !force && (!settings.get().showFloatingBall || !hasVideo)) return false;
    featureActive = true;
    if (automatic && hasVideo) siteMatch.block(siteMatch.currentHost());
    try {
      const version =
        (typeof GM_info !== "undefined" && GM_info.script && GM_info.script.version) || "dev";
      console.info(`[一起看] v${version} 后端 ${workerBaseUrl()}，正在测速选择请求通道…`);
    } catch {
      /* ignore */
    }
    apiClient.warmup();
    versionChecker.check(false).then((update) => {
      if (update) panelUi.setUpdate(update);
    });
    if (room) {
      panelUi.showForRoom();
      syncEngine.activateOnLoad();
    } else {
      panelUi.showFloatingBall();
      if (automatic && !settings.get().floatingHintShown) {
        settings.update({ floatingHintShown: true });
        panelUi.setNotice("可在设置中关闭悬浮球~");
      }
    }
    return true;
  }

  function watchForVideo() {
    if (videoProbeTimer || !settings.get().showFloatingBall || siteMatch.isBlocked()) return;
    let attempts = 0;
    videoProbeTimer = setInterval(() => {
      if (activateFeature(false, true) || ++attempts >= 30) {
        clearInterval(videoProbeTimer);
        videoProbeTimer = null;
      }
    }, 1000);
  }

  function startMatchedSite(options = {}) {
    if (started) {
      if (options.manual) {
        activateFeature(true, false);
        panelUi.open();
      }
      return;
    }
    started = true;
    if (options.manual) activateFeature(true, false);
    else if (!activateFeature(false, true)) watchForVideo();
  }

  function notifyAndOpen(text) {
    panelUi.open();
    panelUi.setNotice(text);
  }

  function registerMenuCommands() {
    if (typeof GM_registerMenuCommand !== "function") return;
    if (registerMenuCommands.ids && typeof GM_unregisterMenuCommand === "function") {
      registerMenuCommands.ids.forEach((id) => { try { GM_unregisterMenuCommand(id); } catch {} });
    }
    registerMenuCommands.ids = [];
    const host = siteMatch.currentHost();
    registerMenuCommands.ids.push(GM_registerMenuCommand(roomStore.inRoom() ? "继续一起看" : "开始一起看", () => {
      siteMatch.block(host);
      startMatchedSite({ manual: true });
      panelUi.open();
    }));
    registerMenuCommands.ids.push(GM_registerMenuCommand("屏蔽当前域名", () => {
      const removed = siteMatch.unblock(host);
      if (removed) {
        panelUi.open();
        panelUi.setNotice(`已移除 ${host}，以后不会自动显示悬浮球`);
      } else notifyAndOpen(`${host} 尚未加入允许列表`);
    }));
    // The diagnostic log is deliberately not a menu item: it is a support tool,
    // and a menu entry makes every user notice a feature they will never use.
    // Both handles live at the bottom of the settings page instead.
  }

  registerMenuCommands();
  if (!siteMatch.isBlocked()) startMatchedSite();
})();
