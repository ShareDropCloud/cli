// #490: every API request names the CLI version, a 426 becomes a clear error,
// and a CLI that is behind says so on stderr at most once a day.

import { accessSync, chmodSync, constants, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import Conf from "conf";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SharedropApiClient, SharedropApiError } from "../src/client/api-client.js";
import { noteLatestVersion } from "../src/client/version.js";
import { handleError } from "../src/output/errors.js";
import { printUpgradeNotice } from "../src/output/upgrade-notice.js";

const DAY = 24 * 60 * 60 * 1000;
const COMMAND = "npm i -g @sharedrop/cli@latest";
const client = () => new SharedropApiClient({ apiKey: "sd_test", baseUrl: "https://app.example.com" });

let errors: string[];
let stdout: ReturnType<typeof vi.spyOn>;
let ttyBefore: PropertyDescriptor | undefined;
let stdoutTtyBefore: PropertyDescriptor | undefined;
const setTTY = (value: boolean, stream: NodeJS.WriteStream = process.stderr) =>
  Object.defineProperty(stream, "isTTY", { value, configurable: true });

beforeEach(() => {
  vi.stubGlobal("__CLI_VERSION__", "1.16.2");
  // test/setup.ts already moved the config folder to a temp folder.
  rmSync(noticeFile(), { force: true, recursive: true });
  errors = [];
  vi.spyOn(console, "error").mockImplementation((line) => void errors.push(String(line)));
  stdout = vi.spyOn(console, "log").mockImplementation(() => {});
  ttyBefore = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
  setTTY(true);
  stdoutTtyBefore = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  setTTY(true, process.stdout);
  noteLatestVersion(null);
});

afterEach(() => {
  if (ttyBefore) Object.defineProperty(process.stderr, "isTTY", ttyBefore);
  else delete (process.stderr as { isTTY?: boolean }).isTTY;
  if (stdoutTtyBefore) Object.defineProperty(process.stdout, "isTTY", stdoutTtyBefore);
  else delete (process.stdout as { isTTY?: boolean }).isTTY;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** The folder that holds the login file, with the notice's own file in it. */
function noticeFile(): string {
  return join(dirname(new Conf({ projectName: "sharedrop" }).path), "upgrade-notice.json");
}

function stubFetch(reply: () => Response) {
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => reply());
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("every API request", () => {
  // Not requests to the API: byte uploads to a signed address, and helpers.
  const NOT_API = ["constructor", "streamUpload", "putArchivePart", "throwFlatUploadError", "throwArchiveError"];
  const methods = Object.getOwnPropertyNames(SharedropApiClient.prototype).filter(
    (name) => !NOT_API.includes(name),
  );

  it.each(methods)("%s sends the version, and a 426 is an upgrade error", async (name) => {
    const fetchMock = stubFetch(() =>
      Response.json({ error: { code: "OTHER", message: "Upgrade with: run-this-instead" } }, { status: 426 }),
    );
    const api = client() as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    await expect(api[name]("x", {})).rejects.toMatchObject({
      code: "CLI_UPGRADE_REQUIRED",
      status: 426,
      // The CLI's own text, never the server's.
      message: `This version of the sharedrop CLI is too old. Upgrade with: ${COMMAND}`,
    });
    const headers = new Headers(fetchMock.mock.calls[0][1]?.headers);
    expect(headers.get("x-sharedrop-cli")).toBe("1.16.2");
    expect(headers.get("authorization")).toBe("Bearer sd_test");
  });
});

describe("the 426 error", () => {
  it("names the upgrade command when the reply cannot be read", async () => {
    stubFetch(() => new Response("<html>", { status: 426 }));
    await expect(client().getMe()).rejects.toThrow(COMMAND);
  });

  it("is printed without control codes", () => {
    vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("exit");
    }) as never);
    const tty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
    try {
      const error = new SharedropApiError("CLI_UPGRADE_REQUIRED", `Old\x1b[2J\x07 ${COMMAND}`, 426);
      expect(() => handleError(error, {})).toThrow("exit");
    } finally {
      if (tty) Object.defineProperty(process.stdout, "isTTY", tty);
      else delete (process.stdout as { isTTY?: boolean }).isTTY;
    }
    expect(errors.join("\n")).toContain(`Old[2J ${COMMAND}`);
  });
});

describe("the upgrade notice", () => {
  it("comes from the reply header and goes to stderr as one line", async () => {
    stubFetch(() => Response.json({ data: {} }, { headers: { "x-sharedrop-cli-latest": "1.17.0" } }));
    await client().getMe();
    printUpgradeNotice({});
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("1.17.0");
    expect(errors[0]).toContain(COMMAND);
    expect(errors[0]).not.toContain("\n");
    expect(stdout).not.toHaveBeenCalled();
  });

  it("is shown at most once a day", () => {
    noteLatestVersion("1.17.0");
    printUpgradeNotice({}, 10 * DAY);
    printUpgradeNotice({}, 11 * DAY - 1);
    expect(errors).toHaveLength(1);
    printUpgradeNotice({}, 11 * DAY);
    expect(errors).toHaveLength(2);
  });

  it("keeps its date beside the login file, not in it", () => {
    noteLatestVersion("1.17.0");
    printUpgradeNotice({});
    expect(readdirSync(dirname(noticeFile()))).toContain("upgrade-notice.json");
  });

  it("is silent when the CLI is current, newer, or the server names no version", () => {
    for (const latest of ["1.16.2", "1.16.1", "1.9.9", null, "", "soon", "9.9.9\x1b[2J"]) {
      noteLatestVersion(latest);
      printUpgradeNotice({ verbose: true });
    }
    expect(errors).toEqual([]);
  });

  it("is silent when stderr is not a terminal, unless --verbose", () => {
    setTTY(false);
    noteLatestVersion("1.17.0");
    printUpgradeNotice({});
    expect(errors).toEqual([]);
    printUpgradeNotice({ verbose: true });
    expect(errors).toHaveLength(1);
  });

  it("is silent with --json or a piped stdout, even with --verbose", () => {
    noteLatestVersion("1.17.0");
    printUpgradeNotice({ json: true });
    printUpgradeNotice({ json: true, verbose: true });
    setTTY(false, process.stdout);
    printUpgradeNotice({});
    printUpgradeNotice({ verbose: true });
    expect(errors).toEqual([]);
  });

  it("never fails a command when the config folder cannot be written", () => {
    // A folder where the file belongs: it can be neither read nor replaced.
    mkdirSync(noticeFile(), { recursive: true });
    noteLatestVersion("1.17.0");
    expect(() => printUpgradeNotice({})).not.toThrow();
    // Silent, because "once a day" could not be kept.
    expect(errors).toEqual([]);
  });

  it("does not wait when the config folder refuses writes", (ctx) => {
    const folder = dirname(noticeFile());
    mkdirSync(folder, { recursive: true });
    chmodSync(folder, 0o555);
    try {
      let writable = true;
      try {
        accessSync(folder, constants.W_OK);
      } catch {
        writable = false;
      }
      ctx.skip(writable, "chmod has no effect here (Windows or root)");
      noteLatestVersion("1.17.0");
      const start = performance.now();
      printUpgradeNotice({});
      expect(performance.now() - start).toBeLessThan(200);
      expect(errors).toEqual([]);
    } finally {
      chmodSync(folder, 0o755);
    }
  });
});
