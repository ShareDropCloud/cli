import { createServer } from "node:http";
import crypto from "node:crypto";
import open from "open";
import { LOGGED_IN_PAGE, LOGIN_FAILED_PAGE, RETRYING_PAGE } from "./login-pages.js";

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
// older server (or a Clerk instance without them) rejects them, so login
// retries once with BASE_OAUTH_SCOPES only and without `resource` (R4), as
// 1.14.0 signed in.
const OAUTH_SCOPES = "profile email offline_access pages:read pages:write";
const BASE_OAUTH_SCOPES = "profile email offline_access";
const PAGE_SCOPES_NOTICE =
  "This server does not offer the page scopes yet, so login continues without them.";

// #476: Clerk matches the callback address exactly, port included, so a login
// with the metadata document listens on one of the ports that document names.
// Must equal CALLBACK_PORTS in app/oauth/cli-client.json/route.ts.
export const CLI_CALLBACK_PORTS = [17633, 23719, 26419, 29173];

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
 * #479: the server names its own sign-in addresses, so a hostile one could name
 * ShareDrop's real approval page beside its own token address and be sent the
 * code. All of them must share one origin, on the server's own hosts or at a
 * Clerk development address (staging and local servers; no real accounts).
 */
function assertOwnSignIn(baseUrl: string, m: AuthServerMetadata): void {
  const origins = [m.issuer, m.authorization_endpoint, m.token_endpoint, m.registration_endpoint]
    .filter((address): address is string => Boolean(address))
    .map((address) => (URL.canParse(address) ? new URL(address).origin : null));
  const [origin] = origins;
  const own =
    origin !== null &&
    origins.every((other) => other === origin) &&
    (isOwnHost(origin, baseUrl, "clerk") || new URL(origin).hostname.endsWith(".clerk.accounts.dev"));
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

/**
 * #476: the client id in the metadata document the server publishes for this
 * CLI, which must be that document's own address: a server may not name another
 * server's document and so sign in as its client. Redirects are not followed.
 * Null when there is none, which includes a server that lists support
 * (Clerk's setting) but does not serve the document yet, and a local server,
 * whose http address Clerk cannot use. Throws when the document cannot be read.
 */
async function discoverClientId(baseUrl: string, timeoutMs: number): Promise<string | null> {
  const url = `${new URL(baseUrl).origin}/oauth/cli-client.json`;
  const res = await fetch(url, {
    headers: { Accept: "application/json" },
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status === 404 || (res.status >= 300 && res.status < 400)) return null;
  if (!res.ok) throw new Error(`Client metadata document failed (${res.status}).`);
  const { client_id } = (await res.json()) as { client_id?: unknown };
  return client_id === url && url.startsWith("https://") ? url : null;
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

/**
 * Run the interactive browser login. Binds a loopback callback server on the
 * first free fixed port, opens the Clerk consent flow, and exchanges the
 * returned code (with the PKCE verifier) for tokens. Without a client metadata
 * document it binds an ephemeral port instead and registers a client pinned to
 * that exact redirect URI.
 */
export async function oauthLogin(baseUrl: string, documentTimeoutMs = 5_000): Promise<OAuthCreds> {
  const meta = await discover(baseUrl);
  let documentClientId: string | null = null;
  let documentUnreadable = false;
  if (meta.client_id_metadata_document_supported) {
    try {
      documentClientId = await discoverClientId(baseUrl, documentTimeoutMs);
    } catch {
      documentUnreadable = true;
    }
  }
  const registrationEndpoint = meta.registration_endpoint ?? "";
  if (!documentClientId && !registrationEndpoint) {
    throw new Error(
      documentUnreadable
        ? "This server's sign-in file could not be read. Try again, or use --token with an API key instead."
        : "This server does not offer browser sign-in for the CLI. Use --token with an API key instead.",
    );
  }
  let resource: string | undefined = await discoverResource(baseUrl);
  let scopes = OAUTH_SCOPES;
  const dropPageScopes = () => {
    scopes = BASE_OAUTH_SCOPES;
    resource = undefined;
    console.error(PAGE_SCOPES_NOTICE);
  };

  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash("sha256").update(verifier).digest());
  const newState = () => b64url(crypto.randomBytes(16));
  let state = newState();

  return new Promise<OAuthCreds>((resolve, reject) => {
    let settled = false;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };

    // The first final reply with our state wins; any later one is refused.
    let answered = false;
    const server = createServer((req, res) => {
      const refuse = () => {
        res.writeHead(400, { Connection: "close" });
        res.end();
      };
      let u: URL;
      try {
        u = new URL(req.url ?? "/", "http://127.0.0.1");
      } catch {
        return refuse();
      }
      if (!u.pathname.startsWith("/callback")) {
        res.writeHead(204);
        res.end();
        return;
      }
      const code = u.searchParams.get("code");
      const err = u.searchParams.get("error");
      const returnedState = u.searchParams.get("state");

      const done = (html: string, after: () => void) => {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", Connection: "close" });
        res.end(html);
        after();
      };
      const fail = (message: string) =>
        done(LOGIN_FAILED_PAGE, () => settle(() => reject(new Error(message))));

      // #461 R4: only a callback carrying our state may act on anything,
      // an error included. Any other request leaves the login waiting.
      if (answered || returnedState !== state) return refuse();
      // #461: an older server refuses the page scopes at authorize; retry once
      // without them in a new browser tab.
      if (err === "invalid_scope" && scopes === OAUTH_SCOPES) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", Connection: "close" });
        res.end(RETRYING_PAGE);
        dropPageScopes();
        // A repeat of this reply must not count as the retry's answer.
        state = newState();
        openAuthorize();
        return;
      }
      if (!err && !code) {
        res.writeHead(204);
        res.end();
        return;
      }
      answered = true;
      server.close();
      // #478: Deny on the approval page comes back as access_denied.
      if (err === "access_denied") {
        return fail("Access was denied in the browser. Run `sharedrop login` to try again.");
      }
      if (err || !code) return fail(err || "Login failed.");
      // #479: RFC 9207. A hostile approval page can forward the browser to the
      // real one, so the reply must say who sent it, and that must be who we
      // asked (assertOwnSignIn holds the issuer and token address to one
      // origin). Clerk always says; never let the server excuse a reply.
      const senders = u.searchParams.getAll("iss");
      if (senders.length === 0) {
        return fail("The reply did not say which sign-in service sent it, so login stopped. Check the --url address.");
      }
      const { origin } = new URL(meta.token_endpoint);
      if (senders.some((iss) => !URL.canParse(iss) || new URL(iss).origin !== origin)) {
        return fail("The reply came from another sign-in service, so login stopped. Check the --url address.");
      }

      // Exchange the code (public client: client_id + PKCE verifier, no secret).
      fetch(meta.token_endpoint, {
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
      })
        .then((r) => r.json() as Promise<TokenResponse>)
        .then((tok) => {
          const creds = credsFromTokenResponse(tok, {
            token_endpoint: meta.token_endpoint,
            client_id: clientId,
            issuer: meta.issuer,
            server: new URL(baseUrl).origin,
            resource,
          });
          done(LOGGED_IN_PAGE, () => settle(() => resolve(creds)));
        })
        .catch((e) => fail(e instanceof Error ? e.message : "Token exchange failed."));
    });

    let redirectUri = "";
    let clientId = "";
    const openAuthorize = () => {
      const authorizeUrl =
        `${meta.authorization_endpoint}?response_type=code` +
        `&client_id=${encodeURIComponent(clientId)}` +
        `&redirect_uri=${encodeURIComponent(redirectUri)}` +
        `&scope=${encodeURIComponent(scopes)}` +
        (resource ? `&resource=${encodeURIComponent(resource)}` : "") +
        `&code_challenge=${challenge}&code_challenge_method=S256` +
        `&state=${state}`;
      void open(authorizeUrl);
    };

    // Port 0 asks for any free port; a registered client may use any.
    const ports = documentClientId ? [...CLI_CALLBACK_PORTS] : [0];
    const listenOnNext = () => server.listen(ports.shift(), "127.0.0.1");
    server.on("error", (e: NodeJS.ErrnoException) => {
      // Windows reports a port another program has reserved as EACCES.
      const busy = e.code === "EADDRINUSE" || e.code === "EACCES";
      if (busy && ports.length > 0) return void listenOnNext();
      settle(() =>
        reject(
          busy && documentClientId
            ? new Error(
                `Login needs one of these local ports and all of them are in use: ${CLI_CALLBACK_PORTS.join(", ")}. ` +
                  "Close a program using one of them and try again, or use --token with an API key instead.",
              )
            : e,
        ),
      );
    });
    server.on("listening", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close();
        settle(() => reject(new Error("Failed to start callback server.")));
        return;
      }
      redirectUri = `http://127.0.0.1:${addr.port}/callback`;
      if (documentClientId) {
        clientId = documentClientId;
        openAuthorize();
        return;
      }
      registerClient(registrationEndpoint, redirectUri, scopes)
        .then(async (id) => {
          if (id === null) {
            dropPageScopes();
            id = await registerClient(registrationEndpoint, redirectUri, scopes);
          }
          if (!id) throw new Error("OAuth client registration failed (400).");
          clientId = id;
          openAuthorize();
        })
        .catch((e) => {
          server.close();
          settle(() => reject(e instanceof Error ? e : new Error("Client registration failed.")));
        });
    });
    listenOnNext();

    const timer = setTimeout(() => {
      server.close();
      settle(() => reject(new Error("Login timed out. Please try again.")));
    }, 180_000);
    timer.unref?.();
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
