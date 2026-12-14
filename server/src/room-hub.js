// In-memory change notifications, the piece that makes long polling work.
//
// A Cloudflare Worker has nowhere to keep this: two requests for the same room
// can land in different isolates, so one cannot wake the other. A single Node
// process is exactly the place where it is cheap — one Map of waiters, resolved
// directly by whoever writes.
//
// Versions are per room and only ever increase. They are not persisted: after a
// restart every client's stored version is "ahead", which reads as "changed" and
// produces one immediate response per room. That is the behaviour we want, so a
// restart costs nothing more than that.

const VERSION_MAP_CAP = 50_000;

export function createRoomHub() {
  const versions = new Map();
  const waiters = new Map();

  function version(roomId) {
    return versions.get(roomId) || 0;
  }

  /** Mark a room as changed and wake everyone waiting on it. `ownerId` is the
   *  participant that caused the change; its own waiter is left alone, otherwise
   *  every heartbeat would immediately wake the tab that sent it. */
  function notify(roomId, ownerId) {
    if (versions.size > VERSION_MAP_CAP) versions.clear();
    versions.set(roomId, version(roomId) + 1);

    const set = waiters.get(roomId);
    if (!set) return;
    for (const waiter of [...set]) {
      if (ownerId && waiter.ownerId === ownerId) continue;
      waiter.finish();
    }
  }

  /**
   * Resolve when the room changes, when `timeoutMs` elapses, or when `signal`
   * aborts (client closed the tab). Always resolves — never rejects — and always
   * removes the waiter, so a dropped connection cannot leak one.
   */
  function wait(roomId, timeoutMs, { ownerId = null, signal = null } = {}) {
    return new Promise((resolve) => {
      let timer = null;
      let settled = false;

      const finish = () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        set.delete(waiter);
        if (!set.size) waiters.delete(roomId);
        if (signal) signal.removeEventListener("abort", onAbort);
        resolve();
      };

      const onAbort = () => finish();
      const waiter = { ownerId, finish };

      let set = waiters.get(roomId);
      if (!set) {
        set = new Set();
        waiters.set(roomId, set);
      }
      set.add(waiter);

      if (signal && signal.aborted) {
        finish();
        return;
      }
      if (signal) signal.addEventListener("abort", onAbort);
      timer = setTimeout(finish, Math.max(0, timeoutMs));
    });
  }

  /** Held requests right now. Exposed through /health so a leak is visible. */
  function waiting() {
    let total = 0;
    for (const set of waiters.values()) total += set.size;
    return total;
  }

  return { version, notify, wait, waiting };
}
