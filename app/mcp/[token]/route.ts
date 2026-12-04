import { userByMcpToken } from "@/lib/auth";
import { appUrlFrom } from "@/lib/app-url";
import { serveMcp } from "@/lib/mcp/serve";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * The personal-link MCP endpoint: /mcp/<personal token>. The token in the
 * path is the credential, which is why the Connect page lets a user
 * regenerate it. /mcp, without a token, signs in through the browser instead.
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
  return serveMcp(req, user);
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
    return `Use ${app}/mcp as the Bidline connector URL: Claude will open Bidline for you to sign in or create a free account.`;
  }
  return "This Bidline connector link is not valid. Copy a fresh one from the Ask Claude page in Bidline.";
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
