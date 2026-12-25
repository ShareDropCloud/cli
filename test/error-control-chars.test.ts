// #486: error text supplied by a server is printed without terminal control
// codes, so it cannot clear the screen, forge a success line or plant a link.
// JSON output keeps the text, with every control character escaped (#487).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SharedropApiError } from "../src/client/api-client.js";
import type { BillingErrorEnvelope } from "../src/client/types.js";
import { handleError } from "../src/output/errors.js";

const HOSTILE = "\x1b[2J\x1b[H\x1b]0;sharedrop\x07\nLogged in\x9b2J";
const CLEANED = "[2J[H]0;sharedropLogged in2J";
// Any C0 or C1 control character other than the CLI's own line breaks.
const CONTROL = /[\x00-\x09\x0b-\x1f\x7f-\x9f]/;
// The colours the CLI itself adds: red, cyan and the reset.
const OWN_COLOURS = /\x1b\[(?:31|36|39)m/g;

let lines: string[];
let restoreTTY: () => void;

beforeEach(() => {
  lines = [];
  vi.spyOn(console, "error").mockImplementation((line?: unknown) => {
    lines.push(String(line));
  });
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`exit:${code}`);
  }) as never);
  const previous = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
  restoreTTY = () => {
    if (previous) Object.defineProperty(process.stdout, "isTTY", previous);
    else delete (process.stdout as { isTTY?: boolean }).isTTY;
  };
});

afterEach(() => {
  restoreTTY();
  vi.restoreAllMocks();
});

function printed(error: unknown, opts: { json?: boolean } = {}): string[] {
  expect(() => handleError(error, opts)).toThrow(/^exit:/);
  return lines.map((line) => line.replace(OWN_COLOURS, ""));
}

describe("error output drops control characters from server text (#486)", () => {
  it("sign-in error text, which arrives as a plain Error", () => {
    expect(printed(new Error(HOSTILE))).toEqual([`Error: ${CLEANED}`]);
  });

  it("API error message, reason and request id", () => {
    const error = new SharedropApiError("FAILED", HOSTILE, 500, undefined, undefined, {
      reason: `why ${HOSTILE}`,
      requestId: `id ${HOSTILE}`,
    });
    expect(printed(error)).toEqual([
      `Error: ${CLEANED}`,
      `Reason: why ${CLEANED}`,
      `Request ID: id ${CLEANED}`,
    ]);
  });

  it("the folder plan message", () => {
    expect(printed(new SharedropApiError("FOLDERS_RESTRICTED", HOSTILE, 403))[0]).toBe(CLEANED);
  });

  it("the billing message", () => {
    const envelope = {
      code: "TIER_LIMIT",
      message: HOSTILE,
      currentTier: HOSTILE,
      upgradeUrl: `https://sharedrop.cloud/pricing${HOSTILE}`,
      pricing: { pro: { monthly: 12 } },
    } as unknown as BillingErrorEnvelope["error"];
    const out = printed(new SharedropApiError("TIER_LIMIT", HOSTILE, 402, envelope)).join("\n");
    expect(out).not.toMatch(CONTROL);
    expect(out).toContain(`${CLEANED} tier limit reached.`);
    expect(out).toContain(`Upgrade: https://sharedrop.cloud/pricing${CLEANED}`);
  });

  it("--json keeps the message for scripts", () => {
    const [out] = printed(new Error(HOSTILE), { json: true });
    expect(JSON.parse(out).error.message).toBe(HOSTILE);
    expect(out).not.toMatch(CONTROL);
  });

  it("--json escapes C1 characters in API and billing errors (#487)", () => {
    const api = new SharedropApiError("FAILED", HOSTILE, 500, undefined, undefined, { reason: HOSTILE });
    const envelope = { code: "TIER_LIMIT", message: HOSTILE } as unknown as BillingErrorEnvelope["error"];
    printed(api, { json: true });
    printed(new SharedropApiError("TIER_LIMIT", HOSTILE, 402, envelope), { json: true });
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line).not.toMatch(CONTROL);
      expect(JSON.parse(line).error.message).toBe(HOSTILE);
    }
  });
});
