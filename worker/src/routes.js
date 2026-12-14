// Route table and CORS policy shared by both entry points: the Cloudflare
// Worker (worker/src/index.js) and the Node server (server/src/app.js).
// Keeping them here is the only way the two can stay in step — a route added
// for one deployment must exist for the other, or a script update would break
// users still on the other backend.

export const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400"
};

export function matchRoute(method, pathname) {
  if (method === "POST" && pathname === "/rooms") {
    return { name: "createRoom" };
  }

  const joinMatch = pathname.match(/^\/rooms\/([^/]+)\/join$/);
  if (method === "POST" && joinMatch) {
    return { name: "joinRoom", roomId: joinMatch[1] };
  }

  const resumeMatch = pathname.match(/^\/rooms\/([^/]+)\/resume$/);
  if (method === "POST" && resumeMatch) return { name: "resumeRoom", roomId: resumeMatch[1] };

  const transferMatch = pathname.match(/^\/rooms\/([^/]+)\/transfer$/);
  if (method === "POST" && transferMatch) return { name: "transferHost", roomId: transferMatch[1] };

  const claimMatch = pathname.match(/^\/rooms\/([^/]+)\/claim-host$/);
  if (method === "POST" && claimMatch) return { name: "claimHost", roomId: claimMatch[1] };

  // "I am still here" — presence only, never playback state.
  const pingMatch = pathname.match(/^\/rooms\/([^/]+)\/ping$/);
  if (method === "POST" && pingMatch) {
    return { name: "pingParticipant", roomId: pingMatch[1] };
  }

  const leaveMatch = pathname.match(/^\/rooms\/([^/]+)\/leave$/);
  if (method === "POST" && leaveMatch) {
    return { name: "leaveRoom", roomId: leaveMatch[1] };
  }

  // Host-only cleanup of a participant that has already gone. Kept as its own
  // path rather than a flag on /leave because it is somebody *else's* row and
  // requires the host credential, not that participant's own token.
  const removeMatch = pathname.match(/^\/rooms\/([^/]+)\/participants\/([^/]+)\/remove$/);
  if (method === "POST" && removeMatch) {
    return { name: "removeParticipant", roomId: removeMatch[1], participantId: removeMatch[2] };
  }

  const stateMatch = pathname.match(/^\/rooms\/([^/]+)\/state$/);
  if (stateMatch) {
    if (method === "POST") {
      return { name: "updateState", roomId: stateMatch[1] };
    }
    if (method === "GET") {
      return { name: "getState", roomId: stateMatch[1] };
    }
  }

  return { name: "notFound" };
}
