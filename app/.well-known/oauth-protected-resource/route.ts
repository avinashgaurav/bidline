import { appUrlFrom } from "@/lib/app-url";
import { CORS, preflight, protectedResourceMetadata } from "@/lib/oauth";

export const dynamic = "force-dynamic";

/** RFC 9728: tells Claude that /mcp is signed into through this server. */
export function GET(req: Request) {
  return Response.json(protectedResourceMetadata(appUrlFrom(req)), { headers: CORS });
}

export const OPTIONS = preflight;
