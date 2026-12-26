import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SharedropApiClient, SharedropApiError } from "../src/client/api-client.js";

function newClient(): SharedropApiClient {
  return new SharedropApiClient({
    apiKey: "sd_test",
    baseUrl: "https://app.example.com",
  });
}

function response(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status >= 200 && status < 300 ? "OK" : "Error",
    json: async () => body,
  };
}

const pricing = {
  pro: { monthly: 12, storageGb: 25, currency: "USD" as const },
  team: {
    bundle: { seats: 3, monthly: 29 },
    additionalPerSeat: 9,
    storagePerSeatGb: 25,
    currency: "USD" as const,
  },
  storageAddons: [{ blockGb: 25, monthly: 5 }],
};

describe("SharedropApiClient listTrash", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("#501: follows nextCursor until the last reply, keeping the workspace", async () => {
    const cursor = "1767000000000000_a_/x/y";
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(response({ items: [{ id: "a" }], nextCursor: cursor }))
      .mockResolvedValueOnce(response({ items: [{ id: "b" }] }));
    vi.stubGlobal("fetch", fetchMock);

    expect(await newClient().listTrash("acme team")).toEqual({ items: [{ id: "a" }, { id: "b" }] });

    const queries = fetchMock.mock.calls.map(([url]) => new URL(url).searchParams);
    expect(queries.map((q) => q.get("workspace_id"))).toEqual(["acme team", "acme team"]);
    expect(queries.map((q) => q.get("cursor"))).toEqual([null, cursor]);
  });
});

describe("SharedropApiClient listTrash, a server that never ends the list", () => {
  afterEach(() => vi.unstubAllGlobals());

  /** Answers with the cursor for each request; ends the list after 300 so a broken stop still finishes. */
  function endless(cursorFor: (request: number) => string) {
    const fetchMock = vi.fn(async () => {
      const request = fetchMock.mock.calls.length;
      return response({
        items: [{ id: String(request) }],
        ...(request < 300 && { nextCursor: cursorFor(request) }),
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("#502: stops when a cursor comes back a second time", async () => {
    const same = endless(() => "a");
    await expect(newClient().listTrash()).rejects.toThrow(/same page of the trash twice/);
    expect(same).toHaveBeenCalledTimes(2);

    const loop = endless((request) => (request % 2 ? "a" : "b"));
    await expect(newClient().listTrash()).rejects.toThrow(/same page of the trash twice/);
    expect(loop).toHaveBeenCalledTimes(3);
  });

  it("#502: stops after 250 pages", async () => {
    const fetchMock = endless((request) => "c" + request);
    await expect(newClient().listTrash()).rejects.toThrow(/more than 250 pages/);
    expect(fetchMock).toHaveBeenCalledTimes(250);
  });
});

describe("SharedropApiClient emptyTrash", () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it("DELETEs /api/trash with Bearer auth, no body, and returns the stable result", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(response({ success: true, purged: 4, freedBytes: 2048 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await newClient().emptyTrash();

    expect(result).toEqual({ success: true, purged: 4, freedBytes: 2048 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://app.example.com/api/trash");
    expect(init.method).toBe("DELETE");
    expect(init.headers.Authorization).toBe("Bearer sd_test");
    expect(init).not.toHaveProperty("body");
    expect(init.headers).not.toHaveProperty("Content-Type");
  });

  it("#410: names a workspace with ?workspace_id when given one", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(response({ success: true, purged: 1, freedBytes: 10 }));
    vi.stubGlobal("fetch", fetchMock);

    await newClient().emptyTrash("acme team");

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://app.example.com/api/trash?workspace_id=acme%20team");
    expect(init.method).toBe("DELETE");
  });

  it("is idempotent when the server reports an already-empty trash", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(response({ success: true, purged: 0, freedBytes: 0 })),
    );

    await expect(newClient().emptyTrash()).resolves.toEqual({
      success: true,
      purged: 0,
      freedBytes: 0,
    });
  });

  it("maps a flat empty-trash failure to SharedropApiError", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          response(
            { error: "Could not empty trash", code: "TRASH_EMPTY_FAILED" },
            500,
          ),
        ),
    );

    await expect(newClient().emptyTrash()).rejects.toMatchObject({
      code: "TRASH_EMPTY_FAILED",
      message: "Could not empty trash",
      status: 500,
    });
  });

  it("preserves the full nested restore STORAGE_LIMIT envelope", async () => {
    const envelope = {
      code: "STORAGE_LIMIT" as const,
      message: "Restoring this item would exceed your storage limit.",
      currentTier: "pro" as const,
      currentUsageGb: 24,
      trashedGb: 3.5,
      capGb: 25,
      recommendedAddonGb: 25 as const,
      upgradeUrl: "https://app.example.com/settings/billing",
      pricing,
    };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(response({ error: envelope }, 402)),
    );

    try {
      await newClient().restoreNode("node_1");
      expect.fail("restoreNode should reject");
    } catch (error) {
      expect(error).toBeInstanceOf(SharedropApiError);
      expect(error).toMatchObject({
        code: "STORAGE_LIMIT",
        message: envelope.message,
        status: 402,
      });
      expect((error as SharedropApiError).envelope).toEqual(envelope);
    }
  });
});
