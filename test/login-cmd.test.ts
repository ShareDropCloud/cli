// #480: `sharedrop login` reads the code from the terminal, saves the login, and
// ends cleanly when the person cancels. oauthLogin is a stand-in that asks for
// the code the way the real one does.
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  oauthLogin: vi.fn(),
  storeOAuth: vi.fn(),
  clearToken: vi.fn(),
  spinner: { start: vi.fn(), stop: vi.fn(), succeed: vi.fn(), fail: vi.fn() },
}));

vi.mock("ora", () => ({ default: () => mocks.spinner }));
vi.mock("../src/auth/oauth.js", () => ({ oauthLogin: mocks.oauthLogin }));
vi.mock("../src/auth/store.js", () => ({ storeOAuth: mocks.storeOAuth, clearToken: mocks.clearToken }));
vi.mock("../src/auth/resolve.js", () => ({ resolveBaseUrl: () => "https://server.example" }));

import { loginCommand } from "../src/commands/login.js";
import { EXIT_CODES } from "../src/output/errors.js";

const real = {
  stdin: Object.getOwnPropertyDescriptor(process, "stdin")!,
  isTTY: Object.getOwnPropertyDescriptor(process.stdout, "isTTY"),
};
let typed: PassThrough;
let screen: string;
let exits: number[];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.spinner.start.mockReturnValue(mocks.spinner);
  typed = Object.assign(new PassThrough(), { isTTY: true });
  Object.defineProperty(process, "stdin", { configurable: true, value: typed });
  Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
  screen = "";
  vi.spyOn(process.stdout, "write").mockImplementation((text) => {
    screen += String(text);
    return true;
  });
  vi.spyOn(console, "error").mockImplementation((text) => {
    screen += String(text);
  });
  exits = [];
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    exits.push(code ?? 0);
    throw new Error(`exit:${code}`);
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  Object.defineProperty(process, "stdin", real.stdin);
  if (real.isTTY) Object.defineProperty(process.stdout, "isTTY", real.isTTY);
  else delete (process.stdout as { isTTY?: boolean }).isTTY;
});

describe("sharedrop login (#480)", () => {
  it("hands over each pasted line, with the spinner stopped while it waits", async () => {
    const answers: Array<string | null> = [];
    mocks.oauthLogin.mockImplementation(async (_url: string, ask: (message: string) => Promise<string | null>) => {
      for (const line of ["first#line", "a#b#c"]) {
        const stops = mocks.spinner.stop.mock.calls.length;
        const answer = ask("Paste it here: ");
        expect(mocks.spinner.stop.mock.calls.length).toBe(stops + 1);
        typed.write(`${line}\n`);
        answers.push(await answer);
      }
      return { access_token: "access_marker" };
    });

    await loginCommand({}).catch(() => {});

    expect(answers).toEqual(["first#line", "a#b#c"]);
    expect(screen).toContain("Paste it here: ");
    expect(mocks.storeOAuth).toHaveBeenCalledWith({ access_token: "access_marker" });
    expect(exits[0]).toBe(0);
  });

  it("opens no browser when input is not a terminal, and says to use an API key", async () => {
    Object.assign(typed, { isTTY: undefined });

    await loginCommand({}).catch(() => {});

    expect(mocks.oauthLogin).not.toHaveBeenCalled();
    expect(exits[0]).toBe(EXIT_CODES.AUTH_REQUIRED);
    expect(exits[0]).not.toBe(0);
    expect(screen).toMatch(/Other commands take --token or SHAREDROP_TOKEN.*login itself does not/);
  });

  it("treats a closed terminal as cancelled and saves nothing", async () => {
    let answer: string | null | undefined;
    mocks.oauthLogin.mockImplementation(async (_url: string, ask: (message: string) => Promise<string | null>) => {
      const pending = ask("Paste it here: ");
      typed.end();
      answer = await pending;
      throw new Error("Login cancelled.");
    });

    await loginCommand({}).catch(() => {});

    expect(answer).toBeNull();
    expect(mocks.storeOAuth).not.toHaveBeenCalled();
    expect(exits[0]).toBe(1);
    expect(screen).toContain("Login cancelled.");
  });
});
