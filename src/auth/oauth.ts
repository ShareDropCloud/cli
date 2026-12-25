import crypto from "node:crypto";
import open from "open";

/**
 * Clerk OAuth (Authorization Code + PKCE) login for the CLI: the default
 * `sharedrop login`. Clerk is the authorization server; we discover its
 * endpoints from the app's `/.well-known/oauth-authorization-server` mirror so
 * the same code targets prod or staging by base URL alone.
 *
 * #476: the CLI's client id is the address of the client metadata document
 * (CIMD) the server publishes at `/oauth/cli-client.json`, so nothing is
 * registered. Against a server without that, it registers a client on each
 * login (DCR), as 1.14.0 did.
 *
 * Verified behaviour (2026-05-30): a dynamically-registered PUBLIC client
 * (token_endpoint_auth_method=none, PKCE) receives a working refresh token when
 * `offline_access` is requested. Access tokens last 24h; refresh tokens don't
 * expire and rotate on use, so once logged in, the CLI auto-refreshes and the
 * user effectively never logs in again. (The DCR registration response echoes
 * only grant_types:["authorization_code"], that is a red herring; the refresh
 * token is still issued at the token endpoint.)
 */

// #461 M4: the page scopes let the server grant this login page access. An
// older server (or a Clerk instance without them) rejects them at registration,
// so login retries once with BASE_OAUTH_SCOPES only and without `resource`
// (R4), as 1.14.0 signed in.
const OAUTH_SCOPES = "profile email offline_access pages:read pages:write";
const BASE_OAUTH_SCOPES = "profile email offline_access";
const PAGE_SCOPES_NOTICE =
  "This server does not offer the page scopes yet, so login continues without them.";

// #480: the server's page that shows the code to paste into the terminal. Must
// equal CLI_CODE_PATH in lib/auth/cli-sign-in.ts.
export const CLI_CODE_PATH = "/oauth/cli-code";

export interface OAuthCreds {
  access_token: string;
  refresh_token?: string;
  /** Epoch ms when the access token expires. */
  expires_at: number;
  token_endpoint: string;
  client_id: string;
  issuer: string;
  /**
   * #460: origin of the Sharedrop server this login was issued by. The CLI
   * never sends the credential anywhere else. Absent on logins saved before
   * #460, which came from the production default.
   */
  server?: string;
  /**
   * #461: the resource this login's tokens were issued for, sent again on
   * every refresh. Absent on logins saved before #461; their refresh sends no
   * resource, so the server refuses the new token (#486): log in again.
   */
  resource?: string;
}

interface AuthServerMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  client_id_metadata_document_supported?: boolean;
}

const b64url = (buf: Buffer) =>
  buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

/** #479: plain http would show the login to the network, so only a local server may use it. */
export function assertSafeServerUrl(baseUrl: string): void {
  const { protocol, hostname, host } = new URL(baseUrl);
  if (protocol === "https:" || LOCAL_HOSTS.includes(hostname)) return;
  throw new Error(`Refusing plain http for ${host}: it would expose your login. Use https://${host} instead.`);
}

/**
 * #486: whether an address the server named is on the server's own host, or on
 * the one host ShareDrop puts beside it for that job (`clerk.` for sign-in,
 * `mcp.` for the resource). Any other host under the same domain is refused.
 */
function isOwnHost(address: string, baseUrl: string, beside: "clerk" | "mcp"): boolean {
  const { hostname } = new URL(address);
  const server = new URL(baseUrl).hostname;
  if (LOCAL_HOSTS.includes(server)) return LOCAL_HOSTS.includes(hostname);
  return hostname === server || hostname === `${beside}.${server}`;
}

/**
 * #487: whether this ShareDrop server signs in at a Clerk development address:
 * staging and local development only. Every Clerk development app shares that
 * suffix, so from any other server it proves nothing.
 */
function usesDevSignIn(baseUrl: string): boolean {
  const { hostname } = new URL(baseUrl);
  return (
    hostname === "staging.sharedrop.cloud" ||
    LOCAL_HOSTS.includes(hostname) ||
    /\.(localhost|test)$/.test(hostname)
  );
}

/**
 * #479: the server names its own sign-in addresses, so a hostile one could name
 * ShareDrop's real approval page beside its own token address and be sent the
 * code. All of them must share one origin, on the server's own hosts or, for
 * the servers that use one, at a Clerk development address.
 */
