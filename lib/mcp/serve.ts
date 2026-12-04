import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { User } from "../auth";
import { q } from "../db";
import { appUrlFrom } from "../app-url";
import { disabledTools } from "../team";
import { buildServer } from "./server";

/**
 * Answer one MCP request for a signed-in person, however they connected.
 *
 * Stateless streamable HTTP: a fresh server per request, bound to the person,
 * answering in plain JSON. No session to lose between serverless instances.
 */
export async function serveMcp(req: Request, user: User): Promise<Response> {
  // Any valid call, including Claude listing the tools when the connector is
  // added, counts as "connected" for the onboarding check.
  if (!user.last_mcp_at || Date.now() - new Date(user.last_mcp_at).getTime() > 60_000) {
    await q("update users set last_mcp_at = now() where id = $1", [user.id]);
  }
  const server = buildServer(user, appUrlFrom(req), { disabled: await disabledTools(user.workspace_id) });
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  return transport.handleRequest(req);
}
