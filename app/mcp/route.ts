import { appUrlFrom } from "@/lib/app-url";
import { CORS, preflight, userByAccessToken } from "@/lib/oauth";
import { serveMcp } from "@/lib/mcp/serve";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * The MCP endpoint for Claude connected by browser sign-in. A request without
 * a valid access token gets a 401 naming where to sign in (RFC 9728), which
 * is what makes Claude open the Bidline login window.
 */
async function handle(req: Request) {
  const auth = req.headers.get("authorization");
  const bearer = auth?.match(/^Bearer\s+(\S+)$/i)?.[1];
  const user = bearer ? await userByAccessToken(bearer) : null;
  if (!user) {
    const app = appUrlFrom(req);
    const challenge = `Bearer resource_metadata="${app}/.well-known/oauth-protected-resource/mcp"${bearer ? ', error="invalid_token", error_description="The access token is not valid or has expired."' : ""}`;
    return Response.json(
      { jsonrpc: "2.0", error: { code: -32001, message: `Sign in to Bidline to connect. Your MCP client should open ${app}/oauth/authorize for you.` }, id: null },
      { status: 401, headers: { ...CORS, "www-authenticate": challenge } },
    );
  }
  const res = await serveMcp(req, user);
  for (const [k, v] of Object.entries(CORS)) res.headers.set(k, v);
  return res;
}

/** No server-to-client stream: every answer comes back on its POST. */
export function GET() {
  return new Response(null, { status: 405, headers: { ...CORS, allow: "POST" } });
}

export { handle as POST, handle as DELETE };
export const OPTIONS = preflight;
