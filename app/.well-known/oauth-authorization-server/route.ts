import { appUrlFrom } from "@/lib/app-url";
import { authServerMetadata, CORS, preflight } from "@/lib/oauth";

export const dynamic = "force-dynamic";

/** RFC 8414: how Claude finds Bidline's sign-in, token and registration endpoints. */
export function GET(req: Request) {
  return Response.json(authServerMetadata(appUrlFrom(req)), { headers: CORS });
}

export const OPTIONS = preflight;
