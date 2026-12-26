// #502, `sharedrop personal-link`: create one, create many from a file or stdin,
// list, update, revoke, opens. The server is a stand-in that answers with the
// shapes in the #502 API contract, wrapped in { data } like every v1 route.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

vi.mock("../src/auth/resolve.js", () => ({
  resolveAuth: vi.fn(async () => ({ token: "sd_test", source: "flag" })),
  resolveBaseUrl: vi.fn(() => "https://app.example.com"),
}));

import {
  parseLinkFile,
  personalLinkCreateCommand,
  personalLinkListCommand,
  personalLinkOpensCommand,
  personalLinkRevokeCommand,
  personalLinkUpdateCommand,
} from "../src/commands/personal-link.js";
import type { PersonalLink, PersonalLinkOpen } from "../src/client/types.js";
import { EXIT_CODES } from "../src/output/errors.js";
import { jsonResponse, routedFetch } from "./fixtures/contract-383.js";

const ANSI = /\x1b\[[0-9;]*m/g;
const BASE = "/api/v1/pages/abc123";

const LINK: PersonalLink = {
  id: "a0000000-0000-4000-8000-000000000001",
  label: "Dana at Acme",
  note: null,
  reference: "crm-42",
  url: "https://app.example.com/p/CODE1",
  status: "active",
  expires_at: null,
  revoked_at: null,
  created_at: "2026-12-26T01:00:00.000Z",
  open_count: 0,
  first_opened_at: null,
  last_opened_at: null,
};
const LINK_OPEN: PersonalLinkOpen = {
  id: "o1",
  opened_at: "2026-12-26T02:00:00.000Z",
  link: { id: LINK.id, label: LINK.label, reference: LINK.reference },
  visitor: { number: 3, visits: 2 },
  viewer: null,
  country: "AU",
  city: "Brisbane",
  device: "mobile",
  browser: "Safari",
  referrer_host: "mail.example.com",
};

let stdout: ReturnType<typeof vi.spyOn>;
let stderr: ReturnType<typeof vi.spyOn>;
let restoreTTY: (() => void) | undefined;
let dir: string;

function forceTTY(): void {
  const previous = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
  restoreTTY = () => {
    if (previous) Object.defineProperty(process.stdout, "isTTY", previous);
    else delete (process.stdout as { isTTY?: boolean }).isTTY;
  };
}
const printed = () =>
  stdout.mock.calls.map((c: unknown[]) => String(c[0])).join("\n").replace(ANSI, "");
const printedErr = () =>
  stderr.mock.calls.map((c: unknown[]) => String(c[0])).join("\n").replace(ANSI, "");

function stub(routes: Parameters<typeof routedFetch>[0]) {
  const routed = routedFetch(routes);
  vi.stubGlobal("fetch", vi.fn(routed.fn));
  return routed.calls;
}

async function runForExit(fn: () => Promise<void>): Promise<number | undefined> {
  const codes: number[] = [];
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    codes.push(code ?? 0);
    throw new Error("exit");
  }) as never);
  try {
    await fn();
  } catch {
    /* exit throws by design */
  }
  return codes[0];
}

