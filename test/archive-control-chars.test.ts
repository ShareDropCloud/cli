// #487: the text the archive upload prints itself (its progress line and its
// summary) never carries a control character from the server or the file name.
// The client methods are stubbed; the file on disk is real.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../src/auth/resolve.js", () => ({
  resolveAuth: vi.fn(async () => ({ token: "sd_test", source: "flag" })),
  resolveBaseUrl: vi.fn(() => "https://app.example.com"),
}));

import { SharedropApiClient } from "../src/client/api-client.js";
import { archiveCommand } from "../src/commands/archive.js";

// Any C0 or C1 control character other than the summary's own line breaks.
const CONTROL = /[\x00-\x09\x0b-\x1f\x7f-\x9f]/;

const previousTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");

beforeEach(() => {
  vi.restoreAllMocks();
  Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
});
afterEach(() => {
  vi.restoreAllMocks();
  if (previousTTY) Object.defineProperty(process.stdout, "isTTY", previousTTY);
  else delete (process.stdout as { isTTY?: boolean }).isTTY;
});

describe("archive upload text drops control characters (#487)", () => {
  it("cleans the progress line and every line of the summary", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "sharedrop-cli-487-")), "du\x1b[8mmp\x9b1G.zip");
    writeFileSync(file, "PK");
    const client = SharedropApiClient.prototype;
    vi.spyOn(client, "createArchive").mockResolvedValue({
      transport: "multipart",
      part_size_bytes: 5,
      // Only text that still counts as a number gets as far as the progress
      // line, so whitespace controls are the ones a server can send here.
      part_count: "1\r\n\x0b",
      sign_parts_url: "/sign",
      complete_url: "/complete",
      abort_url: "/abort",
    } as never);
    vi.spyOn(client, "signArchiveParts").mockResolvedValue({
      parts: [{ part_number: 1, url: "https://r2.example.com/1" }],
      uploaded: [],
      part_size_bytes: 5,
    } as never);
    vi.spyOn(client, "putArchivePart").mockResolvedValue("etag");
    vi.spyOn(client, "completeArchive").mockResolvedValue({
      page: { id: "x\x1b[2J\x9b2J\x07\nLogged in", slug: "abc234" },
    } as never);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);

    await archiveCommand(file, {});

    expect(stderr.mock.calls.map((c) => String(c[0]))).toEqual([
      "\rUploading part 1/1 (2 B / 2 B)",
      "\n",
    ]);
    const out = log.mock.calls.map((c) => String(c[0])).join("\n");
    expect(out).not.toMatch(CONTROL);
    expect(out.split("\n")).toEqual([
      "Uploaded du[8mmp1G.zip",
      "  ID: x[2J2JLogged in",
      "  Size: 2 B",
      "  Download with: sharedrop download x[2J2JLogged in",
    ]);
  });
});
