import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { userByMcpToken } from "@/lib/auth";
import { q } from "@/lib/db";
import { appUrlFrom } from "@/lib/app-url";
import { buildServer } from "@/lib/mcp/server";
import { disabledTools } from "@/lib/team";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * The MCP endpoint Claude connects to: /mcp/<personal token>.
 *
 * Stateless streamable HTTP: a fresh server per request, bound to the user the
 * token belongs to, answering in plain JSON. No session to lose between
 * serverless instances. The token in the path is the credential, which is why
 * the Connect page lets a user regenerate it.
 */
async function handle(req: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const user = token.startsWith("bl_") ? await userByMcpToken(token) : null;
  if (!user) {
    return Response.json(
      { jsonrpc: "2.0", error: { code: -32001, message: connectorHelp(req, token) }, id: null },
      { status: 404 },
    );
  }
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

/**
 * What a caller without a working link is told. A token that is not a
 * `bl_...` token is usually the MCP Registry's `{token}` placeholder sent
 * as-is by someone who found the listing before signing up, so they are
 * told where to get one rather than that their link has gone bad.
 */
function connectorHelp(req: Request, token: string): string {
  const app = appUrlFrom(req);
  if (!token.startsWith("bl_")) {
    return `Bidline needs your personal connector link. Sign up free at ${app}/signup, then copy your link (it ends in /mcp/bl_...) from Ask Claude or Settings > Claude.`;
  }
  return `This Bidline connector link is not valid. Copy a fresh one from the Ask Claude page in Bidline, or sign up at ${app}/signup if you have no account.`;
}

/**
 * No server-to-client stream: every answer comes back on its POST. Saying so
 * up front stops a client holding a GET open until the function times out.
 * Someone opening a placeholder link in a browser gets the sign-up help.
 */
export async function GET(req: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  if (!token.startsWith("bl_")) {
    return new Response(connectorHelp(req, token), {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
  return new Response(null, { status: 405, headers: { allow: "POST" } });
}

export { handle as POST, handle as DELETE };
