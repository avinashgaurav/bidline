import { redirect } from "next/navigation";
import { ShieldCheck } from "lucide-react";
import { currentUser } from "@/lib/auth";
import { appUrlFromHeaders } from "@/lib/app-url";
import { checkAuthorize } from "@/lib/oauth";
import { roleLabel } from "@/lib/roles";
import { SubmitButton } from "@/components/form-bits";
import { approveConnection, denyConnection, switchAccount } from "./actions";

export const metadata = { title: "Connect Claude · Bidline" };
export const dynamic = "force-dynamic";

type Search = Record<string, string | string[] | undefined>;

/**
 * Where Claude sends someone to connect: sign in (or sign up), then approve.
 * Nothing is issued until the Allow button is pressed.
 */
export default async function AuthorizePage({ searchParams }: { searchParams: Promise<Search> }) {
  const params = await searchParams;
  const query = new URLSearchParams(
    Object.entries(params).flatMap(([k, v]) => (typeof v === "string" ? [[k, v]] : Array.isArray(v) && v[0] ? [[k, v[0]]] : [])),
  ).toString();
  const check = await checkAuthorize(params, await appUrlFromHeaders());
  if (!check.ok) {
    if (check.redirect) redirect(check.redirect);
    return (
      <>
        <h1 className="text-[28px] leading-tight">This link cannot connect</h1>
        <p className="mt-3 text-[15px] leading-relaxed text-ink-secondary">{check.message}</p>
      </>
    );
  }
  const user = await currentUser();
  if (!user) redirect(`/login?next=${encodeURIComponent(`/oauth/authorize?${query}`)}`);
  const { client } = check.req;
  return (
    <>
      <h1 className="text-[28px] leading-tight">Connect Claude to Bidline</h1>
      <p className="mt-2 mb-7 text-[15px] leading-relaxed text-ink-secondary">
        <span className="font-medium text-foreground">{client.name}</span> wants to work in Bidline as you.
      </p>
      <div className="grid gap-3 rounded-[10px] bg-card p-4 text-sm leading-relaxed ring-1 ring-border">
        <p className="flex items-start gap-2.5">
          <ShieldCheck aria-hidden className="mt-0.5 size-4 shrink-0 text-primary" strokeWidth={1.75} />
          <span>
            It can do what you can do in <span className="font-medium">{user.workspace_name}</span>, as {user.email} ({roleLabel(user.role)}): read
            and compare quotes, and make changes your role allows.
          </span>
        </p>
        <p className="text-ink-secondary">Only allow this if you just started connecting from Claude. You can disconnect it any time in Settings, API and Claude.</p>
      </div>
      <div className="mt-6 grid gap-3">
        <form action={approveConnection}>
          <input type="hidden" name="request" value={query} />
          <SubmitButton size="lg" className="h-11 w-full" pendingLabel="Connecting...">Allow</SubmitButton>
        </form>
        <form action={denyConnection}>
          <input type="hidden" name="request" value={query} />
          <SubmitButton size="lg" variant="outline" className="h-11 w-full" pendingLabel="Cancelling...">Cancel</SubmitButton>
        </form>
      </div>
      <form action={switchAccount} className="mt-6 text-center text-[13px] text-ink-secondary">
        <input type="hidden" name="request" value={query} />
        Not {user.email}? <button type="submit" className="text-primary underline-offset-4 hover:underline">Use another account</button>
      </form>
    </>
  );
}
