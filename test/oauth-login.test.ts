// #461 M4: `sharedrop login` asks for the ShareDrop page scopes and binds its
// token to this server. It reads the server's protected-resource metadata and
// sends `resource=<that value>` on the authorize, token and refresh requests,
// falling back to `<origin>/api/mcp`. A server that refuses to register the page
// scopes gets one retry without them. #480: the browser ends on the server's own
// page, which shows a code the person pastes back; nothing listens on a local
// port. Fake server: fetch is stubbed for the server and Clerk endpoints, and
// the stubbed person pastes what that page would show for the opened address.

import { createServer as createHttpServer, type RequestListener, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const browser = vi.hoisted(() => ({ urls: [] as string[] }));

vi.mock("open", () => ({
  default: vi.fn(async (url: string) => {
    browser.urls.push(url);
    return {} as never;
  }),
}));

import { CLI_CODE_PATH, oauthLogin, refreshOAuth } from "../src/auth/oauth.js";

const realFetch = globalThis.fetch;
const BASE = "https://server.example";
const RESOURCE = "https://server.example/api/mcp";
const PAGE_SCOPES = "profile email offline_access pages:read pages:write";
const BASE_SCOPES = "profile email offline_access";
const CLIENT_DOC = "https://server.example/oauth/cli-client.json";
const CODE_PAGE = "https://server.example/oauth/cli-code";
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
let notices: string[];
// #480: what the person pastes at each prompt; once empty, the right code.
let pastes: Array<string | null | (() => string)>;
let prompts: string[];
// #480: codes the sign-in service refuses, and the error it gives for them.
let refusedCodes: { codes: string[]; error: string };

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
        if (refusedCodes.codes.includes(new URLSearchParams(body).get("code") ?? "")) {
          return json(400, { error: refusedCodes.error, error_description: "refused_marker" });
        }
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

const authorizeParams = () => new URL(browser.urls[0]).searchParams;
/** What the code page shows for the opened address, with any part replaced. */
const shownCode = (parts: { code?: string; state?: string; host?: string } = {}) =>
  [
    parts.code ?? "code_marker",
    parts.state ?? authorizeParams().get("state")!,
    parts.host ?? new URL(browser.urls[0]).host,
  ]
    .map(encodeURIComponent)
    .join("#");
async function paste(message: string): Promise<string | null> {
  prompts.push(message);
  const next = pastes.length > 0 ? pastes.shift()! : shownCode;
  return typeof next === "function" ? next() : next;
}
const login = (base: string, documentTimeoutMs?: number) => oauthLogin(base, paste, documentTimeoutMs);
const outcome = (result: Promise<unknown>) =>
  result.then(
    () => "signed in",
    (e: Error) => e.message,
  );
const tokenRequests = () =>
  requests.filter((r) => r.url === "https://clerk.server.example/oauth/token").map((r) => new URLSearchParams(r.body));
const registrations = () =>
  requests
    .filter((r) => r.url === "https://clerk.server.example/oauth/register")
    .map((r) => JSON.parse(r.body) as { scope?: string; redirect_uris?: string[] });

beforeEach(() => {
  vi.restoreAllMocks();
  browser.urls = [];
  requests = [];
  notices = [];
  pastes = [];
  prompts = [];
  refusedCodes = { codes: [], error: "invalid_grant" };
  registerRejectsPageScopes = false;
  asMeta = {};
  clientDoc = { status: 200, body: { client_id: CLIENT_DOC, redirect_uris: [CODE_PAGE] } };
  clientDocServer = null;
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
    const creds = await login(BASE);

    expect(authorizeParams().get("resource")).toBe(RESOURCE);
    expect(tokenRequests()).toHaveLength(1);
    expect(tokenRequests()[0].get("grant_type")).toBe("authorization_code");
    expect(tokenRequests()[0].get("resource")).toBe(RESOURCE);
    expect(creds.resource).toBe(RESOURCE);
    expect(creds.server).toBe(BASE);
  });

  it("asks for the page scopes at registration and authorize", async () => {
    await login(BASE);

    expect(registrations()).toHaveLength(1);
    expect(registrations()[0].scope).toBe(PAGE_SCOPES);
    expect(authorizeParams().get("scope")).toBe(PAGE_SCOPES);
    expect(notices).toEqual([]);
  });

  it("uses the resource the server publishes, not a guess", async () => {
    prm.body = { resource: "https://server.example/custom" };

    await login(BASE);

    expect(authorizeParams().get("resource")).toBe("https://server.example/custom");
    expect(tokenRequests()[0].get("resource")).toBe("https://server.example/custom");
  });

  it("falls back to <origin>/api/mcp when the metadata fetch fails", async () => {
    prm = { status: 404, body: {} };

    await login(`${BASE}/`);

    expect(authorizeParams().get("resource")).toBe(RESOURCE);
    expect(tokenRequests()[0].get("resource")).toBe(RESOURCE);
  });

  it("falls back to <origin>/api/mcp when the metadata has no resource", async () => {
    prm.body = { authorization_servers: ["https://clerk.server.example"] };

    await login(BASE);

    expect(authorizeParams().get("resource")).toBe(RESOURCE);
  });

  it("retries registration once without the page scopes or resource, with a one-line notice", async () => {
    registerRejectsPageScopes = true;

    const creds = await login(BASE);

    expect(registrations().map((r) => r.scope)).toEqual([PAGE_SCOPES, BASE_SCOPES]);
    expect(authorizeParams().get("scope")).toBe(BASE_SCOPES);
    // #461 R4: behaves as 1.14.0 did against an older server.
    expect(authorizeParams().has("resource")).toBe(false);
    expect(tokenRequests()[0].has("resource")).toBe(false);
    expect(creds.resource).toBeUndefined();
    expect(creds.access_token).toBe("access_marker");
    expect(notices).toHaveLength(1);
    expect(notices[0].split("\n")).toHaveLength(1);
    expect(notices[0]).toContain("page");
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
    });

    expect(tokenRequests()).toHaveLength(1);
    expect(tokenRequests()[0].get("grant_type")).toBe("refresh_token");
    expect(tokenRequests()[0].get("resource")).toBe(RESOURCE);
    expect(refreshed?.resource).toBe(RESOURCE);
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

describe("#480: the person pastes the code the server's page shows", () => {
  it("sends the browser back to the server's page, never to this computer", async () => {
    await login(BASE);

    expect(new URL(CODE_PAGE).pathname).toBe(CLI_CODE_PATH);
    expect(authorizeParams().get("redirect_uri")).toBe(CODE_PAGE);
    expect(registrations()[0].redirect_uris).toEqual([CODE_PAGE]);
    expect(tokenRequests()[0].get("redirect_uri")).toBe(CODE_PAGE);
    expect(browser.urls).toHaveLength(1);
    expect(browser.urls[0]).not.toMatch(/127\.0\.0\.1|localhost/);
  });

  it("listens on no port while it waits for the code", async () => {
    const listeners = () => process.getActiveResourcesInfo().filter((name) => name === "TCPServerWrap").length;
    const before = listeners();
    let waiting = -1;
    pastes = [
      () => {
        waiting = listeners();
        return shownCode();
      },
    ];

    await login(BASE);

    expect(waiting).toBe(before);
  });

  it("exchanges the pasted code, however it is spaced or encoded", async () => {
    pastes = [() => `  ${shownCode({ code: "a#b/c+d=" })}\n`];

    await login(BASE);

    expect(tokenRequests().map((t) => t.get("code"))).toEqual(["a#b/c+d="]);
  });

  it("AC1: asks again for text that is not this login's code, and sends none of it anywhere", async () => {
    pastes = [
      "",
      "stray_marker",
      "%E0%A4%A#x#y",
      () => shownCode({ code: "stray_marker", state: "another_login" }),
      () => `${shownCode({ code: "stray_marker" })}#extra`,
    ];

    expect((await login(BASE)).access_token).toBe("access_marker");

    expect(prompts).toHaveLength(6);
    expect(prompts[1]).toMatch(/not the code for this login/);
    expect(tokenRequests().map((t) => t.get("code"))).toEqual(["code_marker"]);
    expect(JSON.stringify(requests)).not.toContain("stray_marker");
  });

  it("asks again for a partly copied code, and sends it nowhere", async () => {
    pastes = [
      () => shownCode().replace(/#[^#]*$/, ""),
      () => shownCode({ host: "" }),
      () => shownCode().slice(0, -3),
    ];

    expect((await login(BASE)).access_token).toBe("access_marker");

    expect(prompts).toHaveLength(4);
    expect(prompts[1]).toMatch(/Copy the whole code/);
    expect(tokenRequests()).toHaveLength(1);
  });

  it("stops after asking again three times for a partly copied code, and does not blame --url", async () => {
    pastes = Array(4).fill(() => shownCode().slice(0, -3));

    const message = await outcome(login(BASE));

    expect(message).toMatch(/not complete.*sharedrop login/);
    expect(message).not.toContain("--url");
    expect(prompts).toHaveLength(4);
    expect(tokenRequests()).toEqual([]);
  });

  it.each(["invalid_grant", "invalid_request"])("asks again when the server answers %s to a code", async (error) => {
    refusedCodes = { codes: ["ode_marker"], error };
    pastes = [() => shownCode({ code: "ode_marker" })];

    expect((await login(BASE)).access_token).toBe("access_marker");

    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toMatch(/Copy the whole code/);
    expect(tokenRequests().map((t) => t.get("code"))).toEqual(["ode_marker", "code_marker"]);
    // The same login: a new one would need a new approval.
    expect(new Set(tokenRequests().map((t) => t.get("code_verifier"))).size).toBe(1);
    expect(browser.urls).toHaveLength(1);
  });

  it("stops with the server's reason after asking again three times for a refused code", async () => {
    refusedCodes.codes = ["code_marker"];

    expect(await outcome(login(BASE))).toBe("refused_marker");
    expect(prompts).toHaveLength(4);
    expect(tokenRequests()).toHaveLength(4);
  });

  it("does not ask again when the server refuses the login for another reason", async () => {
    refusedCodes = { codes: ["code_marker"], error: "invalid_client" };

    expect(await outcome(login(BASE))).toBe("refused_marker");
    expect(prompts).toHaveLength(1);
  });

  it("never prints the code", async () => {
    const printed: unknown[] = [];
    for (const method of ["log", "info", "warn", "error"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void printed.push(...args));
    }
    pastes = [() => shownCode({ state: "another_login" })];

    await login(BASE);

    expect(JSON.stringify([printed, prompts])).not.toContain("code_marker");
  });

  it("stops when the person cancels", async () => {
    pastes = [null];

    expect(await outcome(login(BASE))).toBe("Login cancelled. Run `sharedrop login` to try again.");
    expect(tokenRequests()).toEqual([]);
  });
});

describe("#476: CLI login uses the client metadata document the server publishes", () => {
  const CIMD = { client_id_metadata_document_supported: true };

  it("C1: signs in with the document address and never registers", async () => {
    asMeta = CIMD;

    const creds = await login(BASE);

    expect(registrations()).toEqual([]);
    expect(creds.client_id).toBe(CLIENT_DOC);
    expect(authorizeParams().get("client_id")).toBe(CLIENT_DOC);
    expect(authorizeParams().get("redirect_uri")).toBe(CODE_PAGE);
    expect(authorizeParams().get("scope")).toBe(PAGE_SCOPES);
    expect(authorizeParams().get("resource")).toBe(RESOURCE);
    expect(tokenRequests()[0].get("client_id")).toBe(CLIENT_DOC);
    expect(tokenRequests()[0].get("redirect_uri")).toBe(CODE_PAGE);
    expect(tokenRequests()[0].get("resource")).toBe(RESOURCE);
  });

  it("C1: signs in when the server has no registration endpoint at all", async () => {
    asMeta = { ...CIMD, registration_endpoint: undefined };

    expect((await login(BASE)).client_id).toBe(CLIENT_DOC);
  });

  it("C1: refresh of that login sends the document address and the resource", async () => {
    asMeta = CIMD;

    const refreshed = await refreshOAuth(await login(BASE));

    expect(tokenRequests()[1].get("grant_type")).toBe("refresh_token");
    expect(tokenRequests()[1].get("client_id")).toBe(CLIENT_DOC);
    expect(tokenRequests()[1].get("resource")).toBe(RESOURCE);
    expect(refreshed?.client_id).toBe(CLIENT_DOC);
  });

  it("C3: registers when the server does not list document support", async () => {
    const creds = await login(BASE);

    expect(registrations()).toHaveLength(1);
    expect(creds.client_id).toBe("client_marker");
    expect(requests.map((r) => r.url)).not.toContain(CLIENT_DOC);
  });

  // Clerk already lists support on servers that do not serve the document yet.
  it.each([
    ["is missing", { status: 404, body: {} }],
    ["has no https address", { status: 200, body: { client_id: "http://localhost:3000/oauth/cli-client.json" } }],
  ])("C3: registers when support is listed but the document %s", async (_label, doc) => {
    asMeta = CIMD;
    clientDoc = doc;

    const creds = await login(BASE);

    expect(registrations()).toHaveLength(1);
    expect(creds.client_id).toBe("client_marker");
  });

  it("C3: fails with a clear message when the server offers neither", async () => {
    asMeta = { registration_endpoint: undefined };

    await expect(login(BASE)).rejects.toThrow(/does not offer browser sign-in.*--token/);
    expect(browser.urls).toEqual([]);
  });

  it.each([
    ["lists only local ports", ["http://127.0.0.1:17633/callback"]],
    ["lists no callback", undefined],
  ])("#480: opens nothing when the server is older and its document %s", async (_label, redirect_uris) => {
    asMeta = CIMD;
    clientDoc.body = { client_id: CLIENT_DOC, redirect_uris };

    await expect(login(BASE)).rejects.toThrow(/does not support the browser sign-in.*--token/);
    expect(browser.urls).toEqual([]);
    expect(registrations()).toEqual([]);
  });
});

// Here BASE is a hostile server that someone was persuaded to name with --url.
describe("#479 AC6: a server cannot collect a login for the real ShareDrop account", () => {
  const REAL = REAL_CLERK;

  async function expectRefused(message: RegExp) {
    const result = await outcome(login(BASE));
    // The code from the approval page reached no one, this server included.
    expect(requests.filter((r) => r.body.includes("code_marker"))).toEqual([]);
    expect(result).toMatch(message);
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
    await expect(login("https://evil.cloud.")).rejects.toThrow(/do not belong to it/);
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
    await expect(login("https://old.sharedrop.cloud")).rejects.toThrow(/do not belong to it/);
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

  // The hostile server keeps every address its own and forwards the browser to
  // the real approval page, so the real code page shows a code for the real
  // account and names the real sign-in service in it.
  it.each([
    ["names another sign-in service", () => shownCode({ host: new URL(REAL).host }), /another sign-in service/, 1],
    // This may be a partly copied code, so the person is asked again first.
    ["names no sign-in service", () => shownCode({ host: "" }), /not complete/, 4],
    ["leaves the sign-in service out", () => shownCode().replace(/#[^#]*$/, ""), /not complete/, 4],
  ])("sends the code nowhere when it %s", async (_label, pasted, message, asked) => {
    pastes = Array(asked).fill(pasted);
    expect(await outcome(login(BASE))).toMatch(message);
    expect(prompts).toHaveLength(asked);
    expect(requests.filter((r) => r.body.includes("code_marker"))).toEqual([]);
  });

  // #487: every Clerk development app shares one suffix, so only the servers
  // known to use one may name it.
  it.each([
    "https://staging.sharedrop.cloud",
    "http://localhost:3000",
    "http://127.0.0.1:3000",
    "http://[::1]:3000",
    "https://app.localhost",
    "https://sharedrop.test",
  ])("signs in to %s through a Clerk development address (#487)", async (server) => {
    const served = globalThis.fetch;
    vi.stubGlobal("fetch", (input: string | URL, init?: RequestInit) =>
      served(String(input).replace(server, BASE), init),
    );
    asMeta = signInAt(CLERK_DEV);
    prm.body = { resource: `${server}/api/mcp` };
    expect((await login(server)).access_token).toBe("access_marker");
  });

  it.each([
    "https://sharedrop.cloud",
    BASE,
    "https://old.sharedrop.cloud",
    "https://a.staging.sharedrop.cloud",
    "https://staging.sharedrop.cloud.evil.example",
    "https://localhost.evil.example",
    "https://evillocalhost",
    "https://eviltest",
  ])("refuses a Clerk development address named by %s (#487)", async (server) => {
    vi.stubGlobal("fetch", async () => Response.json(signInAt(CLERK_DEV)));
    await expect(login(server)).rejects.toThrow(/sign-in addresses.*do not belong to it/);
    expect(browser.urls).toEqual([]);
  });

  it("still accepts a resource on another host of the same site", async () => {
    prm.body = { resource: "https://mcp.server.example/api/mcp" };
    expect((await login(BASE)).resource).toBe("https://mcp.server.example/api/mcp");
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
    expect(await login(server)).toMatchObject({ access_token: "access_marker", resource });
  });
});

describe("#479 AC6: only safe addresses are used", () => {
  it("refuses plain http for a remote server before sending anything", async () => {
    await expect(login("http://server.example")).rejects.toThrow(/plain http.*https:\/\//);
    expect(requests).toEqual([]);
    expect(browser.urls).toEqual([]);
  });

  it.each(["http://clerk.server.example/oauth/authorize", "smb://files.server.example/share", "file:///etc/hosts", "x"])(
    "never opens %s in the browser",
    async (address) => {
      asMeta = { ...signInAt("http://clerk.server.example"), authorization_endpoint: address };
      await expect(login(BASE)).rejects.toThrow(/approval address is not an https address/);
      expect(browser.urls).toEqual([]);
    },
  );
});

describe("#491 AC5: only a plain address reaches the system's browser opener", () => {
  const AUTHORIZE = "https://clerk.server.example/oauth/authorize";

  it.each([
    ["a command substitution", "/$(calc.exe)"],
    ["a dollar sign", "/$x"],
    ["brackets", "/(x)"],
    ["square brackets", "/[x]"],
    ["a single quote", "/a'b"],
    ["a semicolon", "/a;b"],
    ["a pipe", "/a|b"],
  ])("opens nothing and shows the address for %s", async (_label, added) => {
    asMeta = { authorization_endpoint: `${AUTHORIZE}${added}` };
    let shown = "";
    pastes = [
      () => {
        shown = prompts[0].split("\n").find((line) => line.startsWith("https://")) ?? "";
        return shownCode({ state: new URL(shown).searchParams.get("state")!, host: "clerk.server.example" });
      },
    ];

    expect((await login(BASE)).access_token).toBe("access_marker");

    expect(browser.urls).toEqual([]);
    expect(prompts[0]).toMatch(/^Your browser was not opened/);
    expect(shown.startsWith(new URL(`${AUTHORIZE}${added}`).href)).toBe(true);
    expect(new URL(shown).searchParams.get("redirect_uri")).toBe(CODE_PAGE);
  });

  it("checks what the server adds after the address too", async () => {
    prm.body = { resource: "https://server.example/$(calc.exe)'" };
    pastes = [null];

    // $ is encoded there, but brackets and quotes are not.
    await outcome(login(BASE));

    expect(browser.urls).toEqual([]);
    expect(prompts[0]).toMatch(/^Your browser was not opened/);
  });

  it.each([
    ["a space", "/a b", "/a%20b"],
    ["a double quote", '/a"b', "/a%22b"],
    ["a backtick", "/a`b", "/a%60b"],
    ["a control character", "/a\u001b[2Jb", null],
    ["a line break", "/a\nb", "/ab"],
  ])("never passes on %s as sent", async (_label, added, opened) => {
    asMeta = { authorization_endpoint: `${AUTHORIZE}${added}` };
    pastes = [null];

    await outcome(login(BASE));

    expect(browser.urls.map((url) => new URL(url).pathname)).toEqual(opened ? [`/oauth/authorize${opened}`] : []);
    expect(prompts[0].replaceAll("\n", "")).toMatch(/^[\x20-\x7e]*$/);
  });

  it("opens a normal address exactly as before, with the usual prompt", async () => {
    await login(BASE);

    const { searchParams } = new URL(browser.urls[0]);
    expect(browser.urls).toEqual([
      `${AUTHORIZE}?response_type=code&client_id=client_marker` +
        `&redirect_uri=${encodeURIComponent(CODE_PAGE)}&scope=${encodeURIComponent(PAGE_SCOPES)}` +
        `&resource=${encodeURIComponent(RESOURCE)}&code_challenge=${searchParams.get("code_challenge")}` +
        `&code_challenge_method=S256&state=${searchParams.get("state")}`,
    ]);
    expect(prompts).toEqual(["Approve access in your browser, then paste the code it shows here: "]);
  });
});

// Findings of the independent review of #476.
describe("#476 review: the login document holds up to bad input", { timeout: 60_000 }, () => {
  const CIMD = { client_id_metadata_document_supported: true };
  const NO_DCR = { ...CIMD, registration_endpoint: undefined };
  let httpServers: HttpServer[] = [];

  async function serve(handler: RequestListener): Promise<string> {
    const server = createHttpServer(handler);
    httpServers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  }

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
    clientDoc = { status: 200, body: { client_id: clientId, redirect_uris: [CODE_PAGE] } };

    const creds = await login(BASE);

    expect(creds.client_id).toBe("client_marker");
    expect(authorizeParams().get("client_id")).toBe("client_marker");
  });

  it("F1: opens no browser for another server's client id when there is no registration", async () => {
    asMeta = NO_DCR;
    clientDoc = { status: 200, body: { client_id: "https://sharedrop.example/oauth/cli-client.json" } };

    expect(await outcome(login(BASE))).toMatch(/does not offer browser sign-in.*--token/);
    expect(browser.urls).toEqual([]);
  });

  it("F1: does not follow a redirect to another origin for the document", async () => {
    asMeta = CIMD;
    let reached = 0;
    const other = await serve((_req, res) => {
      reached += 1;
      res.end(JSON.stringify({ client_id: CLIENT_DOC, redirect_uris: [CODE_PAGE] }));
    });
    clientDocServer = await serve((_req, res) => {
      res.writeHead(302, { Location: other });
      res.end();
    });

    expect((await login(BASE)).client_id).toBe("client_marker");
    expect(reached).toBe(0);
  });

  it("C3: registers on a local plain http server even when it serves its own document", async () => {
    asMeta = { ...CIMD, ...signInAt(CLERK_DEV) };
    clientDoc = { status: 200, body: { client_id: `${LOCAL}/oauth/cli-client.json` } };
    prm.body = { resource: `${LOCAL}/api/mcp` };

    expect((await login(LOCAL)).client_id).toBe("client_marker");
    expect(authorizeParams().get("redirect_uri")).toBe(`${LOCAL}/oauth/cli-code`);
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

    expect((await login(BASE, 100)).client_id).toBe("client_marker");
  });

  it.each(FAILURES)("F5: says the file could not be read when the document server %s", async (_label, handler) => {
    asMeta = NO_DCR;
    clientDocServer = await serve(handler);

    const message = await outcome(login(BASE, 100));

    expect(message).toMatch(/sign-in file could not be read.*[Tt]ry again.*--token/);
    expect(message).not.toContain("does not offer");
    expect(browser.urls).toEqual([]);
  });
});