function assertOwnSignIn(baseUrl: string, m: AuthServerMetadata): void {
  const origins = [m.issuer, m.authorization_endpoint, m.token_endpoint, m.registration_endpoint]
    .filter((address): address is string => Boolean(address))
    .map((address) => (URL.canParse(address) ? new URL(address).origin : null));
  const [origin] = origins;
  const own =
    origin !== null &&
    origins.every((other) => other === origin) &&
    (isOwnHost(origin, baseUrl, "clerk") ||
      (usesDevSignIn(baseUrl) && new URL(origin).hostname.endsWith(".clerk.accounts.dev")));
  if (!own) {
    throw new Error(
      `The sign-in addresses ${new URL(baseUrl).host} gave do not belong to it, so login stopped. Check the --url address.`,
    );
  }
}

async function discover(baseUrl: string): Promise<AuthServerMetadata> {
  assertSafeServerUrl(baseUrl);
  const url = `${baseUrl.replace(/\/$/, "")}/.well-known/oauth-authorization-server`;
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  if (!res.ok) {
    throw new Error(`OAuth discovery failed (${res.status}) at ${url}`);
  }
  const m = (await res.json()) as Partial<AuthServerMetadata>;
  if (!m.authorization_endpoint || !m.token_endpoint) {
    throw new Error("OAuth discovery document is missing required endpoints.");
  }
  // #479: this one goes to the system opener, which would open any kind of address.
  if (!URL.canParse(m.authorization_endpoint) || new URL(m.authorization_endpoint).protocol !== "https:") {
    throw new Error("The server's approval address is not an https address, so it was not opened.");
  }
  assertOwnSignIn(baseUrl, m as AuthServerMetadata);
  return { ...(m as AuthServerMetadata), authorization_endpoint: new URL(m.authorization_endpoint).href };
}

/**
 * #461: the resource the server publishes in its protected-resource metadata,
 * or `<origin>/api/mcp` when that cannot be read. #479: it must be on the
 * server's own hosts, or the login would work on the server it names.
 */
async function discoverResource(baseUrl: string): Promise<string> {
  const origin = new URL(baseUrl).origin;
  let resource = "";
  try {
    const res = await fetch(`${origin}/.well-known/oauth-protected-resource/mcp`, {
      headers: { Accept: "application/json" },
    });
    if (res.ok) {
      const m = (await res.json()) as { resource?: unknown };
      if (typeof m.resource === "string") resource = m.resource;
    }
  } catch {
    /* fall back below */
  }
  if (!resource) return `${origin}/api/mcp`;
  if (!URL.canParse(resource) || !isOwnHost(resource, origin, "mcp")) {
    throw new Error(
      `The resource address ${new URL(origin).host} gave does not belong to it, so login stopped. Check the --url address.`,
    );
  }
  return resource;
}

interface PublishedClient {
  clientId: string;
  redirectUris: unknown;
}

/**
 * #476: the client the server publishes for this CLI. Its client id must be the
 * document's own address: a server may not name another server's document and so
 * sign in as its client. Redirects are not followed.
 * Null when there is none, which includes a server that lists support
 * (Clerk's setting) but does not serve the document yet, and a local server,
 * whose http address Clerk cannot use. Throws when the document cannot be read.
 */
async function discoverClient(baseUrl: string, timeoutMs: number): Promise<PublishedClient | null> {
  const url = `${new URL(baseUrl).origin}/oauth/cli-client.json`;
  const res = await fetch(url, {
    headers: { Accept: "application/json" },
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status === 404 || (res.status >= 300 && res.status < 400)) return null;
  if (!res.ok) throw new Error(`Client metadata document failed (${res.status}).`);
  const { client_id, redirect_uris } = (await res.json()) as { client_id?: unknown; redirect_uris?: unknown };
  return client_id === url && url.startsWith("https://") ? { clientId: url, redirectUris: redirect_uris } : null;
}

async function registerClient(
  registrationEndpoint: string,
  redirectUri: string,
  scope: string,
): Promise<string | null> {
  const res = await fetch(registrationEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Sharedrop CLI",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope,
    }),
  });
  // #461: a 400 may be the page scopes being refused; the caller retries once.
  if (res.status === 400 && scope === OAUTH_SCOPES) return null;
  if (!res.ok) {
    throw new Error(`OAuth client registration failed (${res.status}).`);
  }
  const data = (await res.json()) as { client_id?: string };
  if (!data.client_id) throw new Error("OAuth registration returned no client_id.");
  return data.client_id;
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

