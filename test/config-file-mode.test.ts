// #472 W17: the saved sign-in holds a refresh token, so its file is readable
// only by its owner, and a file left open by an older version is tightened on
// the next run. Real Conf under the temp HOME set in test/setup.ts.

import { describe, it, expect, vi } from "vitest";
import { chmodSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import Conf from "conf";

const file = new Conf({ projectName: "sharedrop" }).path;
const mode = () => statSync(file).mode & 0o777;
const CREDS = {
  access_token: "a",
  refresh_token: "r",
  expires_at: 1,
  token_endpoint: "https://clerk.example/oauth/token",
  client_id: "c",
  issuer: "https://clerk.example",
};

describe.skipIf(process.platform === "win32")("#472 W17: the sign-in file is owner only", () => {
  it("tightens an existing file on the next run, before anything is saved", async () => {
    mkdirSync(dirname(file), { recursive: true });
    // Matches the defaults, so opening the store has nothing to write.
    writeFileSync(file, JSON.stringify({ baseUrl: "https://sharedrop.cloud", token: "sd_old" }));
    chmodSync(file, 0o644);
    vi.resetModules();

    const { getStoredToken } = await import("../src/auth/store.js");

    expect(mode()).toBe(0o600);
    expect(getStoredToken()).toBe("sd_old");
  });

  it("saves a sign-in with mode 0600", async () => {
    const { storeOAuth, getOAuth } = await import("../src/auth/store.js");
    chmodSync(file, 0o644);
    storeOAuth(CREDS as Parameters<typeof storeOAuth>[0]);
    expect(mode()).toBe(0o600);
    expect(getOAuth()).toEqual(CREDS);
  });
});
