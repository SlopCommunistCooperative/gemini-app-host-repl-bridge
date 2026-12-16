import { DurableObject } from "cloudflare:workers";
import { checkWorkerPreflight } from "../../src/hub/enroll-core.ts";
import { jsonResponse } from "./utils.mjs";
import { HubCore } from "./hub-do.mjs";

export class HubDurableObject extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.core = new HubCore(ctx, env);
  }

  fetch(request) {
    return this.core.fetch(request);
  }

  webSocketMessage(ws, message) {
    return this.core.webSocketMessage(ws, message);
  }

  webSocketClose(ws, code, reason, wasClean) {
    return this.core.webSocketClose(ws, code, reason, wasClean);
  }

  webSocketError(ws, error) {
    return this.core.webSocketError(ws, error);
  }
}

export default {
  async fetch(request, env) {
    const early = checkWorkerPreflight(request, env);
    if (early) return early;
    if (request.method === "GET" && new URL(request.url).pathname === "/health") {
      // Liveness only. Authenticated fleet diagnostics are served by /api/fleet.
      return jsonResponse({ ok: true, runtime: "cloudflare-workers-do", transport: "streamable-http" }, 200, {
        "Cache-Control": "no-store",
      });
    }

    const id = env.HUB_DO.idFromName("main");
    const stub = env.HUB_DO.get(id);
    return stub.fetch(request);
  },
};