beforeEach(() => {
  vi.restoreAllMocks();
  stdout = vi.spyOn(console, "log").mockImplementation(() => {});
  stderr = vi.spyOn(console, "error").mockImplementation(() => {});
  dir = mkdtempSync(join(tmpdir(), "sd-personal-link-"));
});
afterEach(() => {
  restoreTTY?.();
  restoreTTY = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

describe("personal-link create, one link", () => {
  it("posts the contract fields and prints the reply under data", async () => {
    const calls = stub({
      ["POST " + BASE + "/personal-links"]: () =>
        jsonResponse(201, { data: { ...LINK, created: true } }),
    });

    await personalLinkCreateCommand("https://app.example.com/alice/abc123", {
      label: "Dana at Acme",
      reference: "crm-42",
      note: "Met in May",
      expires: "30d",
      json: true,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].body).toEqual({
      label: "Dana at Acme",
      note: "Met in May",
      reference: "crm-42",
      expires_in_seconds: 2_592_000,
    });
    expect(JSON.parse(printed())).toEqual({ data: { ...LINK, created: true } });
  });

  it("prints the address and says the page is unchanged", async () => {
    forceTTY();
    stub({
      ["POST " + BASE + "/personal-links"]: () =>
        jsonResponse(201, { data: { ...LINK, created: true } }),
    });
    await personalLinkCreateCommand("abc123", { label: "Dana at Acme" });
    expect(printed()).toContain("Personal link created");
    expect(printed()).toContain(LINK.url);
    expect(printed()).toContain("unchanged");
  });

  it("says so when the reference already had a live link", async () => {
    forceTTY();
    stub({
      ["POST " + BASE + "/personal-links"]: () =>
        jsonResponse(200, { data: { ...LINK, created: false } }),
    });
    await personalLinkCreateCommand("abc123", { label: "Dana", reference: "crm-42" });
    expect(printed()).toContain("already has a live link");
    expect(printed()).not.toContain("Personal link created");
  });

  it.each([
    ["nothing", {}, /--label or --from/],
    ["a bad duration", { label: "A", expires: "soon" }, /Invalid --expires "soon"/],
    ["--from with --label", { from: "x.txt", label: "A" }, /--from/],
  ])("refuses %s before any request", async (_name, opts, message) => {
    const calls = stub({});
    const code = await runForExit(() =>
      personalLinkCreateCommand("abc123", { ...opts, json: true }),
    );
    expect(code).toBe(EXIT_CODES.VALIDATION_ERROR);
    expect(JSON.parse(printedErr()).error.message).toMatch(message);
    expect(calls).toHaveLength(0);
  });

  it("exits 7 on a plan refusal", async () => {
    stub({
      ["POST " + BASE + "/personal-links"]: () =>
        jsonResponse(402, { error: { code: "TIER_LIMIT", message: "Needs Pro" } }),
    });
    const code = await runForExit(() =>
      personalLinkCreateCommand("abc123", { label: "A", json: true }),
    );
    expect(code).toBe(7);
  });
});

describe("personal-link create --from", () => {
  const bulkReply = (call: { body: Record<string, unknown> | undefined }) =>
    jsonResponse(201, {
      data: {
        links: (call.body!.links as Array<{ label: string }>).map((l, i) => ({
          ...LINK,
          id: "id-" + i,
          label: l.label,
          url: "https://app.example.com/p/CODE" + i,
          created: true,
        })),
      },
    });

  it("makes one link per line, skipping blank lines, in one request", async () => {
    const file = join(dir, "people.txt");
    writeFileSync(file, "\uFEFFDana at Acme\r\n\r\n  Lee, Bolt  \n");
    const calls = stub({ ["POST " + BASE + "/personal-links/bulk"]: bulkReply });

    await personalLinkCreateCommand("abc123", { from: file, expires: "7d", json: true });

    expect(calls).toHaveLength(1);
    expect(calls[0].body).toEqual({
      links: [
        { label: "Dana at Acme", expires_in_seconds: 604_800 },
        { label: "Lee, Bolt", expires_in_seconds: 604_800 },
      ],
    });
    expect(JSON.parse(printed()).data.links.map((l: PersonalLink) => l.url)).toEqual([
      "https://app.example.com/p/CODE0",
      "https://app.example.com/p/CODE1",
    ]);
  });

  it("reads a JSON array from stdin, and an entry's own expiry wins", async () => {
    const calls = stub({ ["POST " + BASE + "/personal-links/bulk"]: bulkReply });
    const input = Readable.from([
      Buffer.from('[{"label":"Dana","reference":"crm-1","expires_in_seconds":60},{"label":"Lee"}]'),
    ]);
    const previous = Object.getOwnPropertyDescriptor(process, "stdin")!;
    Object.defineProperty(process, "stdin", { value: input, configurable: true });
    try {
      await personalLinkCreateCommand("abc123", { from: "-", expires: "1h", json: true });
    } finally {
      Object.defineProperty(process, "stdin", previous);
    }
    expect(calls[0].body).toEqual({
      links: [
        { label: "Dana", reference: "crm-1", expires_in_seconds: 60 },
        { label: "Lee", expires_in_seconds: 3600 },
      ],
    });
  });

  it("uses --expires for an entry whose expiry is null", async () => {
    const file = join(dir, "people.json");
    writeFileSync(file, '[{"label":"Dana","expires_in_seconds":null},{"label":"Lee","expires_in_seconds":60}]');
    const calls = stub({ ["POST " + BASE + "/personal-links/bulk"]: bulkReply });
    await personalLinkCreateCommand("abc123", { from: file, expires: "1h", json: true });
    expect(calls[0].body).toEqual({
      links: [
        { label: "Dana", expires_in_seconds: 3600 },
        { label: "Lee", expires_in_seconds: 60 },
      ],
    });
  });

  it("prints every label with its address", async () => {
    forceTTY();
    const file = join(dir, "people.txt");
    writeFileSync(file, "Dana\nLee\n");
    stub({ ["POST " + BASE + "/personal-links/bulk"]: bulkReply });
    await personalLinkCreateCommand("abc123", { from: file });
    expect(printed()).toContain("2 personal links ready");
    expect(printed()).toContain("Lee");
    expect(printed()).toContain("https://app.example.com/p/CODE1");
  });

  it.each([
    ["an empty file", "\n \n", /no labels/i],
    ["101 labels", Array.from({ length: 101 }, (_, i) => "P" + i).join("\n"), /100/],
    ["broken JSON", '[{"label":"Dana"', /not valid JSON/],
    ["a JSON object", '{\n  "links": [\n    { "label": "Dana" }\n  ]\n}', /one label per line, or a JSON array/],
    ["JSON Lines", '{"label":"Dana"}\n{"label":"Lee"}', /one label per line, or a JSON array/],
    ["an entry without a label", '[{"reference":"x"}]', /Entry 1/],
    ["a label over 120 characters", "Dana\n" + "L".repeat(121), /Entry 2 \("L{40}\.\.\."\).*121 characters.*120/],
    // A misspelt expiry must never make a link that lasts for ever.
    ["an unknown field", '[{"label":"Dana","expires":"7d"}]', /"expires"/],
  ])("refuses %s before any request", async (_name, text, message) => {
    const file = join(dir, "bad.txt");
    writeFileSync(file, text);
    const calls = stub({});
    const code = await runForExit(() =>
      personalLinkCreateCommand("abc123", { from: file, json: true }),
    );
    expect(code).toBe(EXIT_CODES.VALIDATION_ERROR);
    expect(JSON.parse(printedErr()).error.message).toMatch(message);
    expect(calls).toHaveLength(0);
  });

  it("takes a label of exactly 120 characters, spaces around it not counted", () => {
    const label = "L".repeat(120);
    expect(parseLinkFile(label)).toHaveLength(1);
    expect(parseLinkFile(JSON.stringify([{ label: ` ${label} ` }]))).toHaveLength(1);
  });

  it("takes exactly 100 labels", () => {
    const text = Array.from({ length: 100 }, (_, i) => "P" + i).join("\n");
    expect(parseLinkFile(text)).toHaveLength(100);
  });
});

describe("personal-link list, update, revoke, opens", () => {
  it("list passes the filters and prints links with next_cursor", async () => {
    const reply = { links: [LINK], next_cursor: "cur2" };
    const calls = stub({
      ["GET " + BASE + "/personal-links"]: () => jsonResponse(200, { data: reply }),
    });
    await personalLinkListCommand("abc123", {
      limit: "10",
      cursor: "cur1",
      status: "active",
      reference: "crm-42",
      json: true,
    });
    expect(Object.fromEntries(new URL(calls[0].url).searchParams)).toEqual({
      limit: "10",
      cursor: "cur1",
      status: "active",
      reference: "crm-42",
    });
    expect(JSON.parse(printed())).toEqual({ data: reply });
  });

  it("list says hidden when the key may not see addresses, and names the next page", async () => {
    forceTTY();
    const { url: _url, ...hidden } = LINK;
    stub({
      ["GET " + BASE + "/personal-links"]: () =>
        jsonResponse(200, { data: { links: [hidden], next_cursor: "cur2" } }),
    });
    await personalLinkListCommand("abc123", {});
    expect(printed()).toContain("hidden");
    expect(printed()).not.toContain("undefined");
    expect(printed()).toContain("--cursor cur2");
  });

  it("update sends only what was passed, and clears with an empty value or never", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-26T00:00:00.000Z") });
    try {
      const calls = stub({
        ["PATCH " + BASE + "/personal-links/L1"]: () => jsonResponse(200, { data: LINK }),
      });
      await personalLinkUpdateCommand("abc123", "L1", { label: "Dana R", json: true });
      await personalLinkUpdateCommand("abc123", "L1", {
        note: "",
        reference: "",
        expires: "never",
        json: true,
      });
      await personalLinkUpdateCommand("abc123", "L1", { expires: "2d", json: true });
      expect(calls.map((c) => c.body)).toEqual([
        { label: "Dana R" },
        { note: null, reference: null, expires_at: null },
        { expires_at: "2026-12-28T00:00:00.000Z" },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("update with nothing to change makes no request", async () => {
    const calls = stub({});
    const code = await runForExit(() => personalLinkUpdateCommand("abc123", "L1", { json: true }));
    expect(code).toBe(EXIT_CODES.VALIDATION_ERROR);
    expect(calls).toHaveLength(0);
  });

  it("revoke deletes the link", async () => {
    const calls = stub({
      ["DELETE " + BASE + "/personal-links/L1"]: () =>
        jsonResponse(200, { data: { revoked: true, link_id: "L1" } }),
    });
    await personalLinkRevokeCommand("abc123", "L1", { json: true });
    expect(calls).toHaveLength(1);
    expect(JSON.parse(printed())).toEqual({ data: { revoked: true, link_id: "L1" } });
  });

  it("opens reads the page, or one link with --link", async () => {
    const reply = { opens: [LINK_OPEN], next_cursor: null };
    const calls = stub({
      ["GET " + BASE + "/opens"]: () => jsonResponse(200, { data: reply }),
      ["GET " + BASE + "/personal-links/L1/opens"]: () => jsonResponse(200, { data: reply }),
    });
    await personalLinkOpensCommand("abc123", { json: true });
    await personalLinkOpensCommand("abc123", { link: "L1", limit: "5", cursor: "c", json: true });
    expect(calls.map((c) => new URL(c.url).pathname + new URL(c.url).search)).toEqual([
      BASE + "/opens",
      BASE + "/personal-links/L1/opens?limit=5&cursor=c",
    ]);
    expect(JSON.parse(printed().slice(0, printed().length / 2))).toEqual({ data: reply });
  });

  it("opens names a chosen viewer, numbers a stranger, and drops control characters", async () => {
    forceTTY();
    stub({
      ["GET " + BASE + "/opens"]: () =>
        jsonResponse(200, {
          data: {
            opens: [
              { ...LINK_OPEN, link: { ...LINK_OPEN.link, label: "Da\u001b[2Jna" } },
              {
                ...LINK_OPEN,
                id: "o2",
                link: null,
                visitor: null,
                viewer: { name: "Vera Lim", email: "vera@example.com" },
              },
            ],
            next_cursor: null,
          },
        }),
    });
    await personalLinkOpensCommand("abc123", {});
    const raw = stdout.mock.calls.map((c: unknown[]) => String(c[0])).join("");
    expect(raw).not.toContain("\u001b[2J");
    expect(printed()).toContain("Visitor 3");
    expect(printed()).toContain("Brisbane, AU");
    expect(printed()).toContain("vera@example.com");
  });
});

describe("the command line", () => {
  it("reaches every subcommand", async () => {
    vi.resetModules();
    vi.stubGlobal("__CLI_VERSION__", "0.0.0-test");
    vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("exit");
    }) as never);
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const saved = process.argv;
    process.argv = ["node", "sharedrop", "personal-link", "--help"];
    try {
      await import("../src/cli.js");
    } catch {
      /* exit throws by design */
    } finally {
      process.argv = saved;
      vi.resetModules();
    }
    const help = write.mock.calls.map((c) => String(c[0])).join("");
    for (const name of ["create", "list", "update", "revoke", "opens"]) {
      expect(help).toMatch(new RegExp("\\n\\s+" + name + " "));
    }
  });
});
