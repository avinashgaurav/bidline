import { CORS, preflight, recordRegistration, registerClient } from "@/lib/oauth";

export const dynamic = "force-dynamic";

/** RFC 7591 dynamic client registration: Claude registers itself the first time it connects. */
export async function POST(req: Request) {
  const ip = req.headers.get("x-vercel-forwarded-for")?.split(",")[0]?.trim() || req.headers.get("x-real-ip")?.trim() || null;
  if (await recordRegistration(ip)) {
    return Response.json({ error: "slow_down", error_description: "Too many registrations from this network. Try again in an hour." }, { status: 429, headers: CORS });
  }
  let meta: unknown;
  try {
    meta = await req.json();
  } catch {
    return Response.json({ error: "invalid_client_metadata", error_description: "The body must be JSON." }, { status: 400, headers: CORS });
  }
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
    return Response.json({ error: "invalid_client_metadata", error_description: "The body must be a JSON object." }, { status: 400, headers: CORS });
  }
  const r = await registerClient(meta as Record<string, unknown>);
  if (!r.ok) return Response.json({ error: r.error, error_description: r.description }, { status: 400, headers: CORS });
  return Response.json(r.body, { status: 201, headers: { ...CORS, "cache-control": "no-store" } });
}

export const OPTIONS = preflight;