function credsFromTokenResponse(
  tok: TokenResponse,
  ctx: {
    token_endpoint: string;
    client_id: string;
    issuer: string;
    server?: string;
    resource?: string;
    prevRefresh?: string;
  },
): OAuthCreds {
  if (!tok.access_token) {
    throw new Error(tok.error_description || tok.error || "Token endpoint returned no access_token.");
  }
  const ttl = typeof tok.expires_in === "number" ? tok.expires_in : 3600;
  return {
    access_token: tok.access_token,
    // Clerk rotates refresh tokens; keep the previous one if a refresh response omits it.
    refresh_token: tok.refresh_token ?? ctx.prevRefresh,
    expires_at: Date.now() + ttl * 1000,
    token_endpoint: ctx.token_endpoint,
    client_id: ctx.client_id,
    issuer: ctx.issuer,
    ...(ctx.server ? { server: ctx.server } : {}),
    ...(ctx.resource ? { resource: ctx.resource } : {}),
  };
}

/** Asks the person for one line; null when they cancel. The answer is never logged. */
export type AskForCode = (message: string) => Promise<string | null>;

/**
 * #480: what the server's code page shows (CliCodePanel in
 * components/auth/cli-code-panel.tsx): the code, our state and the host that replied, each
 * run through encodeURIComponent and joined by "#" (decoded here). Null for
 * any other text.
 */
function parsePastedCode(text: string): { code: string; state: string; issuerHost: string } | null {
  const parts = text.trim().split("#");
  if (parts.length > 3) return null;
  try {
    const [code, state, issuerHost = ""] = parts.map(decodeURIComponent);
    return code && state ? { code, state, issuerHost } : null;
  } catch {
    return null;
  }
}

/**
 * #491: the only addresses given to the system's browser opener, which on
 * Windows goes through PowerShell. The server chooses most of the address.
 */
const PLAIN_ADDRESS = /^https:\/\/[A-Za-z0-9._~:/?&=%+-]+$/;

/** How often a partly copied or refused code is asked for again. */
const MAX_CODE_RETRIES = 3;
/** Token endpoint errors (RFC 6749 5.2) that a badly copied code can cause. */
const BAD_CODE_ERRORS = ["invalid_grant", "invalid_request"];

/** Ask until the pasted text answers this login, then exchange the code in it. */
async function redeemPastedCode(
  askForCode: AskForCode,
  firstMessage: string,
  state: string,
  tokenEndpoint: string,
  redeem: (code: string) => Promise<TokenResponse>,
): Promise<TokenResponse> {
  const { host } = new URL(tokenEndpoint);
  let message = firstMessage;
  let retries = 0;
  for (;;) {
    const pasted = await askForCode(message);
    if (pasted === null) throw new Error("Login cancelled. Run `sharedrop login` to try again.");
    const reply = parsePastedCode(pasted);
    // #461 R4: only a reply carrying our state may act on anything.
    if (reply?.state !== state) {
      message = "That is not the code for this login. Copy it from the browser page again and paste it here, or press Ctrl+C and run sharedrop login again: ";
      continue;
    }
    // #479: RFC 9207. A hostile approval page can forward the browser to the
    // real one, so the reply must say who sent it, and that must be who we
    // asked (assertOwnSignIn holds the issuer and token address to one
    // origin). Clerk always says; never let the server excuse a reply. A
    // missing or cut off host is a partly copied code, which is sent nowhere.
    if (!host.startsWith(reply.issuerHost)) {
      throw new Error("The code came from another sign-in service, so login stopped. Check the --url address.");
    }
    const tok = reply.issuerHost === host ? await redeem(reply.code) : null;
    if (tok && !BAD_CODE_ERRORS.includes(tok.error ?? "")) return tok;
    if (retries === MAX_CODE_RETRIES) {
      if (tok) return tok;
      throw new Error("The pasted code was not complete, so login stopped. Run `sharedrop login` to try again.");
    }
    retries += 1;
    message = "That code did not work. Copy the whole code from the browser page and paste it here, or press Ctrl+C and run sharedrop login again: ";
  }
}

