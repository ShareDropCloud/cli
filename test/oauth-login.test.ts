// #461 M4: `sharedrop login` asks for the ShareDrop page scopes and binds its
// token to this server. It reads the server's protected-resource metadata and
// sends `resource=<that value>` on the authorize, token and refresh requests,
// falling back to `<origin>/api/mcp`. A server that rejects the page scopes
// gets one retry without them. Fake server: fetch is stubbed for the server and
// Clerk endpoints, and the stubbed browser calls the real loopback callback.

import { createServer as createHttpServer, get, type RequestListener, type Server as HttpServer } from "node:http";
import { connect, createServer, type AddressInfo, type Server } from "node:net";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const browser = vi.hoisted(() => ({
  urls: [] as string[],
  // Which callback the fake browser sends for the Nth authorize URL ("none":
  // the test sends its own).
  reply: [] as Array<"code" | "invalid_scope" | "invalid_scope_wrong_state" | "none">,
}));

vi.mock("open", () => ({
  default: vi.fn(async (url: string) => {
    browser.urls.push(url);
    const u = new URL(url);
    const kind = browser.reply[browser.urls.length - 1] ?? "code";
    if (kind === "none") return {} as never;
    const cb = new URL(u.searchParams.get("redirect_uri")!);
    cb.searchParams.set(
      "state",
      kind === "invalid_scope_wrong_state" ? "state_marker_other" : u.searchParams.get("state")!,
    );
    // Clerk names itself in every reply (RFC 9207).
    cb.searchParams.set("iss", u.origin);
    if (kind === "code") cb.searchParams.set("code", "code_marker");
    else cb.searchParams.set("error", "invalid_scope");
    setTimeout(() => void realFetch(cb.toString()).catch(() => {}), 0);
    return {} as never;
  }),
}));

import { LOGGED_IN_PAGE, LOGIN_FAILED_PAGE, RETRYING_PAGE } from "../src/auth/login-pages.js";
import { CLI_CALLBACK_PORTS, oauthLogin, refreshOAuth } from "../src/auth/oauth.js";

const realFetch = globalThis.fetch;
const BASE = "https://server.example";
const RESOURCE = "https://server.example/api/mcp";
const PAGE_SCOPES = "profile email offline_access pages:read pages:write";
const BASE_SCOPES = "profile email offline_access";
const CLIENT_DOC = "https://server.example/oauth/cli-client.json";
const LOCAL = "http://localhost:3000";
const CLERK_DEV = "https://dev-marker-1.clerk.accounts.dev";
const REAL_CLERK = "https://clerk.sharedrop.cloud";
/** Sign-in details that put every address at `origin`. */
const signInAt = (origin: string) => ({
  issuer: origin,
  authorization_endpoint: `${origin}/oauth/authorize`,
  token_endpoint: `${origin}/oauth/token`,
  registration_endpoint: `${origin}/oauth/register`,
});

interface Recorded {
  url: string;
  body: string;
}

let requests: Recorded[];
let prm: { status: number; body: unknown };
let registerRejectsPageScopes: boolean;
// #476: extra or overriding fields in the server's sign-in details.
let asMeta: Record<string, unknown>;
let clientDoc: { status: number; body: unknown };
// #476: a real local server that answers for the document instead of clientDoc.
let clientDocServer: string | null;
// #476: answers the Nth code exchange instead of the default success.
let tokenReply: ((n: number) => Promise<Response>) | null;
let notices: string[];

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function stubServer(): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      // The server and its sign-in service answer the same on plain http, on
      // localhost, at a Clerk development address and as the real ShareDrop's.
      const url = String(input)
        .replace(/^http:\/\/(clerk\.)?server\.example/, "https://$1server.example")
        .replace(LOCAL, BASE)
        .replace(CLERK_DEV, "https://clerk.server.example")
        .replace(REAL_CLERK, "https://clerk.server.example");
      if (url.startsWith("http://127.0.0.1")) return realFetch(input, init);
      const body = typeof init?.body === "string" ? init.body : String(init?.body ?? "");
      requests.push({ url, body });
      if (url === `${BASE}/.well-known/oauth-authorization-server`) {
        return json(200, {
          issuer: "https://clerk.server.example",
          authorization_endpoint: "https://clerk.server.example/oauth/authorize",
          token_endpoint: "https://clerk.server.example/oauth/token",
          registration_endpoint: "https://clerk.server.example/oauth/register",
          ...asMeta,
        });
      }
      if (url === CLIENT_DOC && clientDocServer) return realFetch(clientDocServer, init);
      if (url === CLIENT_DOC) return json(clientDoc.status, clientDoc.body);
      if (url.startsWith(`${BASE}/.well-known/oauth-protected-resource`)) {
        return json(prm.status, prm.body);
      }
      if (url === "https://clerk.server.example/oauth/register") {
        const scope = (JSON.parse(body) as { scope?: string }).scope ?? "";
        if (registerRejectsPageScopes && scope.includes("pages:")) {
          return json(400, { error: "invalid_client_metadata" });
        }
        return json(201, { client_id: "client_marker" });
      }
      if (url === "https://clerk.server.example/oauth/token") {
        if (tokenReply) return tokenReply(tokenRequests().length);
        return json(200, {
          access_token: "access_marker",
          refresh_token: "refresh_marker",
          expires_in: 60,
        });
      }
      return json(404, {});
    }),
  );
}

