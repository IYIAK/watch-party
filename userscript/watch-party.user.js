// ==UserScript==
// @name         一起看 · 视频同步
// @namespace    https://github.com/IYIAK/watch-party
// @version      1.0.7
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

  // ---------------------------------------------------------------------------
  // Config (tunable constants near the top, per design)
  // ---------------------------------------------------------------------------
  const CONFIG = {
    // Two URLs so a local Worker can be used during development.
    // `site/build.mjs` substitutes the published copy with the real host, so the
    // repository itself never carries anyone's deployment address.
    workerUrlLocal: "http://127.0.0.1:8787",
    workerUrlRemote: "https://your-worker.example.workers.dev",
    useLocalWorker: false,

    reportIntervalMs: 5000,
    // Alone in the room there is nobody to keep in sync, so the heartbeat drops
    // to this. Someone joining forces an immediate report (see fetchNow), so the
    // slow beat costs nothing in freshness.
    reportIntervalSoloMs: 30000,
    // Polling is adaptive: only a follower that can actually be pulled
    // somewhere polls fast, everyone else stays cheap (see nextFetchDelayMs).
    fetchIntervalIdleMs: 5000, // nothing to follow (or not following)
    fetchIntervalActiveMs: 1500, // following a host: notice play/pause quickly
    fetchIntervalSoloMs: 10000, // alone in the room, nothing can change
    driftThresholdSec: 2,
    resumeAlignSec: 1,
    reportAgeMaxSec: 20, // cap on extrapolation, guards against bad timestamps
    manualSeekProtectionMs: 10000, // a member's own drag is not overridden for this long
    manualSeekGraceMs: 600, // a seeked event this soon after ours is ours, not the user's
    seekRequestTtlMs: 20000, // how long a "please jump us here" request stays meaningful
    seekRequestMatchSec: 1, // the host counts as "accepted" when this close to the request
    seekRequestMinDriftSec: 5, // smaller drags are not worth the host's attention
    stallMs: 2500, // not paused, but the position has not moved for this long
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
    handoffTtlMs: 60000,
    mismatchSteadyPolls: 2, // polls that must agree before the mismatch UI changes
    toastMs: 5000, // how long a bubble stays before it hides itself
    hostJumpFreshMs: 8000, // a "the host jumped" notice older than this is ignored
    hostOfflineMs: 20000,
    participantStaleMs: 60000,
    panelAutoCollapseMs: 10000,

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
    return { get, set, del };
  })();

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

  // Age of a participant's report, measured on server timestamps only — both
  // `serverTime` and `updatedAt` come from the Worker, so a client clock that
  // is minutes off can never leak in. Anything unparseable (or an older Worker
  // without `serverTime`) falls back to 0, i.e. "fresh", which is also the safe
  // direction: it disables extrapolation instead of producing a wild guess.
  function reportAgeSec(roomState, participant, maxSec) {
    const serverNow = Date.parse((roomState && roomState.serverTime) || "");
    const sampledAt = Date.parse((participant && participant.state && participant.state.sampledAt) || "");
    const reportedAt = Number.isFinite(sampledAt)
      ? sampledAt
      : Date.parse((participant && participant.updatedAt) || "");
    if (!Number.isFinite(serverNow) || !Number.isFinite(reportedAt)) return 0;
    const age = (serverNow - reportedAt) / 1000;
    return age > 0 ? Math.min(age, maxSec) : 0;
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
    let state = storage.get(CONFIG.storageKey, null); // includes participantToken/recoveryToken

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
      last: () => storage.get(lastKey, null),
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

    function gmRequest(url, init) {
      return new Promise((resolve, reject) => {
        GM_xmlhttpRequest({
          method: init.method,
          url,
          headers: init.headers,
          data: init.body,
          timeout: CONFIG.requestTimeoutMs,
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

    async function fetchRequest(url, init) {
      const controller = typeof AbortController === "function" ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), CONFIG.requestTimeoutMs) : null;
      try {
        const raw = await fetch(url, controller ? { ...init, signal: controller.signal } : init);
        return { ok: raw.ok, status: raw.status, text: await raw.text() };
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    async function request(method, path, body, opts) {
      const silent = Boolean(opts && opts.silent);
      const started = Date.now();
      const url = workerBaseUrl() + path;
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
      await transportReady(CONFIG.transportWaitMs);
      // Try the chosen transport first, then the other one. Between them one
      // works on essentially any site: `fetch` rides the page's own (fast, warm)
      // connection pool but is governed by the site's `connect-src` CSP, while
      // the manager's stack ignores CSP but can sit for a minute on a dead
      // address. A transport has to fail twice in a row before the preference
      // moves, so one transient hiccup does not give up the fast path.
      const gmAvailable = typeof GM_xmlhttpRequest === "function";
      const gmFirst = transport === "gm";
      const order = gmFirst || !gmAvailable ? ["gm", "fetch"] : ["fetch", "gm"];
      let res = null;
      let used = transport;
      let lastFail = null;
      for (const t of order) {
        if (t === "gm" && !gmAvailable) continue;
        const t0 = Date.now();
        try {
          if (t === "gm") {
            res = await gmRequest(url, init);
          } else {
            res = await fetchRequest(url, init);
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
      const elapsed = Date.now() - started;
      if (elapsed > 1500) {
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
      reportState: (roomId, payload) =>
        request("POST", `/rooms/${encodeURIComponent(roomId)}/state`, payload),
      fetchState: (roomId) => request("GET", `/rooms/${encodeURIComponent(roomId)}/state`),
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
        return x.origin === y.origin && x.pathname === y.pathname;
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
    const channel = typeof BroadcastChannel === "function" ? new BroadcastChannel(CHANNEL) : null;
    let settled = false; // done asking, so it is safe to answer other tabs
    let leaving = false; // unloading: must not answer, or our own reload looks like a copy
    let onDuplicate = null;

    if (channel) {
      try {
        channel.addEventListener("message", (ev) => {
          const msg = ev.data;
          if (!msg || msg.tabId !== tabId) return;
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
      isOwner,
      ownerOf,
      current: read,
      ownerEpoch(roomId) {
        const rec = read();
        return rec && rec.roomId === roomId && Number.isFinite(Number(rec.epoch)) ? Number(rec.epoch) : 0;
      },
      // See confirmTabIdentity: a duplicated tab has to notice it is a copy before
      // it may inherit anything.
      confirmTabIdentity,
      // Explicit takeover: from now on this tab reports, and every other tab
      // (any origin) sees it and stands down.
      claim(roomId) {
        write({ roomId, ownerTabId: tabId, ownerInstanceId: instanceId, epoch: newEpoch(), at: Date.now() });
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
        if (!samePage(rec.url, url)) return false;
        storage.del(CONFIG.handoffKey);
        return true;
      },
      // Another tab changed the record (any origin, when the manager provides the
      // shared storage channel). Deliberately *not* filtered on the `remote` flag:
      // that flag is a manager implementation detail, and dropping the event when a
      // manager reports remote=false for a cross-origin write silently breaks the
      // stand-down (two tabs then keep syncing). Our own write can arrive here too;
      // the handler re-reads the record, so it is a no-op.
      onChange(fn) {
        onChanged = fn;
        if (typeof GM_addValueChangeListener === "function") {
          try {
            GM_addValueChangeListener(KEY, (_name, _old, value, remote) => {
              if (!value) return;
              onChanged({ via: "gm", remote: Boolean(remote) });
            });
          } catch {
            /* ignore */
          }
        }
        // Fallback for managers without the shared storage channel: same-origin
        // tabs still coordinate, cross-origin ones do not (which is why the GM
        // path is preferred).
        window.addEventListener("storage", (ev) => {
          if (ev.key === KEY) onChanged({ via: "storage" });
        });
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

  // ===========================================================================
  // Module: videoAdapters
  // Each adapter exposes: detect, getState, seek, play, pause, onChange, name.
  // ===========================================================================
  const videoAdapters = (() => {
    const CHANGE_EVENTS = ["play", "pause", "seeked", "loadedmetadata", "emptied"];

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
        if (!el) return;
        for (const type of CHANGE_EVENTS) {
          // The event type lets listeners tell "the user dragged the bar" from
          // "playback started".
          const fn = (ev) => changeCb && changeCb(ev && ev.type);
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
        }
        lastTime = el.currentTime;
      }
      function isBuffering() {
        if (!el || el.paused) return false;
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
          if (el) {
            const p = el.play();
            if (p && typeof p.catch === "function") p.catch(() => {});
          }
        },
        pause() {
          if (el) el.pause();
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
      function broadcast(cmd, time) {
        for (const frame of document.querySelectorAll("iframe")) {
          try {
            frame.contentWindow &&
              frame.contentWindow.postMessage({ __wp: FRAME_MSG, dir: "down", cmd, time }, "*");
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
    let reportTimer = null;
    let fetchTimer = null; // setTimeout handle: polling re-schedules itself each round
    let stallTimer = null;
    // Passive tab: polls for the panel but never reports (see startPassivePoll).
    let passiveTimer = null;
    let running = false;
    let lastManualSeekAt = 0;
    let lastProgrammaticSeekAt = 0;
    let lastRoomState = null;
    let lastReportSig = "";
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
    let pausedForWait = false;
    let skipWaitActive = false;
    let lastBuffering = false;
    let fetchSeq = 0; // guards against a slow earlier fetch overwriting a newer one
    let lastParticipantCount = 0; // used to notice someone joining (see fetchNow)
    let pendingJumpId = ""; // host: "I moved the timeline", announced once
    let lastHostJumpId = ""; // member: the last host jump we told the user about
    let onUpdate = () => {};
    let onError = () => {};
    let onMismatch = () => {};
    let onHostVideoChange = () => {};
    let onSeekRequest = () => {};
    let onNotice = () => {};
    let visibilityHandler = null;

    function localState() {
      adapter.detect();
      const state = adapter.getState();
      if (state) state.videoKey = videoIdentity.computeVideoKey(location.href, state);
      return state;
    }

    function watchManualSeeks() {
      adapter.onChange((type) => {
        // A "seeked" event we did not start is the user dragging the timeline.
        if (type === "seeked" && Date.now() - lastProgrammaticSeekAt > CONFIG.manualSeekGraceMs) {
          markManualSeek();
          const room = roomStore.get();
          if (room && room.role === "host") {
            // The host is the timeline: their drag is the new truth, so just
            // announce it (and let the co-op field below tell the members).
            pendingJumpId = newRequestId();
            onNotice("已更新进度，成员将会同步", "info");
          } else {
            requestHostSeek();
          }
        }
        reportNow().catch(() => {});
      });
    }

    // Every seek we issue ourselves goes through here, so that a later "seeked"
    // event can be attributed to us instead of to the user.
    function seekTo(time) {
      if (!Number.isFinite(time)) return;
      lastProgrammaticSeekAt = Date.now();
      adapter.seek(time);
    }

    function markManualSeek() {
      lastManualSeekAt = Date.now();
    }

    function inSeekProtection() {
      return Date.now() - lastManualSeekAt < CONFIG.manualSeekProtectionMs;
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
          CONFIG.reportAgeMaxSec,
          reportAgeSec(lastRoomState, host, CONFIG.reportAgeMaxSec) + responseTransitSec(lastRoomState)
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
      const state = localState();
      if (!state) return;
      const sampledAt = apiClient.serverTimestamp();
      if (sampledAt) state.sampledAt = sampledAt;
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
      const payload = { participantId: room.participantId, state };
      if (room.role === "host" && room.hostToken) payload.hostToken = room.hostToken;
      if (room.role !== "host" && room.participantToken) payload.participantToken = room.participantToken;
      lastReportSig = JSON.stringify(state);
      reportInFlight = true;
      try {
        await apiClient.reportState(room.roomId, payload);
        if (state.hostJump) pendingJumpId = "";
      } catch (err) {
        onError(err.message === "sync-unavailable" ? "sync-unavailable" : err.message);
      } finally {
        reportInFlight = false;
        if (reportDirty) {
          reportDirty = false;
          reportNow().catch(() => {});
        }
      }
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
      if (reportAgeSec(roomState, host, CONFIG.reportAgeMaxSec) * 1000 > CONFIG.hostJumpFreshMs) return;
      lastHostJumpId = jump.id;
      onNotice("房主调整了进度", "info");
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
      fetchNow().catch(() => {});
      passiveTimer = setInterval(() => {
        if (running) return; // this tab took over in the meantime
        fetchNow().catch(() => {});
      }, CONFIG.fetchIntervalIdleMs);
    }

    function stopPassivePoll() {
      if (passiveTimer) clearInterval(passiveTimer);
      passiveTimer = null;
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
        const data = await apiClient.fetchState(room.roomId);
        // A slow earlier response must not overwrite a newer one: several callers
        // (the poll loop, visibilitychange, the standby watchdog) can overlap.
        const current = roomStore.get();
        if (
          seq !== fetchSeq ||
          !current ||
          current.roomId !== request.roomId ||
          current.participantId !== request.participantId
        ) return;
        // `serverTime` is captured when the Worker builds the response. Half the
        // measured round trip estimates the time spent between that moment and
        // this browser receiving it, which matters when the API is slow.
        const receivedAt = Date.now();
        data.__clientRttMs = Math.max(0, receivedAt - startedAt);
        apiClient.noteServerTime(data.serverTime, startedAt, receivedAt);
        const self = (data.participants || []).find((p) => p.participantId === request.participantId);
        if (self && self.role !== room.role) {
          // A transfer changes the role on the server before this poll arrives.
          // Stop the old host immediately; otherwise its next report keeps using
          // the old host credential and produces a repeated “host token invalid”.
          if (self.role === "participant" && room.role === "host") {
            deactivate();
            startPassivePoll();
          }
          roomStore.save({ ...room, role: self.role, ...(self.role === "participant" ? { hostToken: null } : {}) });
        }
        const currentRoom = roomStore.get();
        if (self && self.role === "host" && currentRoom && (!currentRoom.hostToken || currentRoom.role !== "host") && currentRoom.participantToken) {
          try {
            const claimed = await apiClient.claimHost(currentRoom.roomId, currentRoom.participantId, currentRoom.participantToken);
            roomStore.save({ ...currentRoom, role: "host", hostToken: claimed.hostToken });
          } catch {
            // The server may still be processing a transfer; the next poll retries.
          }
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
        lastParticipantCount = count;
        // Waiting on a stall is everyone's business (the host included);
        // following the host is only what members do.
        applyRoomWait(data);
        applyFollow(data);
        handleSeekRequests(data);
        noticeHostJump(data);
        onUpdate(data);
      } catch (err) {
        onError(err.message === "sync-unavailable" ? "sync-unavailable" : err.message);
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
      return t + age;
    }

    // Does the local player have to move? A manual seek is never overridden and
    // drift inside the tolerance is left alone.
    function needsAlign(target, localTime, toleranceSec, protectedSeek) {
      if (protectedSeek) return false;
      if (!Number.isFinite(target) || !Number.isFinite(localTime)) return false;
      return Math.abs(target - localTime) > toleranceSec;
    }

    // How soon the next poll should happen. Everyone in a room with somebody
    // else polls fast: a member has to follow the host, and the host has to
    // notice a stalled member (or a jump request) quickly.
    function nextFetchDelayMs(ctx) {
      if (!ctx.inRoom) return CONFIG.fetchIntervalIdleMs;
      if (ctx.solo) return CONFIG.fetchIntervalSoloMs;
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
      if (!room || room.role === "host") return; // host never follows itself
      const cfg = settings.get();
      const host = hostEntry(roomState);
      if (!host || !host.state || typeof host.state.currentTime !== "number") return;

      const ageSec = Math.min(
        CONFIG.reportAgeMaxSec,
        reportAgeSec(roomState, host, CONFIG.reportAgeMaxSec) + responseTransitSec(roomState)
      );
      // The server clock is authoritative when available; the local-clock
      // comparison stays only as a fallback for an older Worker.
      const hostFresh = roomState.serverTime
        ? ageSec * 1000 < CONFIG.hostOfflineMs
        : Date.now() - new Date(host.updatedAt).getTime() < CONFIG.hostOfflineMs;
      if (!hostFresh) {
        onError("host-offline");
        return;
      }

      const local = localState();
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
      if (!ownsSync(room)) return;
      // A different video normally means "do not follow at all" — unless the
      // member pressed 强制同步, i.e. declared that the two pages are the same
      // video and the timeline should be followed anyway.
      if (!sameVideo && !settings.get().forceSync) return;

      // Where the host is *now*, not where they were when they last reported.
      // Comparing against the stale position is what used to hide a permanent
      // few-second offset: a follower that started late looked perfectly in
      // sync, so the drift check never fired.
      const target = hostPositionAt(host.state, ageSec);
      if (target === null) return;

      // The host accepted our own request: stop protecting the drag right away
      // instead of waiting out the whole window.
      if (pendingRequest && Math.abs(target - pendingRequest.time) <= CONFIG.seekRequestMatchSec) {
        pendingRequest = null;
        lastManualSeekAt = 0;
      }
      const protectedSeek = inSeekProtection();

      // Follow play/pause — but never resume playback while the room is waiting
      // on somebody else's stall.
      if (!waitingFor && cfg.followPlayPause && typeof host.state.paused === "boolean") {
        if (host.state.paused) {
          if (!local.paused) {
            adapter.pause();
            // Align to where the host stopped, otherwise the seconds spent
            // waiting for this poll stay in the offset forever.
            if (needsAlign(target, local.currentTime, CONFIG.resumeAlignSec, protectedSeek)) {
              seekTo(target);
            }
          }
        } else if (local.paused) {
          // Align *before* resuming, for the same reason.
          if (needsAlign(target, local.currentTime, CONFIG.resumeAlignSec, protectedSeek)) {
            seekTo(target);
          }
          adapter.play();
        }
      }

      // Follow progress with drift threshold + manual-seek protection.
      if (cfg.autoFollowProgress && needsAlign(target, local.currentTime, CONFIG.driftThresholdSec, protectedSeek)) {
        seekTo(target);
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
      lastHostVideoSig = sig;
      // The first room response establishes the baseline. After that, use the
      // same video comparison as the mismatch panel. This keeps the automatic
      // action and the visible warning from disagreeing when a player changes
      // URL or identity between two polls.
      if (!hadRoomState || !cfg.autoOpenHostVideo) return false;
      const local = localState();
      if (local && videoIdentity.isSameVideo(local, host.state)) return false;
      if (!changed || lastAutoOpenedHostSig === sig) return false;
      lastAutoOpenedHostSig = sig;
      onHostVideoChange(host.state);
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
        if (reportAgeSec(roomState, p, freshSec) >= freshSec) continue;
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
        if (reportAgeSec(roomState, p, CONFIG.seekRequestTtlMs / 1000) * 1000 >= CONFIG.seekRequestTtlMs) continue;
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
      return { inRoom: Boolean(room), solo, following: canBeMoved || verdictPending };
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
        await fetchNow().catch(() => {});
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
      waitingFor = null;
      pausedForWait = false;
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
      const takeHandoff = () => syncOwner.takeHandoff(room.roomId, location.href);
      if (takeHandoff()) {
        activate();
        return;
      }
      let handoffAttempts = 0;
      const handoffTimer = setInterval(() => {
        if (takeHandoff()) {
          clearInterval(handoffTimer);
          activate();
          return;
        }
        if (++handoffAttempts >= 10) {
          clearInterval(handoffTimer);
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
    }

    function deactivate() {
      stop();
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
      deactivate();
      startPassivePoll();
      onUpdate(lastRoomState);
    }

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
      reportNow,
      fetchNow,
      markManualSeek,
      pauseLocal() {
        adapter.pause();
      },
      getMismatchHost: () => mismatchHost,
      jumpToHost() {
        const host = hostEntry(lastRoomState);
        if (host && host.state && typeof host.state.currentTime === "number") {
          const age = Math.min(
            CONFIG.reportAgeMaxSec,
            reportAgeSec(lastRoomState, host, CONFIG.reportAgeMaxSec) + responseTransitSec(lastRoomState)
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
      }
    };
  })();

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
      #wp-panel .wp-version { color: #6b7280; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
      #wp-panel .wp-field-hint a { color: #2b6cff; text-decoration: none; margin-left: 3px; }
      #wp-panel .wp-settings-hint { margin: 5px 0 7px; }
      #wp-panel .wp-blocked-sites { margin: 9px 0 0; padding-top: 2px; }
      #wp-panel .wp-blocked-sites-title { color: #2f3746; font-size: 12px; margin: 0 0 6px; }
      #wp-panel .wp-blocked-empty { color: #8a93a6; font-size: 11.5px; padding: 5px 0 7px; }
      #wp-panel .wp-blocked-row { display: flex; align-items: center; gap: 8px; padding: 6px 0; border-bottom: 1px solid rgba(15,23,42,.07); }
      #wp-panel .wp-blocked-host { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #4a5568; font-size: 11.5px; }
      #wp-panel .wp-blocked-row button { flex: 0 0 auto; padding: 3px 8px; font-size: 11px; }
      #wp-panel .wp-blocked-clear { margin-top: 7px; padding: 3px 8px; font-size: 11px; }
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
        border-radius: 7px; padding: 2px 8px; }
      #wp-copy { font-size: 11.5px !important; padding: 4px 9px !important; }

      /* ---- participant list ---- */
      #wp-list { margin: 8px 0 2px; max-height: 196px; overflow: auto; }
      #wp-list::-webkit-scrollbar { width: 6px; }
      #wp-list::-webkit-scrollbar-thumb { background: rgba(15,23,42,.16); border-radius: 3px; }
      #wp-list::-webkit-scrollbar-track { background: transparent; }
      .wp-p { display: grid; grid-template-columns: auto minmax(0,1fr) auto;
        align-items: center; gap: 8px; padding: 7px 3px; font-size: 12.5px;
        border-top: 1px solid rgba(15,23,42,.07); border-radius: 8px;
        transition: background .15s; }
      .wp-p:first-child { border-top: none; }
      .wp-p:hover { background: rgba(43,108,255,.05); }
      .wp-p .wp-time { display: flex; align-items: center; justify-content: flex-end; gap: 7px; }
      .wp-transfer { display: none; align-items: center; justify-content: center; padding: 3px 7px;
        border: 0; border-radius: 6px; background: rgba(43,108,255,.10); color: #2b6cff;
        font: inherit; font-size: 10.5px; line-height: 1.25; cursor: pointer; }
      .wp-transfer:hover { background: rgba(43,108,255,.17); color: #1f5ae0; }
      .wp-p:hover .wp-transfer, .wp-p:focus-within .wp-transfer { display: inline-flex; }
      .wp-dot { width: 7px; height: 7px; border-radius: 50%; }
      .wp-dot.fresh { background: #22c07a; box-shadow: 0 0 7px rgba(34,192,122,.55); }
      .wp-dot.stale { background: #c3c9d4; }
      .wp-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .wp-input-error { color: #c2410c; font-size: 11px; margin: -4px 0 4px; }
      input.wp-invalid { border-color: #dc6b55 !important; box-shadow: 0 0 0 2px rgba(220,107,85,.12); }
      .wp-name.wp-mismatch { color: #c2410c; }
      .wp-mismatch-tag { color: #c2410c; font-size: 10.5px; margin-left: 5px; }
      .wp-time { color: #6b7280; font-variant-numeric: tabular-nums;
        text-align: right; min-width: 58px; letter-spacing: .2px; }
      .wp-host-tag { color: #241a00; background: linear-gradient(150deg, #ffd873, #ffbe2e);
        border-radius: 6px; font-size: 10px; font-weight: 700; padding: 1px 6px;
        margin-left: 6px; letter-spacing: .3px; }
      .wp-empty { color: #6b7280; font-size: 12px; padding: 8px 3px; }

      /* ---- banners ---- */
      #wp-standby { background: rgba(43,108,255,.07); border: 1px solid rgba(43,108,255,.22);
        border-radius: 12px; padding: 10px; margin: 8px 0 10px; font-size: 12px;
        color: #2c4bbf; }
      #wp-standby button { margin-top: 8px; width: 100%; }
      #wp-mismatch-bar { background: rgba(255,138,92,.10); border: 1px solid rgba(255,138,92,.35);
        border-radius: 12px; padding: 10px; margin: 10px 0; font-size: 12px; color: #c2410c; }
      #wp-mismatch-bar button { margin-top: 8px; width: 100%;
        background: linear-gradient(150deg, #ffb27a, #ff8a5c); color: #2a1810;
        border: 1px solid rgba(255,255,255,.24); border-radius: 10px; padding: 8px;
        cursor: pointer; font-size: 12.5px; font-weight: 600; }
      #wp-mismatch-bar button:hover { filter: brightness(1.06); }
      /* Forced sync: the same slot, but as a calm status note. */
      #wp-mismatch-bar.info { background: rgba(43,108,255,.07); border-color: rgba(43,108,255,.22);
        color: #2c4bbf; }
      .wp-mismatch-tag.wp-forced { color: #2b6cff; }

      /* ---- co-op bars: waiting on a stall, and a member's jump request ---- */
      #wp-seek-req { background: rgba(43,108,255,.07); border: 1px solid rgba(43,108,255,.22);
        border-radius: 12px; padding: 10px; margin: 8px 0 10px; font-size: 12px; color: #2c4bbf; }
      #wp-seek-req b { font-weight: 650; }
      #wp-seek-req .row { margin: 8px 0 0; }
      #wp-wait-bar { background: rgba(245,158,11,.12); border: 1px solid rgba(217,119,6,.28);
        border-radius: 12px; padding: 10px; margin: 8px 0 10px; font-size: 12px; color: #8a5a08; }
      #wp-wait-bar button { margin-top: 8px; width: 100%; }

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
      .wp-chev { margin-left: auto; font-size: 9px; line-height: 1; color: #6b7280;
        transition: transform .16s ease; }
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

      /* ---- unified panel system ---- */
      #wp-panel { width: 332px; border-radius: 22px; }
      #wp-body { padding: 18px; }
      #wp-panel .wp-panel-head { min-height: 38px; margin-bottom: 3px; }
      #wp-panel .wp-panel-title { font-size: 17px; letter-spacing: -.15px; }
      #wp-panel .wp-panel-head .wp-h-actions { gap: 8px; }
      #wp-panel .wp-panel-head .wp-h-actions > button,
      #wp-panel button.wp-icon-button { height: 36px !important; min-height: 36px !important; }
      #wp-panel button.wp-icon-button { width: 36px; border-radius: 12px; }
      #wp-panel button.wp-icon-button svg { width: 16px; height: 16px; }
      #wp-panel #wp-copy { padding: 7px 13px !important; border-radius: 12px; font-size: 12px !important; }
      #wp-panel .wp-sub { margin: 2px 0 15px; font-size: 12.5px; color: #68748a; }
      #wp-panel .wp-idle-form { gap: 11px; }
      #wp-panel input[type="text"], #wp-panel input:not([type]) { min-height: 42px; padding: 10px 13px; border-radius: 13px; }
      #wp-panel button.action, #wp-panel button.ghost { min-height: 40px; border-radius: 12px; }
      #wp-panel button.action { box-shadow: 0 7px 16px rgba(43,108,255,.20), inset 0 1px 0 rgba(255,255,255,.30); }
      #wp-panel button.ghost { background: #f6f8fc; border-color: #e1e7f0; color: #536078; }
      #wp-panel button.ghost:hover { background: #edf2fa; border-color: #d5deeb; color: #263247; }
      #wp-panel .wp-idle-divider { margin: 2px 0; color: #9ba6b7; }
      #wp-panel .wp-idle-resume button { min-height: 38px; }
      #wp-list { margin: 9px -8px 4px; padding: 0 4px; max-height: 210px; }
      .wp-p { margin: 2px 0; padding: 9px 8px; border-top: 0; border-radius: 12px; }
      .wp-p:hover { background: #f3f6fc; }
      .wp-p + .wp-p { border-top: 1px solid #edf0f5; }
      .wp-p:hover + .wp-p, .wp-p + .wp-p:hover { border-top-color: transparent; }
      .wp-dot { width: 8px; height: 8px; }
      .wp-time { color: #6e788a; }
      .wp-host-tag { border-radius: 7px; padding: 2px 7px; }
      .wp-transfer { background: #e9f0ff; color: #2b6cff; }
      #wp-standby, #wp-mismatch-bar, #wp-seek-req, #wp-wait-bar { border-radius: 16px; padding: 12px; margin: 10px 0 12px; box-shadow: none; }
      #wp-standby button, #wp-mismatch-bar button { border-radius: 12px; min-height: 40px; }
      #wp-panel .wp-toggle { min-height: 28px; margin: 10px 0; gap: 10px; }
      #wp-panel .wp-toggle .wp-hint { color: #7c8798; }
      #wp-panel #wp-leave { margin-top: 14px; min-height: 42px; border-radius: 13px; background: #fff7f5; border-color: #ffd9d1; }
      #wp-panel #wp-leave:hover { background: #ffefeb; }
      #wp-panel .wp-settings-row { min-height: 44px; padding: 9px 0; }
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

    let collapseTimer = null;
    let noticeTimer = null;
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
      // Close the mode dropdown when clicking anywhere else (or pressing Esc).
      root.addEventListener("click", (ev) => {
        if (ev.target.closest && ev.target.closest(".wp-select, .wp-listbox")) return;
        closeModeMenu();
      });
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
      if (panel) panel.classList.remove("open");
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
    function scheduleCollapse() {
      if (collapseTimer) clearTimeout(collapseTimer);
      if (settings.get().displayMode === "pinned") return;
      // The create/join panel is a form — auto-closing it (and unmounting the
      // whole UI with it) would yank the button out from under a click. It stays
      // until the user closes it; only the in-room panel gets out of the way.
      if (!roomStore.inRoom()) return;
      collapseTimer = setTimeout(() => {
        console.info("[一起看] 面板自动收起（10 秒无操作）");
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

    // A participant whose position has never been known (a row that exists but
    // has no playback data yet) must not read as "0:00" — that looks like they
    // are at the start of the video.
    function fmtTime(state) {
      const t = state && state.currentTime;
      return typeof t === "number" && Number.isFinite(t) ? fmt(t) : "—";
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
      force: { label: "强制同步", primary: false, run: () => setForceSync(true) },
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
        // again later on.
        noticeTimer = setTimeout(() => {
          noticeTimer = null;
          noticeText = "";
          if (panel && panel.classList.contains("open")) render();
          renderToast();
        }, 4000);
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
      connectionState = state === "offline" ? "offline" : "online";
      if (root && panel && panel.classList.contains("open")) render();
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
      const count = roomState ? roomState.participants.length : 1;
      pill.textContent = `▶ ${count} 人`;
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
            <svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M19.43 12.98c.04-.32.07-.65.07-.98s-.02-.66-.07-.98l2.11-1.65-2-3.46-2.49 1a7.4 7.4 0 0 0-1.69-.98L15 3h-4l-.38 2.93c-.6.25-1.16.58-1.69.98l-2.49-1-2 3.46 2.11 1.65c-.04.32-.08.65-.08.98s.03.66.08.98l-2.11 1.65 2 3.46 2.49-1c.53.4 1.09.73 1.69.98L11 21h4l.38-2.93c.6-.25 1.16-.58 1.69-.98l2.49 1 2-3.46-2.13-1.65ZM13 15.5A3.5 3.5 0 1 1 13 8a3.5 3.5 0 0 1 0 7.5Z"/></svg>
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

    function copyFallback(text) {
      try {
        const area = document.createElement("textarea");
        area.value = text; area.setAttribute("readonly", "");
        area.style.cssText = "position:fixed;left:-9999px;top:0";
        document.body.appendChild(area); area.select();
        const ok = document.execCommand("copy"); area.remove();
        setNotice(ok ? "房间码已复制" : "请手动复制房间码");
      } catch { setNotice("请手动复制房间码"); }
    }

    function renderInRoom(roomState) {
      const room = roomStore.get();
      const cfg = settings.get();
      const detected = handlers.isVideoDetected();
      const active = handlers.isActive();
      const participants = (roomState && roomState.participants) || [];
      const hostKey = (() => {
        const h =
          participants.find((p) => p.participantId === (roomState && roomState.hostParticipantId)) ||
          participants.find((p) => p.role === "host");
        return h && h.state ? h.state.videoKey : null;
      })();

      const list = participants
        .map((p) => {
          // Measured on the server clock when available; a local clock that is
          // minutes off would otherwise mark everyone as stale.
          const age = reportAgeSec(roomState, p, CONFIG.participantStaleMs / 1000) * 1000;
          const fresh = age < CONFIG.participantStaleMs;
          const st = p.state || {};
          const playing = st.paused === false ? "▶" : "⏸";
          // Same page as the host? Unknown keys count as "same" (never warn on
          // missing information). A member who forced sync is following anyway,
          // so say that instead of warning about a different video.
          const differs = Boolean(hostKey && st.videoKey && st.videoKey !== hostKey);
          const forced = differs && Boolean(st.forceSync);
          const mismatch = p.role !== "host" && differs && !forced;
          const tag = forced
            ? '<span class="wp-mismatch-tag wp-forced">强制同步</span>'
            : mismatch
              ? '<span class="wp-mismatch-tag">不在同一视频</span>'
              : "";
          const transfer = room.role === "host" && p.role !== "host" && p.status === "active"
            ? `<button class="wp-transfer" data-participant="${escapeHtml(p.participantId)}">转让</button>` : "";
          const claim = room.role !== "host" && p.role === "host" && p.status !== "active"
            ? `<button class="ghost wp-claim-host">成为房主</button>` : "";
          return `<div class="wp-p">
            <span class="wp-dot ${fresh ? "fresh" : "stale"}"></span>
            <span class="wp-name${mismatch ? " wp-mismatch" : ""}">${escapeHtml(p.displayName || "朋友")}${
            p.role === "host" ? '<span class="wp-host-tag">房主</span>' : ""
          }${tag}</span>
            <span class="wp-time">${playing} ${fmtTime(st)}${claim}${transfer}</span>
          </div>`;
        })
        .join("");

      // Sync is never taken over automatically, so a tab that is not the chosen one
      // always offers the button. The wording has to tell three states apart:
      // nobody owns sync (where a member lands right after joining), somebody else
      // owns it, or the recorded owner has been silent for minutes (closed or
      // crashed — but *not* merely backgrounded, which is why that threshold is
      // minutes).
      const ownerTab = active ? null : handlers.ownerTabId();
      const standbyBlock = active
        ? ""
        : `<div id="wp-standby">${
            !ownerTab
              ? "本标签还没有在同步。"
              : handlers.ownerLooksAbandoned()
                ? "上次同步的标签似乎已关闭。"
                : "同步正在另一个标签进行。"
          }
            <button class="action" id="wp-activate">同步当前视频</button></div>`;

      const mismatchHost = handlers.getMismatchHost();
      // The warning (and the jump button inside it) matters most exactly when this
      // tab is NOT the syncing one — right after joining, say: jumping opens the
      // shared video in a new tab and hands the job to it. Only the wording has to
      // differ, because a tab that was never following has not "paused following".
      const differentVideo = Boolean(mismatchHost && mismatchHost.url);
      const mismatchBar = !differentVideo
        ? ""
        : !active
          ? `<div id="wp-mismatch-bar">你和大家不在同一个视频。
              <button id="wp-goto">跳转到一起看的视频</button></div>`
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
      const canSyncHost = room.role !== "host" && detected && active && !mismatchHost;
      const followerControls = room.role === "host"
        ? ""
        : `${canSyncHost ? '<div class="row"><button class="ghost" id="wp-jump" style="width:100%">同步房主进度</button></div>' : ""}
        <label class="wp-toggle"><input type="checkbox" id="wp-follow-progress" ${
          cfg.autoFollowProgress ? "checked" : ""
        }><span class="wp-box"></span><span>自动跟随房主进度</span>
          <span class="wp-hint">漂移 &gt; ${CONFIG.driftThresholdSec} 秒</span></label>
        <label class="wp-toggle"><input type="checkbox" id="wp-follow-pp" ${
          cfg.followPlayPause ? "checked" : ""
        }><span class="wp-box"></span><span>跟随房主播放/暂停</span></label>`;
      const autoOpenToggle = room.role === "host"
        ? ""
        : `<label class="wp-toggle"><input type="checkbox" id="wp-auto-open-host" ${
            cfg.autoOpenHostVideo ? "checked" : ""
          }><span class="wp-box"></span><span>自动打开房主视频</span>
            <span class="wp-hint">房主切换时</span></label>`;

      body.innerHTML = `
        <div class="wp-panel-head">
          <div class="wp-panel-title"><span>房间</span><span id="wp-code">${escapeHtml(room.roomId)}</span></div>
          <div class="wp-h-actions"><button class="ghost" id="wp-copy">复制</button><button class="ghost wp-icon-button" id="wp-settings" title="设置" aria-label="设置">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M19.43 12.98c.04-.32.07-.65.07-.98s-.02-.66-.07-.98l2.11-1.65-2-3.46-2.49 1a7.4 7.4 0 0 0-1.69-.98L15 3h-4l-.38 2.93c-.6.25-1.16.58-1.69.98l-2.49-1-2 3.46 2.11 1.65c-.04.32-.08.65-.08.98s.03.66.08.98l-2.11 1.65 2 3.46 2.49-1c.53.4 1.09.73 1.69.98L11 21h4l.38-2.93c.6-.25 1.16-.58 1.69-.98l2.49 1 2-3.46-2.13-1.65ZM13 15.5A3.5 3.5 0 1 1 13 8a3.5 3.5 0 0 1 0 7.5Z"/></svg>
          </button></div>
        </div>
        <div class="wp-sub">${room.role === "host" ? "你是房主" : "参与者"} ·
          ${detected ? "已检测到播放器" : "未检测到播放器"}</div>
        ${inlineNoticeMarkup()}
        ${connectionBar}
        ${standbyBlock}
        ${waitBar}
        ${requestBar}
        <div id="wp-list">${list || '<div class="wp-empty">暂无参与者</div>'}</div>
        ${mismatchBar}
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
      const activateBtn = body.querySelector("#wp-activate");
      if (activateBtn) activateBtn.addEventListener("click", () => handlers.activate());
      const gotoBtn = body.querySelector("#wp-goto");
      if (gotoBtn) gotoBtn.addEventListener("click", () => handlers.jumpToHostVideo());
      const forceBtn = body.querySelector("#wp-force");
      if (forceBtn) forceBtn.addEventListener("click", () => setForceSync(true));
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
      body.querySelector("#wp-leave").addEventListener("click", () => handlers.leave());
    }

    function renderSettings() {
      const cfg = settings.get();
      const allowedSites = siteMatch.listAll().allowed;
      const allowedSitesMarkup = allowedSites.length
        ? `${allowedSites
            .map(
              (host) => `<div class="wp-blocked-row"><span class="wp-blocked-host" title="${escapeHtml(host)}">${escapeHtml(
                host
              )}</span><button class="ghost wp-unblock-site" data-host="${escapeHtml(host)}">解除</button></div>`
            )
            .join("")}<button class="ghost wp-blocked-clear" id="wp-clear-blocked">全部解除</button>`
        : '<div class="wp-blocked-empty">暂无已允许域名</div>';
      body.innerHTML = `
        <h4><button class="ghost wp-back" id="wp-settings-back" aria-label="返回">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>
        </button><span>设置</span></h4>
        <div class="wp-settings-row">
          <span class="wp-settings-label">始终展示悬浮球</span>
          <label class="wp-toggle wp-toggle-compact wp-settings-control"><input type="checkbox" id="wp-show-ball" ${
            cfg.showFloatingBall ? "checked" : ""
          }><span class="wp-box"></span><span class="sr-only">始终展示悬浮球</span></label>
        </div>
        <div class="wp-field-hint wp-settings-hint">关闭后不会自动出现悬浮球，可在油猴菜单点击「开始一起看」手动打开。</div>
        <details class="wp-menu-help">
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
          <div class="wp-blocked-sites-title">已允许域名</div>
          ${allowedSitesMarkup}
        </div>
        <div class="wp-settings-row">
          <span class="wp-settings-label">展示模式</span>
          <span class="wp-settings-control wp-settings-select">
            <span class="wp-select">
              <button type="button" class="wp-select-trigger" aria-haspopup="listbox"
                      aria-expanded="false" aria-label="展示模式">
                <span class="wp-select-value">${MODE_NAMES[cfg.displayMode] || MODE_NAMES.quiet}</span><span class="wp-chev">▾</span>
              </button>
            </span>
          </span>
        </div>
        <div class="wp-settings-row"><span class="wp-settings-label">检查更新</span><span class="wp-settings-control"><button class="ghost" id="wp-check-update">检查</button></span></div>
        <div class="wp-settings-row"><span class="wp-settings-label">官网</span><span class="wp-settings-control"><button class="ghost" id="wp-open-site">打开</button></span></div>
        <div class="wp-settings-row"><span class="wp-settings-label">当前版本</span><span class="wp-settings-control wp-version">v${escapeHtml(
          versionChecker.current()
        )}</span></div>
      `;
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
      body.querySelector(".wp-select-trigger").addEventListener("click", (event) => {
        event.stopPropagation();
        toggleModeMenu();
      });
    }

    function render() {
      if (!body) return;
      if (settingsOpen) renderSettings();
      else if (roomStore.inRoom()) renderInRoom(handlers.getRoomState());
      else renderIdle();
      // body was rebuilt — keep an open menu re-anchored to its new trigger.
      placeModeMenu();
      placeUpdate();
    }

    return {
      // Register handlers without rendering anything (page stays clean).
      mount(h) {
        handlers = h;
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
      setUpdate,
      hasUpdate: () => Boolean(updateInfo),
      setConnectionState,
      setFabState,
      onRoomUpdate(roomState) {
        if (!root) return; // nothing mounted -> nothing to update
        setConnectionState("online");
        setFabState(roomStore.inRoom() ? "in-room" : "idle");
        if (panel.classList.contains("open")) render();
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

  panelUi.mount({
    isVideoDetected: () => syncEngine.detectVideo(),
    getRoomState: () => syncEngine.getRoomState(),
    isActive: () => syncEngine.isActive(),
    ownerLooksAbandoned: () => syncEngine.ownerLooksAbandoned(),
    ownerTabId: () => syncEngine.ownerTabId(),
    getMismatchHost: () => syncEngine.getMismatchHost(),
    onHostVideoChange: (state) => handlers.jumpToHostVideo(state),
    getSeekRequest: () => syncEngine.getSeekRequest(),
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
        panelUi.setNotice("房主已切换视频，正在打开新视频");
        window.location.assign(host.url);
      } else {
        // A manual jump opens a new tab. The original tab remains passive and
        // keeps the “当前标签页未在同步” action available.
        window.open(host.url, "_blank", "noopener");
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
        // `true` forces the bubble: otherwise the same error text would be
        // swallowed as "already shown" and the user would see nothing at all.
        panelUi.setNotice(noticeForError(err.message), false, "error", true);
        // Put the button back (it still says 创建中…).
        panelUi.render();
      }
    },
    async join(code) {
      try {
        console.info("[一起看] 加入房间：1/4 开始，房间码", code);
        const name = settings.get().displayName.trim();
        if (!name) throw new Error("displayName is required");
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
        panelUi.setNotice(noticeForError(err.message), false, "error", true);
        panelUi.render();
      }
    },
    async resume(lastRoom) {
      try {
        if (!lastRoom || !lastRoom.roomId || !lastRoom.recoveryToken) throw new Error("Recovery expired");
        const res = await apiClient.resumeRoom(lastRoom.roomId, lastRoom.recoveryToken);
        roomStore.save({
          roomId: res.roomId,
          participantId: res.participantId,
          role: res.role,
          hostToken: res.hostToken || lastRoom.hostToken,
          participantToken: res.participantToken,
          recoveryToken: res.recoveryToken || lastRoom.recoveryToken
        });
        syncEngine.activateOnLoad();
        panelUi.setNotice("");
        panelUi.showForRoom();
      } catch (err) {
        panelUi.setNotice(noticeForError(err.message), false, "error", true);
        panelUi.render();
      }
    },
    leave() {
      const room = roomStore.get();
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
        await apiClient.transferHost(room.roomId, room.hostToken, targetParticipantId);
        // The former host remains a member and should keep this tab as the
        // selected playback tab. The new host still owns authority; this tab
        // follows that host through the normal member path.
        roomStore.save({ ...room, role: "participant", hostToken: null });
        await syncEngine.activate();
        await syncEngine.fetchNow();
        panelUi.render();
      } catch (err) {
        panelUi.setNotice(noticeForError(err.message), false, "error", true);
        panelUi.render();
      }
    },
    async claimHost() {
      const room = roomStore.get();
      if (!room || !room.participantToken) return;
      try {
        const res = await apiClient.claimHost(room.roomId, room.participantId, room.participantToken);
        roomStore.save({ ...room, role: "host", hostToken: res.hostToken });
        await syncEngine.activate();
        panelUi.render();
      } catch (err) {
        panelUi.setNotice(noticeForError(err.message), false, "error", true);
        panelUi.render();
      }
    }
  });

  syncEngine.onUpdate = (roomState) => panelUi.onRoomUpdate(roomState);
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
  }

  registerMenuCommands();
  if (!siteMatch.isBlocked()) startMatchedSite();
})();
