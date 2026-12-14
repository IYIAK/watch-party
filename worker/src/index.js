import { createRoomService, HttpError } from "./room-service.js";
import { CORS_HEADERS, matchRoute } from "./routes.js";

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (!env.DB) {
      return json({ error: "D1 binding DB is not configured" }, 500);
    }

    const service = createRoomService(env.DB);
    const url = new URL(request.url);

    try {
      const route = matchRoute(request.method, url.pathname);

      if (route.name === "createRoom") {
        const body = await readJson(request);
        return json(await service.createRoom(body), 201);
      }

      if (route.name === "joinRoom") {
        const body = await readJson(request);
        return json(await service.joinRoom(route.roomId, body));
      }

      if (route.name === "resumeRoom") {
        const body = await readJson(request);
        return json(await service.resumeRoom(route.roomId, body));
      }

      if (route.name === "transferHost") {
        const body = await readJson(request);
        return json(await service.transferHost(route.roomId, body));
      }

      if (route.name === "claimHost") {
        const body = await readJson(request);
        return json(await service.claimHost(route.roomId, body));
      }

      if (route.name === "updateState") {
        const body = await readJson(request);
        return json(await service.updateState(route.roomId, body));
      }

      if (route.name === "pingParticipant") {
        const body = await readJson(request);
        return json(await service.pingParticipant(route.roomId, body));
      }

      if (route.name === "leaveRoom") {
        const body = await readJson(request);
        return json(await service.leaveRoom(route.roomId, body));
      }

      if (route.name === "removeParticipant") {
        const body = await readJson(request);
        // The participant to remove comes from the path, not the body.
        return json(
          await service.removeParticipant(route.roomId, { ...body, participantId: route.participantId })
        );
      }

      if (route.name === "getState") {
        return json(await service.getState(route.roomId));
      }

      return json({ error: "Not found" }, 404);
    } catch (error) {
      if (error instanceof HttpError) {
        return json({ error: error.message }, error.status);
      }
      console.error(error);
      return json({ error: "Internal server error" }, 500);
    }
  }
};

async function readJson(request) {
  const contentType = request.headers.get("content-type") || "";
  if (!contentType.includes("application/json")) {
    throw new HttpError(400, "Expected application/json");
  }

  try {
    return await request.json();
  } catch {
    throw new HttpError(400, "Invalid JSON");
  }
}

function json(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json; charset=utf-8"
    }
  });
}
