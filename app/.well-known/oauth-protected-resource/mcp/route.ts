import { appUrlFrom } from "@/lib/app-url";
import { CORS, preflight, protectedResourceMetadata } from "@/lib/oauth";

export const dynamic = "force-dynamic";

/** The path-specific form of the resource metadata, which clients try first for .../mcp. */
export function GET(req: Request) {
  return Response.json(protectedResourceMetadata(appUrlFrom(req)), { headers: CORS });
}

export const OPTIONS = preflight;