/**
 * Run the interactive browser login: open the Clerk consent flow, let the person
 * paste the code the server's own page shows them, and exchange it (with the
 * PKCE verifier) for tokens. #480: nothing listens on a local port, where
 * another account on this computer could collect the code. Without a client
 * metadata document it registers a client pinned to that same page.
 */
export async function oauthLogin(
  baseUrl: string,
  askForCode: AskForCode,
  documentTimeoutMs = 5_000,
): Promise<OAuthCreds> {
  const meta = await discover(baseUrl);
  const redirectUri = `${new URL(baseUrl).origin}${CLI_CODE_PATH}`;
  let published: PublishedClient | null = null;
  let documentUnreadable = false;
  if (meta.client_id_metadata_document_supported) {
    try {
      published = await discoverClient(baseUrl, documentTimeoutMs);
    } catch {
      documentUnreadable = true;
    }
  }
  if (published && !(Array.isArray(published.redirectUris) && published.redirectUris.includes(redirectUri))) {
    throw new Error(
      "This server does not support the browser sign-in this version of the CLI uses. Use --token with an API key instead.",
    );
  }
  const registrationEndpoint = meta.registration_endpoint ?? "";
  if (!published && !registrationEndpoint) {
    throw new Error(
      documentUnreadable
        ? "This server's sign-in file could not be read. Try again, or use --token with an API key instead."
        : "This server does not offer browser sign-in for the CLI. Use --token with an API key instead.",
    );
  }
  let resource: string | undefined = await discoverResource(baseUrl);
  let scopes = OAUTH_SCOPES;

  let clientId = published?.clientId ?? (await registerClient(registrationEndpoint, redirectUri, scopes));
  if (clientId === null) {
    scopes = BASE_OAUTH_SCOPES;
    resource = undefined;
    console.error(PAGE_SCOPES_NOTICE);
    clientId = await registerClient(registrationEndpoint, redirectUri, scopes);
  }
  if (!clientId) throw new Error("OAuth client registration failed (400).");

  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash("sha256").update(verifier).digest());
  const state = b64url(crypto.randomBytes(16));
  const address = new URL(
    `${meta.authorization_endpoint}?response_type=code` +
      `&client_id=${encodeURIComponent(clientId)}` +
      `&redirect_uri=${encodeURIComponent(redirectUri)}` +
      `&scope=${encodeURIComponent(scopes)}` +
      (resource ? `&resource=${encodeURIComponent(resource)}` : "") +
      `&code_challenge=${challenge}&code_challenge_method=S256` +
      `&state=${state}`,
  ).href;
  const opens = PLAIN_ADDRESS.test(address);
  if (opens) void open(address);
  const firstMessage = opens
    ? "Approve access in your browser, then paste the code it shows here: "
    : `Your browser was not opened, because the address this server gave has unusual characters in it. If you trust ${new URL(baseUrl).host}, open it yourself:\n${address}\nApprove access there, then paste the code it shows here: `;

  const tok = await redeemPastedCode(askForCode, firstMessage, state, meta.token_endpoint, async (code) => {
    // Exchange the code (public client: client_id + PKCE verifier, no secret).
    const res = await fetch(meta.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
        ...(resource ? { resource } : {}),
      }),
    });
    return (await res.json()) as TokenResponse;
  });
  return credsFromTokenResponse(tok, {
    token_endpoint: meta.token_endpoint,
    client_id: clientId,
    issuer: meta.issuer,
    server: new URL(baseUrl).origin,
    resource,
  });
}

/**
 * Exchange a stored refresh token for a fresh access token. Returns null when
 * the refresh token is missing/rejected (the caller should prompt re-login).
 */
export async function refreshOAuth(creds: OAuthCreds): Promise<OAuthCreds | null> {
  if (!creds.refresh_token) return null;
  let tok: TokenResponse;
  try {
    const res = await fetch(creds.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: creds.refresh_token,
        client_id: creds.client_id,
        ...(creds.resource ? { resource: creds.resource } : {}),
      }),
    });
    tok = (await res.json()) as TokenResponse;
    if (!res.ok || tok.error) return null;
  } catch {
    return null;
  }
  try {
    return credsFromTokenResponse(tok, {
      token_endpoint: creds.token_endpoint,
      client_id: creds.client_id,
      issuer: creds.issuer,
      server: creds.server,
      resource: creds.resource,
      prevRefresh: creds.refresh_token,
    });
  } catch {
    return null;
  }
}