const authorizeParams = (i = 0) => new URL(browser.urls[i]).searchParams;
/** The callback address of the Nth authorize URL, carrying its state and sender. */
const callbackUrl = (params: Record<string, string>, i = 0) => {
  const u = new URL(authorizeParams(i).get("redirect_uri")!);
  const { origin: iss } = new URL(browser.urls[i]);
  u.search = new URLSearchParams({ state: authorizeParams(i).get("state")!, iss, ...params }).toString();
  return u.toString();
};
const browserOpened = (times = 1) =>
  vi.waitFor(() => expect(browser.urls).toHaveLength(times), { timeout: 30_000 });
const tokenRequests = () =>
  requests.filter((r) => r.url === "https://clerk.server.example/oauth/token").map((r) => new URLSearchParams(r.body));
const registrations = () =>
  requests
    .filter((r) => r.url === "https://clerk.server.example/oauth/register")
    .map((r) => JSON.parse(r.body) as { scope?: string });

beforeEach(() => {
  vi.restoreAllMocks();
  browser.urls = [];
  browser.reply = [];
  requests = [];
  notices = [];
  registerRejectsPageScopes = false;
  asMeta = {};
  clientDoc = { status: 200, body: { client_id: CLIENT_DOC } };
  clientDocServer = null;
  tokenReply = null;
  prm = { status: 200, body: { resource: RESOURCE, authorization_servers: ["https://clerk.server.example"] } };
  vi.spyOn(console, "error").mockImplementation((msg?: unknown) => {
    notices.push(String(msg));
  });
  stubServer();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("#461 M4: CLI login asks for page scopes and binds the token to this server", () => {
  it("sends resource on the authorize and token requests and stores it", async () => {
    const creds = await oauthLogin(BASE);

    expect(authorizeParams().get("resource")).toBe(RESOURCE);
    expect(tokenRequests()).toHaveLength(1);
    expect(tokenRequests()[0].get("grant_type")).toBe("authorization_code");
    expect(tokenRequests()[0].get("resource")).toBe(RESOURCE);
    expect((creds as { resource?: string }).resource).toBe(RESOURCE);
    expect(creds.server).toBe(BASE);
  });

  it("asks for the page scopes at registration and authorize", async () => {
    await oauthLogin(BASE);

    expect(registrations()).toHaveLength(1);
    expect(registrations()[0].scope).toBe(PAGE_SCOPES);
    expect(authorizeParams().get("scope")).toBe(PAGE_SCOPES);
    expect(notices).toEqual([]);
  });

  it("uses the resource the server publishes, not a guess", async () => {
    prm.body = { resource: "https://server.example/custom" };

    await oauthLogin(BASE);

    expect(authorizeParams().get("resource")).toBe("https://server.example/custom");
    expect(tokenRequests()[0].get("resource")).toBe("https://server.example/custom");
  });

  it("falls back to <origin>/api/mcp when the metadata fetch fails", async () => {
    prm = { status: 404, body: {} };

    await oauthLogin(`${BASE}/`);

    expect(authorizeParams().get("resource")).toBe(RESOURCE);
    expect(tokenRequests()[0].get("resource")).toBe(RESOURCE);
  });

  it("falls back to <origin>/api/mcp when the metadata has no resource", async () => {
    prm.body = { authorization_servers: ["https://clerk.server.example"] };

    await oauthLogin(BASE);

    expect(authorizeParams().get("resource")).toBe(RESOURCE);
  });

  it("retries registration once without the page scopes or resource, with a one-line notice", async () => {
    registerRejectsPageScopes = true;

    const creds = await oauthLogin(BASE);

    expect(registrations().map((r) => r.scope)).toEqual([PAGE_SCOPES, BASE_SCOPES]);
    expect(authorizeParams().get("scope")).toBe(BASE_SCOPES);
    // #461 R4: behaves as 1.14.0 did against an older server.
    expect(authorizeParams().has("resource")).toBe(false);
    expect(tokenRequests()[0].has("resource")).toBe(false);
    expect((creds as { resource?: string }).resource).toBeUndefined();
    expect(creds.access_token).toBe("access_marker");
    expect(notices).toHaveLength(1);
    expect(notices[0].split("\n")).toHaveLength(1);
    expect(notices[0]).toContain("page");
  });

  it("retries authorize once without the page scopes or resource when it answers invalid_scope", async () => {
    browser.reply = ["invalid_scope", "code"];

    const creds = await oauthLogin(BASE);

    expect(browser.urls).toHaveLength(2);
    expect(authorizeParams(0).get("scope")).toBe(PAGE_SCOPES);
    expect(authorizeParams(0).get("resource")).toBe(RESOURCE);
    expect(authorizeParams(1).get("scope")).toBe(BASE_SCOPES);
    // #461 R4: behaves as 1.14.0 did against an older server.
    expect(authorizeParams(1).has("resource")).toBe(false);
    expect(tokenRequests()[0].has("resource")).toBe(false);
    expect((creds as { resource?: string }).resource).toBeUndefined();
    expect(creds.access_token).toBe("access_marker");
    expect(notices).toHaveLength(1);
  });

  it("a second invalid_scope after the retry fails the login", async () => {
    browser.reply = ["invalid_scope", "invalid_scope"];

    await expect(oauthLogin(BASE)).rejects.toThrow("invalid_scope");
    expect(browser.urls).toHaveLength(2);
  });

  it("checks state before acting on an error: a wrong-state invalid_scope is ignored and opens no retry", async () => {
    browser.reply = ["invalid_scope_wrong_state", "code"];

    const login = oauthLogin(BASE);
    await browserOpened();
    const refused = await realFetch(callbackUrl({ error: "invalid_scope", state: "state_marker_other" }));
    expect(refused.status).toBe(400);
    expect(browser.urls).toHaveLength(1);
    expect(notices).toEqual([]);
    expect(tokenRequests()).toHaveLength(0);

    await realFetch(callbackUrl({ code: "code_marker" }));
    expect((await login).access_token).toBe("access_marker");
  });

  it("refresh sends the stored resource and keeps it", async () => {
    const refreshed = await refreshOAuth({
      access_token: "old_marker",
      refresh_token: "refresh_marker",
      expires_at: 0,
      token_endpoint: "https://clerk.server.example/oauth/token",
      client_id: "client_marker",
      issuer: "https://clerk.server.example",
      server: BASE,
      resource: RESOURCE,
    } as Parameters<typeof refreshOAuth>[0]);

    expect(tokenRequests()).toHaveLength(1);
    expect(tokenRequests()[0].get("grant_type")).toBe("refresh_token");
    expect(tokenRequests()[0].get("resource")).toBe(RESOURCE);
    expect((refreshed as { resource?: string } | null)?.resource).toBe(RESOURCE);
    expect(refreshed?.server).toBe(BASE);
  });

  it("refresh of a login saved before 1.15.0 sends no resource", async () => {
    await refreshOAuth({
      access_token: "old_marker",
      refresh_token: "refresh_marker",
      expires_at: 0,
      token_endpoint: "https://clerk.server.example/oauth/token",
      client_id: "client_marker",
      issuer: "https://clerk.server.example",
      server: BASE,
    });

    expect(tokenRequests()[0].has("resource")).toBe(false);
  });
});

/** Listen on each port; one already in use on this machine is busy anyway. */
async function occupy(ports: readonly number[]): Promise<Server[]> {
  return Promise.all(
    ports.map(
      (port) =>
        new Promise<Server>((resolve) => {
          const blocker = createServer();
          blocker.once("error", () => resolve(blocker));
          blocker.listen(port, "127.0.0.1", () => resolve(blocker));
        }),
    ),
  );
}

describe("#476: CLI login uses the client metadata document the server publishes", () => {
  const CIMD = { client_id_metadata_document_supported: true };
  const fixedRedirects = () => CLI_CALLBACK_PORTS.map((port) => `http://127.0.0.1:${port}/callback`);
  let blockers: Server[] = [];

  afterEach(() => {
    for (const blocker of blockers) blocker.close();
    blockers = [];
  });

  it("C1: signs in with the document address and a fixed port, and never registers", async () => {
    asMeta = CIMD;

    const creds = await oauthLogin(BASE);

    expect(registrations()).toEqual([]);
    expect(creds.client_id).toBe(CLIENT_DOC);
    expect(authorizeParams().get("client_id")).toBe(CLIENT_DOC);
    expect(fixedRedirects()).toContain(authorizeParams().get("redirect_uri"));
    expect(authorizeParams().get("scope")).toBe(PAGE_SCOPES);
    expect(authorizeParams().get("resource")).toBe(RESOURCE);
    expect(tokenRequests()[0].get("client_id")).toBe(CLIENT_DOC);
    expect(tokenRequests()[0].get("redirect_uri")).toBe(authorizeParams().get("redirect_uri"));
    expect(tokenRequests()[0].get("resource")).toBe(RESOURCE);
  });

  it("C1: signs in when the server has no registration endpoint at all", async () => {
    asMeta = { ...CIMD, registration_endpoint: undefined };

    expect((await oauthLogin(BASE)).client_id).toBe(CLIENT_DOC);
  });

  it("C1: moves to the next fixed port when the first is in use", async () => {
    asMeta = CIMD;
    blockers = await occupy(CLI_CALLBACK_PORTS.slice(0, 1));

    await oauthLogin(BASE);

    expect(fixedRedirects().slice(1)).toContain(authorizeParams().get("redirect_uri"));
  });

  it("C1: keeps the retry without the page scopes, on the same client and port", async () => {
    asMeta = CIMD;
    browser.reply = ["invalid_scope", "code"];

    const creds = await oauthLogin(BASE);

    expect(authorizeParams(1).get("scope")).toBe(BASE_SCOPES);
    expect(authorizeParams(1).has("resource")).toBe(false);
    expect(authorizeParams(1).get("client_id")).toBe(CLIENT_DOC);
    expect(authorizeParams(1).get("redirect_uri")).toBe(authorizeParams(0).get("redirect_uri"));
    expect(creds.client_id).toBe(CLIENT_DOC);
  });

  it("C1: refresh of that login sends the document address and the resource", async () => {
    asMeta = CIMD;

    const refreshed = await refreshOAuth(await oauthLogin(BASE));

    expect(tokenRequests()[1].get("grant_type")).toBe("refresh_token");
    expect(tokenRequests()[1].get("client_id")).toBe(CLIENT_DOC);
    expect(tokenRequests()[1].get("resource")).toBe(RESOURCE);
    expect(refreshed?.client_id).toBe(CLIENT_DOC);
  });

  it("C3: registers as before when the server does not list document support", async () => {
    const creds = await oauthLogin(BASE);

    expect(registrations()).toHaveLength(1);
    expect(creds.client_id).toBe("client_marker");
    expect(requests.map((r) => r.url)).not.toContain(CLIENT_DOC);
  });

  // Clerk already lists support on servers that do not serve the document yet.
  it.each([
    ["is missing", { status: 404, body: {} }],
    ["has no https address", { status: 200, body: { client_id: "http://localhost:3000/oauth/cli-client.json" } }],
  ])("C3: registers as before when support is listed but the document %s", async (_label, doc) => {
    asMeta = CIMD;
    clientDoc = doc;

    const creds = await oauthLogin(BASE);

    expect(registrations()).toHaveLength(1);
    expect(creds.client_id).toBe("client_marker");
  });

  it("C3: fails with a clear message when the server offers neither", async () => {
    asMeta = { registration_endpoint: undefined };

    await expect(oauthLogin(BASE)).rejects.toThrow(/does not offer browser sign-in.*--token/);
    expect(browser.urls).toEqual([]);
  });

  it("C4: names the ports and suggests --token when every fixed port is in use", async () => {
    asMeta = CIMD;
    blockers = await occupy(CLI_CALLBACK_PORTS);

    const error = await oauthLogin(BASE).then(
      () => null,
      (e: Error) => e,
    );

    for (const port of CLI_CALLBACK_PORTS) expect(error?.message).toContain(String(port));
    expect(error?.message).toContain("in use");
    expect(error?.message).toContain("--token");
    expect(browser.urls).toEqual([]);
    expect(registrations()).toEqual([]);
  });
});

// Here BASE is a hostile server that someone was persuaded to name with --url.
describe("#479 AC6: a server cannot collect a login for the real ShareDrop account", () => {
  const REAL = REAL_CLERK;

  async function expectRefused(message: RegExp) {
    const outcome = await oauthLogin(BASE).then(() => "signed in", (e: Error) => e.message);
    // The code from the approval page reached no one, this server included.
    expect(requests.filter((r) => r.body.includes("code_marker"))).toEqual([]);
    expect(outcome).toMatch(message);
    expect(browser.urls).toEqual([]);
    expect(registrations()).toEqual([]);
  }

  it.each([
    ["the real approval page with its own token address", { ...signInAt(REAL), token_endpoint: `${BASE}/token` }],
    ["the real addresses throughout, so the login is saved as its own", signInAt(REAL)],
    ["a real token address behind its own approval page", { token_endpoint: `${REAL}/oauth/token` }],
    ["a real registration address", { registration_endpoint: `${REAL}/oauth/register` }],
    ["the real issuer on its own addresses", { issuer: REAL }],
    ["a staging approval page with its own token address", { ...signInAt(CLERK_DEV), token_endpoint: `${BASE}/token` }],
    ["an address that only looks like its own", signInAt("https://server.example@clerk.sharedrop.cloud")],
  ])("refuses %s", async (_label, addresses) => {
    asMeta = addresses;
    await expectRefused(/sign-in addresses.*do not belong to it/);
  });

  it("does not let a trailing dot in both names pass for the same site", async () => {
    vi.stubGlobal("fetch", async () => Response.json(signInAt("https://clerk.sharedrop.cloud.")));
    await expect(oauthLogin("https://evil.cloud.")).rejects.toThrow(/do not belong to it/);
    expect(browser.urls).toEqual([]);
  });

  // #486: a host that shares only the parent domain is not the server's own.
  it.each([
    ["another host beside its sign-in host", signInAt("https://other.server.example")],
    ["a host under its sign-in host", signInAt("https://a.clerk.server.example")],
  ])("refuses sign-in at %s (#486)", async (_label, addresses) => {
    asMeta = addresses;
    await expectRefused(/sign-in addresses.*do not belong to it/);
  });

  it("refuses the real sign-in when another host under sharedrop.cloud names it (#486)", async () => {
    vi.stubGlobal("fetch", async () => Response.json(signInAt(REAL)));
    await expect(oauthLogin("https://old.sharedrop.cloud")).rejects.toThrow(/do not belong to it/);
    expect(browser.urls).toEqual([]);
  });

  it("refuses a resource on another host that shares only the domain (#486)", async () => {
    prm.body = { resource: "https://other.server.example/api/mcp" };
    await expectRefused(/resource address.*does not belong to it/);
  });

  it("refuses to ask for a token meant for the real server", async () => {
    prm.body = { resource: "https://sharedrop.cloud/api/mcp" };
    await expectRefused(/resource address.*does not belong to it/);
  });

  it("fails on a reply that names another sign-in service, and sends the code nowhere", async () => {
    browser.reply = ["none"];
    const message = oauthLogin(BASE).then(() => "signed in", (e: Error) => e.message);
    await browserOpened();
    await realFetch(callbackUrl({ code: "code_marker", iss: REAL }));
    expect(await message).toMatch(/another sign-in service/);
    expect(tokenRequests()).toEqual([]);
  });

  // The hostile server keeps every address its own and forwards the browser to
  // the real approval page, so the reply holds a code for the real account.
  it.each([
    ["says nothing about it", {}],
    ["says its replies name no sender", { authorization_response_iss_parameter_supported: false }],
  ])("sends the code nowhere when the reply names no sender and the server %s", async (_label, claim) => {
    asMeta = claim;
    browser.reply = ["none"];
    const message = oauthLogin(BASE).then(() => "signed in", (e: Error) => e.message);
    await browserOpened();
    const reply = new URL(callbackUrl({ code: "code_marker" }));
    reply.searchParams.delete("iss");
    await realFetch(reply);
    expect(await message).toMatch(/did not say which sign-in service sent it/);
    expect(tokenRequests()).toEqual([]);
    expect(requests.filter((r) => r.body.includes("code_marker"))).toEqual([]);
  });

  it("fails on a reply that names both this sign-in service and another", async () => {
    browser.reply = ["none"];
    const message = oauthLogin(BASE).then(() => "signed in", (e: Error) => e.message);
    await browserOpened();
    await realFetch(`${callbackUrl({ code: "code_marker" })}&iss=${encodeURIComponent(REAL)}`);
    expect(await message).toMatch(/another sign-in service/);
    expect(tokenRequests()).toEqual([]);
  });

  it("accepts a reply that names this sign-in service", async () => {
    browser.reply = ["none"];
    const login = oauthLogin(BASE);
    await browserOpened();
    await realFetch(callbackUrl({ code: "code_marker", iss: "https://clerk.server.example" }));
    expect((await login).access_token).toBe("access_marker");
  });

  it("still signs in through a Clerk development address, as staging does", async () => {
    asMeta = signInAt(CLERK_DEV);
    expect((await oauthLogin(BASE)).access_token).toBe("access_marker");
  });

  it("still accepts a resource on another host of the same site", async () => {
    prm.body = { resource: "https://mcp.server.example/api/mcp" };
    expect((await oauthLogin(BASE)).resource).toBe("https://mcp.server.example/api/mcp");
  });

  // The addresses ShareDrop really publishes: brand.ts and the docs for
  // production, the staging smoke skills for staging.
  it.each([
    ["production", "https://sharedrop.cloud", REAL, "https://sharedrop.cloud/api/mcp"],
    ["production's mcp host", "https://sharedrop.cloud", REAL, "https://mcp.sharedrop.cloud/api/mcp"],
    ["staging", "https://staging.sharedrop.cloud", CLERK_DEV, "https://staging.sharedrop.cloud/api/mcp"],
  ])("signs in to %s (#486)", async (_label, server, signIn, resource) => {
    const served = globalThis.fetch;
    vi.stubGlobal("fetch", (input: string | URL, init?: RequestInit) =>
      served(String(input).replace(server, BASE), init),
    );
    asMeta = signInAt(signIn);
    prm.body = { resource };
    clientDoc.body = { client_id: `${server}/oauth/cli-client.json` };
    expect(await oauthLogin(server)).toMatchObject({ access_token: "access_marker", resource });
  });
});

describe("#479 AC6: only safe addresses are used", () => {
  it("refuses plain http for a remote server before sending anything", async () => {
    await expect(oauthLogin("http://server.example")).rejects.toThrow(/plain http.*https:\/\//);
    expect(requests).toEqual([]);
    expect(browser.urls).toEqual([]);
  });

  it.each(["http://clerk.server.example/oauth/authorize", "smb://files.server.example/share", "file:///etc/hosts", "x"])(
    "never opens %s in the browser",
    async (address) => {
      asMeta = { ...signInAt("http://clerk.server.example"), authorization_endpoint: address };
      await expect(oauthLogin(BASE)).rejects.toThrow(/approval address is not an https address/);
      expect(browser.urls).toEqual([]);
    },
  );
});

describe("#478 AC7: the browser pages after sign-in are branded and self-contained", { timeout: 60_000 }, () => {
  /** Send a callback by hand and return the page it answers with. */
  async function pageFor(params: Record<string, string>) {
    const res = await realFetch(callbackUrl(params));
    return { status: res.status, type: res.headers.get("content-type"), html: await res.text() };
  }

  function expectBrandedPage(page: Awaited<ReturnType<typeof pageFor>>, heading: string) {
    expect(page.status).toBe(200);
    expect(page.type).toBe("text/html; charset=utf-8");
    expect(page.html).toMatch(/^<!doctype html>/i);
    expect(page.html.match(/<html\b/g)).toHaveLength(1);
    expect(page.html.trimEnd()).toMatch(/<\/html>$/);
    expect(page.html).toContain(`<h1>${heading}</h1>`);
    // ShareDrop's mark, name and brand blue.
    expect(page.html).toContain("<svg");
    expect(page.html).toContain("sharedrop</span>");
    expect(page.html).toContain("#4f7cf7");
    // Nothing fetched, nothing scripted.
    expect(page.html).not.toMatch(/<(script|link|img|iframe|object|embed|video|audio|source|base|form)\b/i);
    expect(page.html).not.toMatch(/@import|@font-face|url\(|\b(src|href|srcset)\s*=|\son\w+\s*=|(https?:)?\/\//i);
  }

  beforeEach(() => {
    browser.reply = ["none", "none"];
  });

  it("Logged in", async () => {
    const login = oauthLogin(BASE);
    await browserOpened();

    expectBrandedPage(await pageFor({ code: "code_marker" }), "Logged in!");
    expect((await login).access_token).toBe("access_marker");
  });

  it("Login failed, with nothing from the address repeated on the page", async () => {
    const message = oauthLogin(BASE).then(() => "signed in", (e: Error) => e.message);
    await browserOpened();

    const page = await pageFor({ error: "<b>error_marker</b>" });
    expectBrandedPage(page, "Login failed");
    expect(page.html).not.toContain("error_marker");
    expect(await message).toBe("<b>error_marker</b>");
  });

  it("Retrying", async () => {
    const login = oauthLogin(BASE);
    await browserOpened();

    expectBrandedPage(await pageFor({ error: "invalid_scope" }), "Retrying");
    await browserOpened(2);
    await realFetch(callbackUrl({ code: "code_marker" }, 1));
    expect((await login).access_token).toBe("access_marker");
  });

  it("AC2: pressing Deny fails the login with a clear message", async () => {
    const message = oauthLogin(BASE).then(() => "signed in", (e: Error) => e.message);
    await browserOpened();

    expectBrandedPage(await pageFor({ error: "access_denied" }), "Login failed");
    expect(await message).toBe("Access was denied in the browser. Run `sharedrop login` to try again.");
    expect(tokenRequests()).toEqual([]);
  });

  it("each page has a dark media block and no outside address, script or font", () => {
    for (const html of [LOGGED_IN_PAGE, LOGIN_FAILED_PAGE, RETRYING_PAGE]) {
      expect(html).toMatch(/@media \(prefers-color-scheme:\s*dark\)/);
      expect(html).not.toMatch(/<(script|link)\b|@import|@font-face|url\(|(https?:)?\/\//i);
    }
  });
});

// Findings of the independent review of #476.
describe("#476 review: the login document and callback hold up to bad input", { timeout: 60_000 }, () => {
  const CIMD = { client_id_metadata_document_supported: true };
  const NO_DCR = { ...CIMD, registration_endpoint: undefined };
  let httpServers: HttpServer[] = [];

  async function serve(handler: RequestListener): Promise<string> {
    const server = createHttpServer(handler);
    httpServers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  }
  const outcome = (login: Promise<unknown>) =>
    login.then(
      () => "signed in",
      (e: Error) => e.message,
    );
  /** Ask the callback listener for a raw path fetch() would refuse to send. */
  const statusOf = (path: string) =>
    new Promise<number | undefined>((resolve, reject) => {
      const { port } = new URL(callbackUrl({}));
      get({ host: "127.0.0.1", port, path }, (res) => {
        res.resume();
        resolve(res.statusCode);
      }).on("error", reject);
    });

  afterEach(() => {
    for (const server of httpServers) {
      server.close();
      server.closeAllConnections();
    }
    httpServers = [];
  });

  it.each([
    ["another server's document", "https://sharedrop.example/oauth/cli-client.json"],
    ["another path on this server", `${BASE}/alice/cli-client.json`],
  ])("F1: registers instead of using a client id that is %s", async (_label, clientId) => {
    asMeta = CIMD;
    clientDoc = { status: 200, body: { client_id: clientId } };

    const creds = await oauthLogin(BASE);

    expect(creds.client_id).toBe("client_marker");
    expect(authorizeParams().get("client_id")).toBe("client_marker");
  });

  it("F1: opens no browser for another server's client id when there is no registration", async () => {
    asMeta = NO_DCR;
    clientDoc = { status: 200, body: { client_id: "https://sharedrop.example/oauth/cli-client.json" } };

    expect(await outcome(oauthLogin(BASE))).toMatch(/does not offer browser sign-in.*--token/);
    expect(browser.urls).toEqual([]);
  });

  it("F1: does not follow a redirect to another origin for the document", async () => {
    asMeta = CIMD;
    let reached = 0;
    const other = await serve((_req, res) => {
      reached += 1;
      res.end(JSON.stringify({ client_id: CLIENT_DOC }));
    });
    clientDocServer = await serve((_req, res) => {
      res.writeHead(302, { Location: other });
      res.end();
    });

    expect((await oauthLogin(BASE)).client_id).toBe("client_marker");
    expect(reached).toBe(0);
  });

  it("C3: registers on a local plain http server even when it serves its own document", async () => {
    asMeta = { ...CIMD, ...signInAt(CLERK_DEV) };
    clientDoc = { status: 200, body: { client_id: `${LOCAL}/oauth/cli-client.json` } };
    prm.body = { resource: `${LOCAL}/api/mcp` };

    expect((await oauthLogin(LOCAL)).client_id).toBe("client_marker");
  });

  it("F2: answers 400 to a missing or wrong state and keeps waiting for the real reply", async () => {
    asMeta = CIMD;
    browser.reply = ["none"];
    const result = outcome(oauthLogin(BASE));
    await browserOpened();

    const { origin } = new URL(callbackUrl({}));
    const statuses = [];
    for (const query of ["", "?code=stray", "?state=", "?state=x&code=stray", "?state=x&error=access_denied"]) {
      statuses.push(await realFetch(`${origin}/callback${query}`).then((r) => r.status, () => "refused"));
    }
    await realFetch(callbackUrl({ code: "code_marker" })).catch(() => {});

    expect(await result).toBe("signed in");
    expect(statuses).toEqual([400, 400, 400, 400, 400]);
    expect(tokenRequests().map((t) => t.get("code"))).toEqual(["code_marker"]);
  });

  it("F3: answers 400 to a malformed request instead of crashing", async () => {
    asMeta = CIMD;
    browser.reply = ["none"];
    const result = outcome(oauthLogin(BASE));
    await browserOpened();

    expect(await statusOf("//")).toBe(400);
    expect(await statusOf("http://[")).toBe(400);

    await realFetch(callbackUrl({ code: "code_marker" }));
    expect(await result).toBe("signed in");
  });

  /** The first exchange waits for release(); a second one is refused at once. */
  function holdFirstExchange(): () => void {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    tokenReply = async (n) => {
      if (n > 1) return json(400, { error: "invalid_grant" });
      await held;
      return json(200, { access_token: "access_marker", expires_in: 60 });
    };
    return () => release();
  }

  it("F4: stops listening after the real reply, so a repeat cannot fail the login", async () => {
    asMeta = CIMD;
    browser.reply = ["none"];
    const release = holdFirstExchange();
    const result = outcome(oauthLogin(BASE));
    await browserOpened();

    const first = realFetch(callbackUrl({ code: "code_marker" })).then((r) => r.text());
    await vi.waitFor(() => expect(tokenRequests()).toHaveLength(1), { timeout: 30_000 });
    const repeat = await realFetch(callbackUrl({ code: "code_marker" })).then((r) => r.status, () => "refused");
    release();

    expect(await result).toBe("signed in");
    expect(repeat).toBe("refused");
    expect(await first).toContain("Logged in!");
    expect(tokenRequests()).toHaveLength(1);
  });

  it("F4: ignores a repeat sent on the same connection", async () => {
    asMeta = CIMD;
    browser.reply = ["none"];
    const release = holdFirstExchange();
    const result = outcome(oauthLogin(BASE));
    await browserOpened();

    const u = new URL(callbackUrl({ code: "code_marker" }));
    const request = `GET ${u.pathname}${u.search} HTTP/1.1\r\nHost: ${u.host}\r\n\r\n`;
    const socket = connect(Number(u.port), "127.0.0.1", () => socket.write(request + request));
    socket.on("error", () => {});
    socket.resume();
    await vi.waitFor(() => expect(tokenRequests().length).toBeGreaterThan(0), { timeout: 30_000 });
    release();

    expect(await result).toBe("signed in");
    expect(tokenRequests()).toHaveLength(1);
    socket.destroy();
  });

  it("F4: a repeat of the refused-scopes reply cannot fail the retry", async () => {
    asMeta = CIMD;
    browser.reply = ["none", "none"];
    const result = outcome(oauthLogin(BASE));
    await browserOpened();
    await realFetch(callbackUrl({ error: "invalid_scope" }));
    await browserOpened(2);

    const repeat = await realFetch(callbackUrl({ error: "invalid_scope" })).then((r) => r.status);
    await realFetch(callbackUrl({ code: "code_marker" }, 1)).catch(() => {});

    expect(await result).toBe("signed in");
    expect(repeat).toBe(400);
  });

  // Each answers for the document the way a real failing server would.
  const FAILURES: Array<[string, RequestListener]> = [
    ["answers 500", (_req, res) => void res.writeHead(500).end()],
    ["never answers", () => {}],
    ["stops halfway", (_req, res) => void res.writeHead(200).write('{"client_id":')],
    ["drops the connection", (req) => void req.socket.destroy()],
  ];

  it.each(FAILURES)("F5: registers when the document server %s", async (_label, handler) => {
    asMeta = CIMD;
    clientDocServer = await serve(handler);

    expect((await oauthLogin(BASE, 100)).client_id).toBe("client_marker");
  });

  it.each(FAILURES)("F5: says the file could not be read when the document server %s", async (_label, handler) => {
    asMeta = NO_DCR;
    clientDocServer = await serve(handler);

    const message = await outcome(oauthLogin(BASE, 100));

    expect(message).toMatch(/sign-in file could not be read.*[Tt]ry again.*--token/);
    expect(message).not.toContain("does not offer");
    expect(browser.urls).toEqual([]);
  });
});
