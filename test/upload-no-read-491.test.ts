import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SharedropApiClient, type FinalizeUploadResponse } from "../src/client/api-client.js";
import { formatUploadResult, uploadFileStreamed, type UploadResult } from "../src/commands/upload.js";

// #491: a re-upload by a credential without pages:read gets back only the page
// id, so the CLI must cope with no title and no address.
const BASE = "https://sharedrop.cloud";

describe("a re-upload without pages:read (#491)", () => {
  // Text mode needs a terminal: a piped stdout gets JSON.
  const wasTty = process.stdout.isTTY;
  let dir: string;
  beforeEach(() => {
    process.stdout.isTTY = true;
    dir = mkdtempSync(join(tmpdir(), "sharedrop-cli-491-"));
  });
  afterEach(() => {
    process.stdout.isTTY = wasTty;
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  /** Re-upload `report.html` to a server that replies with `reply`. */
  async function reupload(reply: object): Promise<UploadResult> {
    const client = new SharedropApiClient({ apiKey: "sd_test", baseUrl: BASE });
    vi.spyOn(client, "signUpload").mockResolvedValue({
      upload_url: "https://uploads.example.com/k",
      upload_token: "tkn",
      finalize_url: `${BASE}/api/upload/finalize`,
      object_key: "k",
    });
    // Read to the end, so the file is closed before its folder is removed.
    vi.spyOn(client, "streamUpload").mockImplementation(async (_url, _token, body) => {
      await new Response(body as unknown as BodyInit).arrayBuffer();
    });
    vi.spyOn(client, "finalizeUpload").mockResolvedValue(reply as FinalizeUploadResponse);
    const file = join(dir, "report.html");
    writeFileSync(file, "<h1>hi</h1>");
    return uploadFileStreamed(client, file, { pageId: "abc234" });
  }

  it("prints only the note and the id in text mode", async () => {
    const out = formatUploadResult(await reupload({ page_id: "abc234" }), BASE, { json: false });
    expect(out).toBe("  Uploaded. Page details need the pages:read permission.\n  ID: abc234");
  });

  it("leaves the title and the address out in JSON mode", async () => {
    const out = JSON.parse(formatUploadResult(await reupload({ page_id: "abc234" }), BASE, { json: true }));
    expect(out.data.id).toBe("abc234");
    expect(out.data).not.toHaveProperty("title");
    expect(out.data).not.toHaveProperty("full_url");
  });

  it("still prints a title and the address when the server sends an address", async () => {
    const result = await reupload({ page_id: "abc234", url: "/scott/abc234" });
    const out = formatUploadResult(result, BASE, { json: false });
    expect(out).toContain("report.html\n");
    expect(out).toContain("https://sharedrop.cloud/scott/abc234");
  });
});
