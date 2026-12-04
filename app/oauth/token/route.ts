import { appUrlFrom } from "@/lib/app-url";
import { authenticateClient, CORS, exchangeCode, preflight, refreshGrant } from "@/lib/oauth";

export const dynamic = "force-dynamic";

const headers = { ...CORS, "cache-control": "no-store", pragma: "no-cache" };

/** Swaps an approved code, or a refresh token, for a fresh access token. */
export async function POST(req: Request) {
  let form: URLSearchParams;
  try {
    form = new URLSearchParams(await req.text());
  } catch {
    return Response.json({ error: "invalid_request", error_description: "Send a form-encoded body." }, { status: 400, headers });
  }
  const client = await authenticateClient(form, req.headers.get("authorization"));
  if (!client) {
    const basic = req.headers.get("authorization")?.toLowerCase().startsWith("basic ");
    return Response.json(
      { error: "invalid_client", error_description: "Unknown client or wrong client secret." },
      { status: 401, headers: basic ? { ...headers, "www-authenticate": 'Basic realm="bidline"' } : headers },
    );
  }
  const grant = form.get("grant_type");
  const r =
    grant === "authorization_code" ? await exchangeCode(form, client, appUrlFrom(req))
    : grant === "refresh_token" ? await refreshGrant(form, client)
    : { ok: false as const, status: 400, error: "unsupported_grant_type", description: "Use authorization_code or refresh_token." };
  if (!r.ok) return Response.json({ error: r.error, error_description: r.description }, { status: r.status, headers });
  return Response.json(r.body, { headers });
}

export const OPTIONS = preflight;
