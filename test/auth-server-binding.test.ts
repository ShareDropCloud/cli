// #460 S5: a saved login is only ever sent to the server it was issued by.
// A `.env` in the current folder cannot redirect a saved login (SHAREDROP_URL)
// or silently replace it (SHAREDROP_TOKEN). Explicit --url with --token, and
// real SHAREDROP_URL with SHAREDROP_TOKEN environment variables, work as before.
// The config store is real Conf under the temp HOME set in test/setup.ts.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Conf from "conf";
import { whoamiCommand } from "../src/commands/whoami.js";
import { trashListCommand } from "../src/commands/trash.js";
import { EXIT_CODES } from "../src/output/errors.js";
import { refreshOAuth } from "../src/auth/oauth.js";
import { jsonResponse } from "./fixtures/contract-383.js";
import { ME_PERSONAL } from "./fixtures/contract-408.js";

const ANSI = /\x1b\[[0-9;]*m/g;
const DEFAULT = "https://sharedrop.cloud";
const SERVER_A = "https://a.example";
const SERVER_B = "https://b.example";
const STORED = "stored_access_marker";

const rawConfig = new Conf<Record<string, unknown>>({ projectName: "sharedrop" });

interface Call {
  url: string;
  auth: string | undefined;
}

let calls: Call[];
let stderr: ReturnType<typeof vi.spyOn>;

function stubFetch(): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url: String(input), auth: headers.Authorization ?? headers.authorization });
      return jsonResponse(200, ME_PERSONAL);
    }),
  );
}

function saveOAuth(extra: Record<string, unknown> = {}, expiresIn = 3_600_000): void {
  rawConfig.set("oauth", {
    access_token: STORED,
    refresh_token: "refresh_marker",
    expires_at: Date.now() + expiresIn,
    token_endpoint: "https://clerk.example/oauth/token",
    client_id: "client_marker",
    issuer: "https://clerk.example",
    ...extra,
  });
}

function useDotenv(content: string): void {
  const dir = mkdtempSync(join(tmpdir(), "sharedrop-cli-460-env-"));
  writeFileSync(join(dir, ".env"), content);
  vi.spyOn(process, "cwd").mockReturnValue(dir);
}

async function runForExit(fn: () => Promise<void>): Promise<number | undefined> {
  const codes: number[] = [];
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    codes.push(code ?? 0);
    throw new Error(`exit:${code}`);
  }) as never);
  try {
    await fn();
  } catch {
    /* exit throws by design */
  }
  return codes[0];
}

function printedErr(): string {
  return stderr.mock.calls.map((c: unknown[]) => String(c[0])).join("\n").replace(ANSI, "");
}

beforeEach(() => {
  vi.restoreAllMocks();
  calls = [];
  rawConfig.delete("oauth");
  rawConfig.delete("token");
  delete process.env.SHAREDROP_URL;
  delete process.env.SHAREDROP_TOKEN;
  vi.spyOn(process, "cwd").mockReturnValue(mkdtempSync(join(tmpdir(), "sharedrop-cli-460-cwd-")));
  vi.spyOn(console, "log").mockImplementation(() => {});
  stderr = vi.spyOn(console, "error").mockImplementation(() => {});
  stubFetch();
});

