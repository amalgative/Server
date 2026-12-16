/**
 * Remote MCP (`POST /mcp`) HTTP handler with vouched identity resolution.
 */

import { type IncomingMessage, type ServerResponse } from "node:http";
import { DENY_ALL } from "@amalgative/protocol";
import { handleRemoteMcpRequest } from "@amalgative/ws-host";
import { isAdmin, json, readBody, type HttpCtx } from "./httpUtils.ts";

export function handleMcpHttp(req: IncomingMessage, res: ServerResponse, ctx: HttpCtx): void {
  if (req.method !== "POST") return json(res, 405, { error: "method not allowed" });
  const authHdr = req.headers.authorization;
  const bearer = typeof authHdr === "string" && /^Bearer\s+(.+)$/i.test(authHdr) ? /^Bearer\s+(.+)$/i.exec(authHdr)![1]!.trim() : "";
  let identity: string | null = null;
  if (isAdmin(req, ctx)) {
    const rawIdentity = req.headers["x-amalgative-identity"];
    identity = typeof rawIdentity === "string" && rawIdentity.trim().length > 0 ? rawIdentity.trim() : "admin";
  } else if (bearer.startsWith("ams_")) {
    const sv = ctx.auth.verifySession(bearer);
    if (sv.kind !== "valid") return json(res, 401, { error: "unauthorized" });
    if (ctx.config.allowlistOnly && !ctx.store.getMember(sv.session.identity)) {
      return json(res, 403, { error: "not on the allowlist" });
    }
    // Vouched identity comes strictly from the signed-in session, never x-amalgative-identity.
    identity = sv.session.identity;
  } else {
    return json(res, 401, { error: "unauthorized" });
  }
  const callerIdentity = identity;
  return readBody(req, res, (body) => {
    void handleRemoteMcpRequest({
      body,
      manager: ctx.manager,
      resolveCaller: async (roomId) => {
        if (!roomId) return { identity: callerIdentity, grant: DENY_ALL };
        const grant = (await ctx.sheetGrantFor(callerIdentity, roomId)) ?? DENY_ALL;
        return { identity: callerIdentity, grant };
      },
    })
      .then((out) => json(res, out.status, out.body))
      .catch(() => json(res, 500, { error: "mcp handler failed" }));
  });
}
