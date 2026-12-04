"use server";

import { redirect } from "next/navigation";
import { currentUser, endSession } from "@/lib/auth";
import { appUrlFromHeaders } from "@/lib/app-url";
import { checkAuthorize, errorRedirect, issueCode } from "@/lib/oauth";
import { logEvent } from "@/lib/events";

/** Re-reads the original request from the form so nothing the page showed can be swapped. */
async function recheck(f: FormData) {
  const params = Object.fromEntries(new URLSearchParams(String(f.get("request") ?? "")));
  return checkAuthorize(params, await appUrlFromHeaders());
}

export async function approveConnection(f: FormData) {
  const user = await currentUser();
  if (!user) redirect("/login");
  const check = await recheck(f);
  if (!check.ok) {
    if (check.redirect) redirect(check.redirect);
    redirect("/oauth/authorize");
  }
  const app = await appUrlFromHeaders();
  const to = await issueCode(check.req, user.id, app);
  await logEvent({ userId: user.id, actor: "user", kind: "claude_connected", summary: `Allowed ${check.req.client.name} to use Bidline as ${user.email}.` });
  redirect(to);
}

/** Sign out and come back to this request as someone else. */
export async function switchAccount(f: FormData) {
  await endSession();
  const params = new URLSearchParams(String(f.get("request") ?? "")).toString();
  redirect(`/login?next=${encodeURIComponent(`/oauth/authorize?${params}`)}`);
}

export async function denyConnection(f: FormData) {
  const check = await recheck(f);
  if (check.ok) {
    redirect(errorRedirect(check.req.redirect_uri, "access_denied", "The person declined to connect.", check.req.state, await appUrlFromHeaders()));
  }
  redirect(check.redirect ?? "/");
}
