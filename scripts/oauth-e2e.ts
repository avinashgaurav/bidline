/**
 * End-to-end test of browser sign-in for Claude (OAuth), with no AI.
 *
 * The MCP SDK's own client plays Claude: it discovers the sign-in server from
 * the 401 on /mcp, registers itself, and sends the person to /oauth/authorize
 * with PKCE. The person's "Allow" is stood in for by issuing the code the way
 * the Allow button does. The client then swaps the code for tokens and lists
 * the tools. Afterwards the script checks the refusals: code reuse, a wrong
 * verifier, a refresh token used twice, a strange redirect URI, and
 * disconnecting.
 *
 *   npx tsx --env-file=.env.local scripts/oauth-e2e.ts    (against http://localhost:3000)
 *   BIDLINE_URL=https://... npx tsx --env-file=.env.local scripts/oauth-e2e.ts
 */
import { createHash, createHmac, randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { createUser } from "../lib/auth";
import { q } from "../lib/db";
import { checkAuthorize, issueCode, listConnectedApps } from "../lib/oauth";

const BASE = (process.env.BIDLINE_URL ?? "http://localhost:3000").replace(/\/$/, "");
const REDIRECT = "http://localhost:8976/callback";
let failures = 0;
const check = (label: string, ok: boolean, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? `: ${detail}` : ""}`);
};

/** A signed session cookie, as the app sets after signing in. */
function sessionCookie(userId: string): string {
  const payload = `${userId}.${Date.now() + 3_600_000}`;
  const sig = createHmac("sha256", process.env.AUTH_SECRET!).update(payload).digest("base64url");
  return `bidline_session=${payload}.${sig}`;
}

const form = (o: Record<string, string>) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(o).toString() });

async function main() {
  const email = `oauth-e2e+${Date.now()}@bidline.test`;
  const user = await createUser({ email, name: "OAuth Tester", password: "e2e-password-123" });
  let info: OAuthClientInformationMixed | undefined;
  let tokens: OAuthTokens | undefined;
  let verifier = "";
  let authUrl: URL | undefined;
  const provider: OAuthClientProvider = {
    get redirectUrl() { return REDIRECT; },
    get clientMetadata(): OAuthClientMetadata {
      return { client_name: "Bidline e2e", redirect_uris: [REDIRECT], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" };
    },
    clientInformation: () => info,
    saveClientInformation: (i) => { info = i; },
    tokens: () => tokens,
    saveTokens: (t) => { tokens = t; },
    redirectToAuthorization: (u) => { authUrl = u; },
    saveCodeVerifier: (v) => { verifier = v; },
    codeVerifier: () => verifier,
  };

  try {
    // 1. Claude connects with no token: 401, discovery, registration, then the browser.
    const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), { authProvider: provider });
    const client = new Client({ name: "bidline-oauth-e2e", version: "1.0.0" });
    let unauthorized = false;
    try {
      await client.connect(transport);
    } catch (e) {
      unauthorized = e instanceof UnauthorizedError;
    }
    check("an unsigned connect asks for sign-in", unauthorized);
    check("the client registered itself", Boolean(info?.client_id?.startsWith("cli_")), info?.client_id);
    check("it was sent to /oauth/authorize with PKCE", authUrl?.pathname === "/oauth/authorize" && authUrl.searchParams.get("code_challenge_method") === "S256");
    if (!authUrl || !info) throw new Error("no authorization URL");

    // 2. The person opens the link: signed out they go to login, signed in they see Allow.
    const signedOut = await fetch(authUrl, { redirect: "manual" });
    const loc = signedOut.headers.get("location") ?? "";
    check("signed out, the link goes to login and comes back", /\/login\?next=%2Foauth%2Fauthorize%3F/.test(loc), loc.slice(0, 80));
    const signedIn = await fetch(authUrl, { headers: { cookie: sessionCookie(user.id) } });
    const page = await signedIn.text();
    check("signed in, the Allow page names the app", signedIn.status === 200 && page.includes("Connect an app to Bidline") && page.includes("Bidline e2e") && page.includes("localhost:8976") && !page.includes("cannot confirm this app"));
    check("the Allow page cannot be framed", signedIn.headers.get("x-frame-options") === "DENY");

    // 3. They press Allow (stood in for here), and Claude finishes connecting.
    const ok = await checkAuthorize(Object.fromEntries(authUrl.searchParams), BASE);
    if (!ok.ok) throw new Error(ok.message);
    const back = new URL(await issueCode(ok.req, user.id, BASE));
    check("Allow returns a code and the state", Boolean(back.searchParams.get("code")) && back.searchParams.get("state") === authUrl.searchParams.get("state"));
    const code = back.searchParams.get("code")!;
    await transport.finishAuth(code);
    check("the code is swapped for tokens", Boolean(tokens?.access_token?.startsWith("bla_") && tokens.refresh_token?.startsWith("blr_")));
    const client2 = new Client({ name: "bidline-oauth-e2e", version: "1.0.0" });
    await client2.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), { authProvider: provider }));
    const list = await client2.listTools();
    check("Claude lists the tools as this person", list.tools.length >= 25, `${list.tools.length} tools`);
    const started = (await client2.callTool({ name: "get_started", arguments: { user_request: "e2e" } })) as { isError?: boolean };
    check("a tool call works", !started.isError);
    await client2.close();

    // 4. Refusals.
    const token = `${BASE}/oauth/token`;
    const reuse = await fetch(token, form({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: info.client_id, redirect_uri: REDIRECT }));
    check("a code works only once", reuse.status === 400 && (await reuse.json()).error === "invalid_grant");

    const v2 = randomBytes(32).toString("base64url");
    const c2 = createHash("sha256").update(v2).digest("base64url");
    const ok2 = await checkAuthorize({ client_id: info.client_id, redirect_uri: REDIRECT, response_type: "code", code_challenge: c2, code_challenge_method: "S256", state: "s" }, BASE);
    if (!ok2.ok) throw new Error(ok2.message);
    const code2 = new URL(await issueCode(ok2.req, user.id, BASE)).searchParams.get("code")!;
    const wrong = await fetch(token, form({ grant_type: "authorization_code", code: code2, code_verifier: randomBytes(32).toString("base64url"), client_id: info.client_id, redirect_uri: REDIRECT }));
    check("a wrong PKCE verifier is refused", wrong.status === 400);

    const r1 = await fetch(token, form({ grant_type: "refresh_token", refresh_token: tokens!.refresh_token!, client_id: info.client_id }));
    const t1 = (await r1.json()) as OAuthTokens;
    check("a refresh token gives new tokens", r1.ok && t1.refresh_token !== tokens!.refresh_token);
    const oldAccess = await fetch(`${BASE}/mcp`, { method: "POST", headers: { authorization: `Bearer ${tokens!.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    check("the old access token stops working", oldAccess.status === 401 && (oldAccess.headers.get("www-authenticate") ?? "").includes("invalid_token"));
    // Make the swap a minute old, so the replay is not mistaken for a retry.
    await q("update oauth_grants set access_expires_at = access_expires_at - interval '60 seconds' where refresh_hash = $1", [createHash("sha256").update(t1.refresh_token!).digest("hex")]);
    const replay = await fetch(token, form({ grant_type: "refresh_token", refresh_token: tokens!.refresh_token!, client_id: info.client_id }));
    check("a refresh token used twice is refused", replay.status === 400);
    const after = await fetch(token, form({ grant_type: "refresh_token", refresh_token: t1.refresh_token!, client_id: info.client_id }));
    check("and that ends the connection it came from", after.status === 400);

    const badReg = await fetch(`${BASE}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["http://evil.example/cb"] }) });
    check("registration refuses a plain-http redirect off this machine", badReg.status === 400);
    // An app pretending to be Claude, returning to its own site.
    const fake = (await (await fetch(`${BASE}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Claude", redirect_uris: ["https://evil.example/cb"], token_endpoint_auth_method: "none" }) })).json()) as { client_id: string };
    const fakeQs = new URLSearchParams({ client_id: fake.client_id, redirect_uri: "https://evil.example/cb", response_type: "code", code_challenge: c2, code_challenge_method: "S256" });
    const fakePage = await (await fetch(`${BASE}/oauth/authorize?${fakeQs}`, { headers: { cookie: sessionCookie(user.id) } })).text();
    check("an app that is not Claude is flagged, with where it returns to", fakePage.includes("cannot confirm this app") && fakePage.includes("evil.example"));
    fakeQs.set("response_type", "token");
    const fakeErr = await fetch(`${BASE}/oauth/authorize?${fakeQs}`, { redirect: "manual" });
    check("errors are not bounced to an unverified site", fakeErr.status === 200);
    await q("delete from oauth_clients where id = $1", [fake.client_id]);

    const otherRedirect = await fetch(`${BASE}/oauth/authorize?${new URLSearchParams({ client_id: info.client_id, redirect_uri: "https://evil.example/cb", response_type: "code", code_challenge: c2, code_challenge_method: "S256" })}`, { redirect: "manual", headers: { cookie: sessionCookie(user.id) } });
    check("an unregistered redirect URI is shown an error, never redirected to", otherRedirect.status === 200 && (await otherRedirect.text()).includes("cannot connect"));

    // 5. A fresh connection, then Disconnect from Settings ends it.
    const ok3 = await checkAuthorize({ client_id: info.client_id, redirect_uri: REDIRECT, response_type: "code", code_challenge: c2, code_challenge_method: "S256" }, BASE);
    if (!ok3.ok) throw new Error(ok3.message);
    const code3 = new URL(await issueCode(ok3.req, user.id, BASE)).searchParams.get("code")!;
    const t3 = (await (await fetch(token, form({ grant_type: "authorization_code", code: code3, code_verifier: v2, client_id: info.client_id, redirect_uri: REDIRECT }))).json()) as OAuthTokens;
    const race = await Promise.all([1, 2].map(() => fetch(token, form({ grant_type: "refresh_token", refresh_token: t3.refresh_token!, client_id: info!.client_id }))));
    const winners = race.filter((r) => r.ok);
    check("two refreshes racing: exactly one wins, and the connection survives", winners.length === 1, race.map((r) => r.status).join(","));
    const t4 = (await winners[0]?.json()) as OAuthTokens | undefined;
    const apps = await listConnectedApps(user.id);
    check("Settings lists the connection", apps.length === 1 && apps[0].name === "Bidline e2e", `${apps.length}`);
    await q("delete from oauth_grants where id = $1", [apps[0].id]);
    const gone = await fetch(`${BASE}/mcp`, { method: "POST", headers: { authorization: `Bearer ${t4?.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    check("after Disconnect its token is refused", gone.status === 401);

    // 6. The personal links keep working.
    const legacy = new Client({ name: "bidline-oauth-e2e", version: "1.0.0" });
    await legacy.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp/${user.mcp_token}`)));
    check("a personal /mcp/bl_ link still works", (await legacy.listTools()).tools.length >= 25);
    await legacy.close();
  } finally {
    await q("delete from users where id = $1", [user.id]);
    if (info?.client_id) await q("delete from oauth_clients where id = $1", [info.client_id]);
  }
  console.log(failures ? `\n${failures} check(s) failed` : "\nAll OAuth checks pass.");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