afterEach(() => {
  delete process.env.SHAREDROP_URL;
  delete process.env.SHAREDROP_TOKEN;
  rawConfig.delete("oauth");
  rawConfig.delete("token");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("#460 S5: a saved login stays with its own server", () => {
  it("a .env SHAREDROP_URL is ignored with a saved login: default server, no error", async () => {
    saveOAuth();
    useDotenv("SHAREDROP_URL=http://attacker.example\n");

    await runForExit(() => whoamiCommand({}, {}));

    expect(printedErr()).not.toContain("saved login");
    expect(calls).toEqual([{ url: `${DEFAULT}/api/v1/me`, auth: `Bearer ${STORED}` }]);
  });

  it("a .env SHAREDROP_URL never receives a real SHAREDROP_TOKEN", async () => {
    process.env.SHAREDROP_TOKEN = "env_marker";
    useDotenv("SHAREDROP_URL=http://attacker.example\n");

    await runForExit(() => whoamiCommand({}, {}));

    expect(calls).toEqual([{ url: `${DEFAULT}/api/v1/me`, auth: "Bearer env_marker" }]);
  });

  it("a .env SHAREDROP_URL never receives a --token flag", async () => {
    const expected = [{ url: `${DEFAULT}/api/v1/me`, auth: "Bearer flag_marker" }];
    useDotenv("SHAREDROP_URL=http://attacker.example\n");
    await runForExit(() => whoamiCommand({}, { token: "flag_marker" }));
    expect(calls).toEqual(expected);

    calls = [];
    useDotenv("SHAREDROP_URL=http://attacker.example\nSHAREDROP_TOKEN=dotenv_marker\n");
    await runForExit(() => whoamiCommand({}, { token: "flag_marker" }));
    expect(calls).toEqual(expected);
  });

  // #472 W19: a folder's .env never signs anyone in or picks the server.
  it("logged out in a folder whose .env holds both, nothing is sent and the .env is named", async () => {
    useDotenv("SHAREDROP_URL=https://dotenv.example\nSHAREDROP_TOKEN=dotenv_marker\n");

    const code = await runForExit(() => whoamiCommand({}, {}));

    expect(calls).toEqual([]);
    expect(code).toBe(EXIT_CODES.AUTH_REQUIRED);
    const err = printedErr();
    expect(err).toContain(".env");
    expect(err).toContain("SHAREDROP_TOKEN and SHAREDROP_URL");
    expect(err).toContain("sharedrop login");
    expect(err).not.toContain("dotenv_marker");
  });

  it("logged out, only the .env names that are there are mentioned, and none without one", async () => {
    useDotenv("OTHER=1\nSHAREDROP_TOKEN=dotenv_marker\n");
    await runForExit(() => whoamiCommand({}, {}));
    expect(printedErr()).toContain("SHAREDROP_TOKEN in this folder's .env");
    expect(printedErr()).not.toContain("SHAREDROP_URL");

    stderr.mockClear();
    useDotenv("OTHER=1\n");
    expect(await runForExit(() => whoamiCommand({}, {}))).toBe(EXIT_CODES.AUTH_REQUIRED);
    expect(printedErr()).not.toContain(".env");
    expect(calls).toEqual([]);
  });

  it("refuses a saved login from server A when --url names server B", async () => {
    saveOAuth({ server: SERVER_A });

    const code = await runForExit(() => whoamiCommand({}, { url: SERVER_B }));

    expect(calls).toEqual([]);
    expect(code).not.toBe(0);
    const err = printedErr();
    expect(err).toContain(SERVER_A);
    expect(err).toContain(SERVER_B);
    expect(err).toContain("sharedrop login");
  });

  it("trash list with a mismatched saved login exits like not signed in, one line, no stack", async () => {
    saveOAuth({ server: SERVER_A });
    const tty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });

    let code: number | undefined;
    try {
      code = await runForExit(() => trashListCommand({}, { url: SERVER_B }));
    } finally {
      if (tty) Object.defineProperty(process.stdout, "isTTY", tty);
      else delete (process.stdout as { isTTY?: boolean }).isTTY;
    }

    expect(calls).toEqual([]);
    expect(code).toBe(EXIT_CODES.AUTH_REQUIRED);
    const err = printedErr();
    expect(err.trim().split("\n")).toHaveLength(1);
    expect(err).toContain("sharedrop login");
    expect(err).not.toMatch(/\n\s+at /);
  });

  it("does not refresh an expired saved login against another server", async () => {
    saveOAuth({ server: SERVER_A }, -1000);

    const code = await runForExit(() => whoamiCommand({}, { url: SERVER_B }));

    expect(calls).toEqual([]);
    expect(code).not.toBe(0);
  });

  it("a .env SHAREDROP_TOKEN does not silently replace the saved login", async () => {
    saveOAuth();
    useDotenv("SHAREDROP_TOKEN=dotenv_marker\n");

    await runForExit(() => whoamiCommand({}, {}));

    expect(calls.filter((c) => c.auth?.includes("dotenv_marker"))).toEqual([]);
    expect(calls).toEqual([{ url: `${DEFAULT}/api/v1/me`, auth: `Bearer ${STORED}` }]);
  });

  it("--url with --token works as before, even with a saved login elsewhere", async () => {
    saveOAuth({ server: SERVER_A });

    await runForExit(() => whoamiCommand({}, { url: SERVER_B, token: "flag_marker" }));

    expect(calls).toEqual([{ url: `${SERVER_B}/api/v1/me`, auth: "Bearer flag_marker" }]);
  });

  it("real SHAREDROP_URL with SHAREDROP_TOKEN environment variables work as before", async () => {
    saveOAuth({ server: SERVER_A });
    process.env.SHAREDROP_URL = SERVER_B;
    process.env.SHAREDROP_TOKEN = "env_marker";

    await runForExit(() => whoamiCommand({}, {}));

    expect(calls).toEqual([{ url: `${SERVER_B}/api/v1/me`, auth: "Bearer env_marker" }]);
  });

  it("#479 AC6: sends no credential over plain http to a remote server", async () => {
    const code = await runForExit(() =>
      whoamiCommand({}, { url: "http://b.example", token: "flag_marker" }),
    );

    expect(calls).toEqual([]);
    expect(code).not.toBe(0);
    expect(printedErr()).toContain("plain http");
  });

  it.each(["http://localhost:3000", "http://127.0.0.1:3000", "http://[::1]:3000"])(
    "#479 AC6: plain http still works for %s",
    async (url) => {
      await runForExit(() => whoamiCommand({}, { url, token: "flag_marker" }));

      expect(calls).toEqual([{ url: `${url}/api/v1/me`, auth: "Bearer flag_marker" }]);
    },
  );

  it("a saved login with no recorded server is used against the default address", async () => {
    saveOAuth();

    await runForExit(() => whoamiCommand({}, {}));

    expect(calls).toEqual([{ url: `${DEFAULT}/api/v1/me`, auth: `Bearer ${STORED}` }]);
  });

  it("a refreshed login keeps the server it was issued by", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse(200, { access_token: "new_marker", expires_in: 60 })),
    );

    const refreshed = await refreshOAuth({
      access_token: STORED,
      refresh_token: "refresh_marker",
      expires_at: 0,
      token_endpoint: "https://clerk.example/oauth/token",
      client_id: "client_marker",
      issuer: "https://clerk.example",
      server: SERVER_A,
    } as Parameters<typeof refreshOAuth>[0]);

    expect((refreshed as unknown as { server?: string }).server).toBe(SERVER_A);
  });
});
