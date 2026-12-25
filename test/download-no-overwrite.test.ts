// #472 W16: without -o, `sharedrop download` picks the file name from the page's
// title or slug, so it must never write over a file or follow a link that is
// already there. Real files in a temp folder; only the API client is stubbed.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../src/auth/resolve.js", () => ({
  resolveAuth: vi.fn(async () => ({ token: "sd_test", source: "flag" })),
  resolveBaseUrl: vi.fn(() => "https://app.example.com"),
}));

import { SharedropApiClient } from "../src/client/api-client.js";
import { downloadCommand } from "../src/commands/download.js";
import { EXIT_CODES } from "../src/output/errors.js";

const startDir = process.cwd();
let dir: string;
let stderr: ReturnType<typeof vi.spyOn>;

function servePage(page: { title: string; kind: string }, body: BodyInit = "new bytes"): void {
  vi.spyOn(SharedropApiClient.prototype, "getPage").mockResolvedValue({ id: "p1", ...page } as never);
  vi.spyOn(SharedropApiClient.prototype, "openArchiveDownload").mockImplementation(async () => new Response(body));
  vi.spyOn(SharedropApiClient.prototype, "downloadPage").mockImplementation(async () => Buffer.from("new bytes"));
  vi.spyOn(SharedropApiClient.prototype, "openVersionDownload").mockImplementation(
    async () => new Response(body, { headers: { "content-disposition": 'attachment; filename="abc234-v2.pdf"' } }),
  );
}

/** Runs the command; returns the exit code, or undefined when it did not exit. */
async function run(opts: { output?: string; version?: string } = {}): Promise<number | undefined> {
  let code: number | undefined;
  vi.spyOn(process, "exit").mockImplementation(((c?: number) => {
    code ??= c ?? 0;
    throw new Error(`exit:${c}`);
  }) as never);
  await downloadCommand("abc234", opts, {}).catch(() => {});
  return code;
}

const printed = () => stderr.mock.calls.map((c: unknown[]) => String(c[0])).join("\n");

beforeEach(() => {
  vi.restoreAllMocks();
  dir = mkdtempSync(join(tmpdir(), "sharedrop-cli-472-"));
  process.chdir(dir);
  vi.spyOn(console, "log").mockImplementation(() => {});
  stderr = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  process.chdir(startDir);
  vi.restoreAllMocks();
});

describe("#472 W16: download never overwrites a file it named itself", () => {
  const cases = [
    { name: "an archive's title", page: { title: "package.json", kind: "archive" }, file: "package.json", opts: {} },
    { name: "an archive's slug", page: { title: "My backup", kind: "archive" }, file: "abc234", opts: {} },
    { name: "a page's slug", page: { title: "Report", kind: "html" }, file: "abc234.zip", opts: {} },
    { name: "a version's name", page: { title: "Report", kind: "pdf" }, file: "abc234-v2.pdf", opts: { version: "2" } },
  ];
  for (const { name, page, file, opts } of cases) {
    it(`leaves an existing file alone when the name is ${name}`, async () => {
      servePage(page);
      writeFileSync(file, "mine");

      expect(await run(opts)).toBe(EXIT_CODES.VALIDATION_ERROR);

      expect(readFileSync(file, "utf-8")).toBe("mine");
      expect(printed()).toContain(`${file} already exists`);
      expect(printed()).toContain("-o");
    });

    it(`does not follow a link when the name is ${name}`, async () => {
      servePage(page);
      const outside = join(mkdtempSync(join(tmpdir(), "sharedrop-cli-472-out-")), "target");
      symlinkSync(outside, file);

      expect(await run(opts)).toBe(EXIT_CODES.VALIDATION_ERROR);

      expect(existsSync(outside)).toBe(false);
      expect(lstatSync(file).isSymbolicLink()).toBe(true);
    });

    it(`saves a new file when the name is ${name}, and -o still overwrites`, async () => {
      servePage(page);
      expect(await run(opts)).toBeUndefined();
      expect(readFileSync(file, "utf-8")).toBe("new bytes");

      writeFileSync("mine.bin", "mine, and longer than the new bytes");
      expect(await run({ ...opts, output: "mine.bin" })).toBeUndefined();
      expect(readFileSync("mine.bin", "utf-8")).toBe("new bytes");
    });
  }

  it("does not take a name starting with a dot from a title", async () => {
    servePage({ title: ".eslintrc.js", kind: "archive" });
    expect(await run()).toBeUndefined();
    expect(readdirSync(".")).toEqual(["abc234"]);
  });

  it("saves an archive under the cleaned name it prints (#487)", async () => {
    servePage({ title: "a\x1b[2K\x9bb.zip", kind: "archive" });
    expect(await run()).toBeUndefined();
    expect(readdirSync(".")).toEqual(["a[2Kb.zip"]);
    expect(console.log).toHaveBeenCalledWith("Downloaded abc234 → a[2Kb.zip (9 bytes)");
  });

  it("does not take a name that starts with a dot once it is cleaned (#487)", async () => {
    servePage({ title: "\x9b.eslintrc.js", kind: "archive" });
    expect(await run()).toBeUndefined();
    expect(readdirSync(".")).toEqual(["abc234"]);
  });

  it("removes its own part-written file when the download breaks, so it can be run again", async () => {
    let sent = false;
    const broken = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) controller.error(new Error("connection lost"));
        else controller.enqueue(new TextEncoder().encode("half"));
        sent = true;
      },
    });
    servePage({ title: "backup.tar.gz", kind: "archive" }, broken);
    expect(await run()).toBe(EXIT_CODES.ERROR);
    expect(readdirSync(".")).toEqual([]);
  });
});
