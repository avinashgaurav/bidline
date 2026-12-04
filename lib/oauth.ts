import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { newId, one, q } from "./db";
import { userById, type User } from "./auth";

/**
 * Browser sign-in for Claude: a small OAuth 2.1 authorization server.
 *
 * Claude registers itself (dynamic client registration), sends the person to
 * /oauth/authorize, where they sign in and approve, and swaps the one-time
 * code for tokens at /oauth/token. PKCE (S256) is required on every
 * authorization. Codes and tokens are random and only their SHA-256 hashes
 * are stored, so a database leak does not leak working credentials.
 *
 * The older personal links (/mcp/bl_...) keep working beside this.
 */

export const CODE_TTL_S = 10 * 60;
export const ACCESS_TTL_S = 60 * 60;
export const REFRESH_TTL_S = 90 * 86_400;

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const token = (prefix: string) => `${prefix}${randomBytes(32).toString("base64url")}`;

export interface OAuthClient {
  id: string;
  name: string;
  redirect_uris: string[];
  secret_hash: string | null;
}

/** The URL of the OAuth-protected MCP endpoint, which is also its resource id. */
export const resourceUrl = (app: string) => `${app}/mcp`;

export function authServerMetadata(app: string) {
  return {
    issuer: app,
    authorization_endpoint: `${app}/oauth/authorize`,
    token_endpoint: `${app}/oauth/token`,
    registration_endpoint: `${app}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    authorization_response_iss_parameter_supported: true,
    token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    scopes_supported: ["bidline"],
    service_documentation: `${app}/docs`,
  };
}

export function protectedResourceMetadata(app: string) {
  return {
    resource: resourceUrl(app),
    authorization_servers: [app],
    scopes_supported: ["bidline"],
    bearer_methods_supported: ["header"],
    resource_name: "Bidline",
    resource_documentation: `${app}/docs`,
  };
}

/**
 * Headers that let browser-based MCP clients (such as MCP Inspector) call these endpoints.
 * `*` is safe because these endpoints use bearer tokens only, never cookies, and
 * credentials are not allowed cross-origin. (The spec's Origin check guards local
 * servers against DNS rebinding; a hosted server with bearer auth does not need it.)
 */
export const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, mcp-protocol-version, mcp-session-id, last-event-id",
  "access-control-expose-headers": "www-authenticate, mcp-session-id, mcp-protocol-version",
  "access-control-max-age": "86400",
};

export const preflight = () => new Response(null, { status: 204, headers: CORS });

// ---------------------------------------------------------------------------
// Client registration
// ---------------------------------------------------------------------------

/**
 * A redirect URI Bidline will send codes to: https anywhere, or plain http
 * only back to this machine (Claude Code and other local clients listen on
 * localhost). No fragments, no credentials in the URL.
 */
export function validRedirectUri(uri: unknown): uri is string {
  if (typeof uri !== "string" || uri.length > 2000) return false;
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.hash || u.username || u.password) return false;
  if (u.protocol === "https:") return true;
  return u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
}

/**
 * Return addresses that belong to Claude or to this machine. Anything else is
 * an app Bidline cannot vouch for, and the Allow page says so.
 */
export function trustedRedirect(uri: string): boolean {
  const h = new URL(uri).hostname;
  return ["localhost", "127.0.0.1", "[::1]"].includes(h) || ["claude.ai", "claude.com"].some((d) => h === d || h.endsWith(`.${d}`));
}

/** A client's self-chosen name, cleaned of control and direction-changing characters. */
function cleanName(v: unknown): string {
  const s = typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "").trim() : "";
  return s ? s.slice(0, 60) : "An MCP client";
}

export type RegisterResult =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; error: string; description: string };

export async function registerClient(meta: Record<string, unknown>): Promise<RegisterResult> {
  const uris = meta.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10 || !uris.every(validRedirectUri)) {
    return { ok: false, error: "invalid_redirect_uri", description: "redirect_uris must be 1 to 10 https URLs, or http URLs on localhost." };
  }
  const grants = meta.grant_types;
  if (grants !== undefined && (!Array.isArray(grants) || !grants.every((g) => g === "authorization_code" || g === "refresh_token"))) {
    return { ok: false, error: "invalid_client_metadata", description: "Only authorization_code and refresh_token grants are supported." };
  }
  const method = meta.token_endpoint_auth_method ?? "client_secret_basic";
  if (method !== "none" && method !== "client_secret_post" && method !== "client_secret_basic") {
    return { ok: false, error: "invalid_client_metadata", description: "token_endpoint_auth_method must be none, client_secret_post or client_secret_basic." };
  }
  const name = cleanName(meta.client_name);
  // Registrations nobody finished connecting with are cleared after a week.
  await q(`delete from oauth_clients c where c.created_at < now() - interval '7 days'
    and not exists (select 1 from oauth_grants g where g.client_id = c.id) and not exists (select 1 from oauth_codes o where o.client_id = c.id)`);
  const id = newId("cli", 12);
  const secret = method === "none" ? null : token("bls_");
  await q("insert into oauth_clients (id, name, redirect_uris, secret_hash) values ($1,$2,$3,$4)", [id, name, JSON.stringify(uris), secret ? sha256(secret) : null]);
  return {
    ok: true,
    body: {
      client_id: id,
      ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: name,
      redirect_uris: uris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: method,
    },
  };
}

export async function getClient(id: unknown): Promise<OAuthClient | null> {
  if (typeof id !== "string" || !/^cli_[a-z0-9]{1,40}$/.test(id)) return null;
  return one<OAuthClient>("select id, name, redirect_uris, secret_hash from oauth_clients where id = $1", [id]);
}

/** Registration is open, so it is rate limited per address, like sign-ups. */
export async function recordRegistration(ip: string | null): Promise<boolean> {
  // No trustworthy address: everyone without one shares a single bucket.
  const addr = (ip ?? "").slice(0, 64) || "unknown";
  const row = await one<{ n: number }>(
    `with c as (
       select count(*)::int as n from login_failures where email = '~oauth-register' and ip = $1 and at > now() - interval '1 hour'
     ), ins as (
       insert into login_failures (email, ip) select '~oauth-register', $1 from c where c.n < 30 returning 1
     )
     select n from c`,
    [addr],
  );
  return (row?.n ?? 0) >= 30;
}

// ---------------------------------------------------------------------------
// Authorization requests
// ---------------------------------------------------------------------------

export interface AuthorizeRequest {
  client: OAuthClient;
  redirect_uri: string;
  state: string | null;
  code_challenge: string;
  resource: string | null;
}

export type AuthorizeCheck =
  | { ok: true; req: AuthorizeRequest }
  /** The client or redirect URI cannot be trusted: show the error, never redirect. */
  | { ok: false; redirect: null; message: string }
  /** The client is known: send the error back to it. */
  | { ok: false; redirect: string | null; message: string };

type Params = Record<string, string | string[] | undefined>;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? null;

export async function checkAuthorize(params: Params, app: string): Promise<AuthorizeCheck> {
  const client = await getClient(first(params.client_id));
  if (!client) return { ok: false, redirect: null, message: "This connection request comes from an app Bidline does not know. Start connecting again from Claude." };
  const redirect_uri = first(params.redirect_uri);
  if (!redirect_uri || !client.redirect_uris.includes(redirect_uri)) {
    return { ok: false, redirect: null, message: "This connection request has a return address Bidline does not recognise, so it was stopped. Start connecting again from Claude." };
  }
  const state = first(params.state);
  // Errors go back to the app only when it is Claude or this machine; otherwise
  // an open registration would turn this page into a redirect to any site.
  const back = (error: string, description: string) => ({
    ok: false as const,
    redirect: trustedRedirect(redirect_uri) ? errorRedirect(redirect_uri, error, description, state, app) : null,
    message: description,
  });
  if (first(params.response_type) !== "code") return back("unsupported_response_type", "Only response_type=code is supported.");
  const challenge = first(params.code_challenge);
  if (!challenge || !/^[A-Za-z0-9_-]{43,128}$/.test(challenge)) return back("invalid_request", "A PKCE code_challenge is required.");
  if (first(params.code_challenge_method) !== "S256") return back("invalid_request", "code_challenge_method must be S256.");
  const resource = first(params.resource);
  if (resource && !sameResource(resource, app)) return back("invalid_target", "This server only issues tokens for its own /mcp endpoint.");
  return { ok: true, req: { client, redirect_uri, state, code_challenge: challenge, resource } };
}

/** Accepts the /mcp URL with or without a trailing slash, and the bare origin. */
function sameResource(resource: string, app: string): boolean {
  const r = resource.replace(/\/+$/, "");
  return r === resourceUrl(app) || r === app;
}

export function errorRedirect(redirectUri: string, error: string, description: string, state: string | null, app: string): string {
  const u = new URL(redirectUri);
  u.searchParams.set("error", error);
  u.searchParams.set("error_description", description);
  if (state) u.searchParams.set("state", state);
  u.searchParams.set("iss", app);
  return u.toString();
}

/** The person approved: mint a one-time code and say where to send it. */
export async function issueCode(req: AuthorizeRequest, userId: string, app: string): Promise<string> {
  const code = token("blc_");
  await q("delete from oauth_codes where expires_at < now()");
  await q(
    `insert into oauth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, resource, expires_at)
     values ($1,$2,$3,$4,$5,$6, now() + make_interval(secs => $7))`,
    [sha256(code), req.client.id, userId, req.redirect_uri, req.code_challenge, req.resource, CODE_TTL_S],
  );
  const u = new URL(req.redirect_uri);
  u.searchParams.set("code", code);
  if (req.state) u.searchParams.set("state", req.state);
  u.searchParams.set("iss", app);
  return u.toString();
}

// ---------------------------------------------------------------------------
// Token endpoint
// ---------------------------------------------------------------------------

export type TokenResult =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; status: number; error: string; description: string };

const fail = (error: string, description: string, status = 400): TokenResult => ({ ok: false, status, error, description });

/**
 * Who is calling the token endpoint. A client registered with a secret must
 * present it (form body or Basic auth); a public client presents none and
 * relies on PKCE.
 */
export async function authenticateClient(form: URLSearchParams, authHeader: string | null): Promise<OAuthClient | null> {
  let id = form.get("client_id");
  let secret = form.get("client_secret");
  if (authHeader?.toLowerCase().startsWith("basic ")) {
    const decoded = Buffer.from(authHeader.slice(6).trim(), "base64").toString();
    const i = decoded.indexOf(":");
    if (i < 0) return null;
    try {
      id = decodeURIComponent(decoded.slice(0, i));
      secret = decodeURIComponent(decoded.slice(i + 1));
    } catch {
      return null;
    }
  }
  const client = await getClient(id);
  if (!client) return null;
  if (!client.secret_hash) return client;
  if (!secret) return null;
  const a = Buffer.from(sha256(secret));
  const b = Buffer.from(client.secret_hash);
  return a.length === b.length && timingSafeEqual(a, b) ? client : null;
}

function pkceMatches(verifier: string, challenge: string): boolean {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  const a = Buffer.from(createHash("sha256").update(verifier).digest("base64url"));
  const b = Buffer.from(challenge);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** A new grant, with its first access and refresh tokens. */
async function newGrant(clientId: string, userId: string): Promise<Record<string, unknown>> {
  const access = token("bla_");
  const refresh = token("blr_");
  await q("delete from oauth_grants where refresh_expires_at < now()");
  await q(
    `insert into oauth_grants (id, client_id, user_id, access_hash, access_expires_at, refresh_hash, refresh_expires_at)
     values ($1,$2,$3,$4, now() + make_interval(secs => $5), $6, now() + make_interval(secs => $7))`,
    [newId("grt", 12), clientId, userId, sha256(access), ACCESS_TTL_S, sha256(refresh), REFRESH_TTL_S],
  );
  return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL_S, refresh_token: refresh, scope: "bidline" };
}

export async function exchangeCode(form: URLSearchParams, client: OAuthClient, app: string): Promise<TokenResult> {
  const code = form.get("code");
  const verifier = form.get("code_verifier");
  if (!code || !verifier) return fail("invalid_request", "code and code_verifier are required.");
  // Deleting the row as it is read makes the code single use, even under a race.
  const row = await one<{ client_id: string; user_id: string; redirect_uri: string; code_challenge: string; resource: string | null; expired: boolean }>(
    "delete from oauth_codes where code_hash = $1 returning client_id, user_id, redirect_uri, code_challenge, resource, expires_at < now() as expired",
    [sha256(code)],
  );
  if (!row || row.expired || row.client_id !== client.id) return fail("invalid_grant", "The code is not valid. Start connecting again.");
  if (form.get("redirect_uri") !== row.redirect_uri) return fail("invalid_grant", "redirect_uri must match the authorization request.");
  if (!pkceMatches(verifier, row.code_challenge)) return fail("invalid_grant", "The code_verifier does not match.");
  const resource = form.get("resource");
  if (resource && !sameResource(resource, app)) return fail("invalid_target", "This server only issues tokens for its own /mcp endpoint.");
  if (resource && row.resource && resource.replace(/\/+$/, "") !== row.resource.replace(/\/+$/, "")) return fail("invalid_target", "resource must match the authorization request.");
  return { ok: true, body: await newGrant(client.id, row.user_id) };
}

export async function refreshGrant(form: URLSearchParams, client: OAuthClient): Promise<TokenResult> {
  const refresh = form.get("refresh_token");
  if (!refresh) return fail("invalid_request", "refresh_token is required.");
  const h = sha256(refresh);
  const access = token("bla_");
  const next = token("blr_");
  // One statement swaps the pair, only if this refresh token is still the
  // current one: two refreshes racing cannot both succeed.
  const row = await one<{ id: string }>(
    `update oauth_grants set access_hash = $3, refresh_hash = $4, prev_refresh_hash = $1,
       access_expires_at = now() + make_interval(secs => $5), refresh_expires_at = now() + make_interval(secs => $6)
     where refresh_hash = $1 and client_id = $2 and refresh_expires_at > now()
     returning id`,
    [h, client.id, sha256(access), sha256(next), ACCESS_TTL_S, REFRESH_TTL_S],
  );
  if (!row) {
    // A refresh token that was already swapped is being used again: someone
    // may have copied it. End that connection; the person reconnects. Within
    // 30 seconds of the swap it is more likely the client's own retry or a
    // parallel refresh, so that one is only refused.
    await q(
      "delete from oauth_grants where prev_refresh_hash = $1 and access_expires_at < now() + make_interval(secs => $2)",
      [h, ACCESS_TTL_S - 30],
    );
    return fail("invalid_grant", "The refresh token is not valid. Connect again.");
  }
  return { ok: true, body: { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL_S, refresh_token: next, scope: "bidline" } };
}

// ---------------------------------------------------------------------------
// Using and managing connections
// ---------------------------------------------------------------------------

/** The person a bearer token acts for, or null if it is unknown or expired. */
export async function userByAccessToken(access: string): Promise<User | null> {
  if (!access.startsWith("bla_")) return null;
  const row = await one<{ id: string; user_id: string; last_used_at: string | null }>(
    "select id, user_id, last_used_at from oauth_grants where access_hash = $1 and access_expires_at > now()",
    [sha256(access)],
  );
  if (!row) return null;
  if (!row.last_used_at || Date.now() - new Date(row.last_used_at).getTime() > 60_000) {
    await q("update oauth_grants set last_used_at = now() where id = $1", [row.id]);
  }
  return userById(row.user_id);
}

export interface ConnectedApp {
  id: string;
  name: string;
  created_at: string;
  last_used_at: string | null;
}

export async function listConnectedApps(userId: string): Promise<ConnectedApp[]> {
  return q<ConnectedApp>(
    `select g.id, c.name, g.created_at, g.last_used_at from oauth_grants g join oauth_clients c on c.id = g.client_id
      where g.user_id = $1 and g.refresh_expires_at > now() order by coalesce(g.last_used_at, g.created_at) desc`,
    [userId],
  );
}

export async function disconnectApp(userId: string, grantId: string): Promise<void> {
  await q("delete from oauth_grants where id = $1 and user_id = $2", [grantId, userId]);
}

/** Where a person may be sent after signing in: an invite, or back to a Claude connection request. */
export function safeNext(next: string | null | undefined): string | null {
  if (!next || next.length > 8000) return null;
  if (/^\/invite\/[A-Za-z0-9_-]{8,64}$/.test(next)) return next;
  if (/^\/oauth\/authorize\?[^\s\\#]*$/.test(next)) return next;
  return null;
}
