// #446: server text printed in a table never carries terminal control
// characters (escape sequences, OSC links, bells). JSON output keeps the text,
// with every control character escaped (#487).

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { formatCheckResult } from "../src/commands/check.js";
import { formatUploadResult, reportSkipped } from "../src/commands/upload.js";
import * as format from "../src/output/format.js";
import {
  formatPage,
  formatPageList,
  formatReservationCreated,
  formatSharedList,
  formatTrashList,
} from "../src/output/format.js";
import type { Reservation, SharedPage, V1Page } from "../src/client/types.js";
import type { TrashItem } from "../src/client/api-client.js";

// Any C0 or C1 control character other than the table's own line breaks.
const CONTROL = /[\x00-\x09\x0b-\x1f\x7f-\x9f]/;
// The colours the formatters themselves add (bold, dim, cyan, yellow, grey
// borders), and nothing else, so any escape left over came from the server text.
const OWN_COLOURS = /\x1b\[(?:1|2|22|33|36|39|90)m/g;
const table = (out: string) => out.replace(OWN_COLOURS, "");
const HOSTILE_TITLE = "a\x1b[31mb\x1b]8;;https://x\x07c";
const PAGINATION = { has_more: false, next_cursor: null };

const share: SharedPage = {
  page_id: "b0000000-0000-4000-8000-000000000001",
  title: HOSTILE_TITLE,
  kind: "html",
  url: "/bob/q3abcd\x9b2J",
  full_url: "https://app.example.com/bob/q3abcd\x9b2J",
  shared_by: "x\x1b[2Ky",
  shared_at: "2026-10-20T05:00:00.000Z",
  expires_at: null,
};

const page = {
  id: "b0000000-0000-4000-8000-000000000002\x1b[1A",
  slug: "q3abcd",
  title: HOSTILE_TITLE,
  mode: "static",
  kind: "html",
  version: 1,
  file_size: 10,
  visibility: "private\x07",
  url: "/bob/q3abcd",
  full_url: "https://app.example.com/bob/q3abcd\x1b]8;;https://evil\x07",
  created_at: "2026-10-20T05:00:00.000Z",
  updated_at: "2026-10-20T05:00:00.000Z",
} as unknown as V1Page;

const trashItem: TrashItem = {
  id: "b0000000-0000-4000-8000-000000000003\x1b[1A",
  title: HOSTILE_TITLE,
  nodeType: "page\x07",
  parentId: null,
  path: "/b0000000-0000-4000-8000-000000000003",
  deletedAt: "2026-10-20T05:00:00.000Z",
  kind: "html",
  fileSize: 10,
};

const reservation = {
  id: "b0000000-0000-4000-8000-000000000004",
  slug: "q3abcd",
  title: HOSTILE_TITLE,
  intended_agent_name: "x\x1b[2Ky",
  status: "pending\x07",
  url: "/bob/q3abcd",
  full_url: "https://app.example.com/bob/q3abcd\x9b2J",
} as unknown as Reservation;

let restoreTTY: () => void;

beforeAll(() => {
  const previous = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
  restoreTTY = () => {
    if (previous) Object.defineProperty(process.stdout, "isTTY", previous);
    else delete (process.stdout as { isTTY?: boolean }).isTTY;
  };
});
afterAll(() => {
  restoreTTY();
});

describe("table output drops control characters from server text", () => {
  it("formatSharedList", () => {
    const out = table(formatSharedList([share], PAGINATION, {}));
    expect(out).not.toMatch(CONTROL);
    expect(out).toContain("a[31mb]8;;https://xc");
    expect(out).toContain("x[2Ky");
  });

  it("formatPageList", () => {
    const out = table(formatPageList([page], PAGINATION, {}));
    expect(out).not.toMatch(CONTROL);
    expect(out).toContain("a[31mb]8;;https://xc");
  });

  it("formatPage", () => {
    const out = table(formatPage(page, {}));
    expect(out).not.toMatch(CONTROL);
    expect(out).toContain("a[31mb]8;;https://xc");
  });

  it("formatTrashList", () => {
    const out = table(formatTrashList([trashItem], {}));
    expect(out).not.toMatch(CONTROL);
    expect(out).toContain("a[31mb]8;;https://xc");
  });

  it("formatReservationCreated", () => {
    const out = table(formatReservationCreated({ reservation, claim_token: "sdr_test" }, {}));
    expect(out).not.toMatch(CONTROL);
    expect(out).toContain("a[31mb]8;;https://xc");
    expect(out).toContain("x[2Ky");
  });
});

// #487: every printer, with the hostile text in every field a server fills in,
// the ones that should be numbers or dates included. None of its sequences are
// colours the CLI uses.
describe("every printer, given hostile text (#487)", () => {
  const H = "x\x1b[2J\x1b[8m\x1b]8;;https://evil.example\x07link\x1b]8;;\x07\x7f\x85\x9b2J\nLogged in";
  const COLOURS = /\x1b\[(?:1|2|22|31|32|33|35|36|39|90)m/g;
  // The types say number, boolean or date where a hostile server can send text.
  const as = <T,>(value: unknown) => value as T;
  const cursor = { has_more: true, next_cursor: H };
  const warning = { code: H, limit: H, message: H };
  const workspace = { id: H, name: H, slug: H, role: H, tier: H };
  const anyPage = {
    id: H, slug: H, title: H, mode: H, kind: H, visibility: H, url: H, full_url: H,
    file_size: H, created_at: H, updated_at: H,
  };
  const anyReservation = {
    id: H, slug: H, title: H, status: H, intended_agent_name: H, full_url: H, expires_at: H,
  };
  const link = {
    id: H, url: H, audience: "people", emails: [H, H], email_warning: warning, summary: H,
    status: H, view_count: H, max_views: H, expires_at: H,
  };
  const personalLink = {
    id: H, label: H, note: H, reference: H, url: H, status: H, expires_at: H, open_count: H,
    last_opened_at: H,
  };
  const open = {
    opened_at: H, link: { label: H }, visitor: { number: H, visits: H }, viewer: { name: H, email: H },
    country: H, city: H, device: H, browser: H, referrer_host: H,
  };
  const me = {
    username: H, email: H, tier: H, pages_used: H, pages_limit: H, storage_used: H,
    entitlements: { reservations: { enabled: true, maxReservations: H, remaining: H } },
  };
  const defaultWorkspace = as<Parameters<typeof format.formatDefaultWorkspaceLine>[0]>({
    id: H, slug: H, name: H, source: "saved",
  });

  type Print = (opts: { json?: boolean }) => string;
  const formatters: Record<string, Print[]> = {
    formatUpload: [(o) => format.formatUpload(as(anyPage), o)],
    formatPage: [(o) => format.formatPage(as(anyPage), o)],
    formatPageList: [(o) => format.formatPageList(as([anyPage]), cursor, o)],
    formatVersionList: [
      (o) => format.formatVersionList(as([{ version: H, kind: H, file_size: H, created_at: H }]), o),
    ],
    formatShare: [(o) => format.formatShare(as({ email: H, email_warning: warning }), H, o)],
    formatDelete: [(o) => format.formatDelete(H, o)],
    formatFolderList: [(o) => format.formatFolderList(as([{ id: H, name: H, items: H }]), o)],
    formatFolderCreated: [(o) => format.formatFolderCreated(as({ id: H, name: H }), o)],
    formatFolderAlreadyExists: [(o) => format.formatFolderAlreadyExists(H, H, o)],
    formatFolderRenamed: [(o) => format.formatFolderRenamed(H, H, o)],
    formatFolderMoved: [(o) => format.formatFolderMoved(H, H, o)],
    formatPageMoved: [(o) => format.formatPageMoved(H, H, o)],
    formatFolderDeleted: [(o) => format.formatFolderDeleted(H, as({ pages: H, folders: H }), o)],
    formatFolderNotEmpty: [(o) => format.formatFolderNotEmpty(H, as({ pages: H, folders: H }), o)],
    formatRestore: [(o) => format.formatRestore(H, as({ reparentedToRoot: H }), o)],
    formatTrashEmptied: [(o) => format.formatTrashEmptied(as({ purged: H }), H, o)],
    formatTrashList: [
      (o) => format.formatTrashList(as([{ id: H, title: H, nodeType: H, deletedAt: H }]), o),
    ],
    formatDefaultWorkspaceLine: [
      (o) => (o.json ? "{}" : format.formatDefaultWorkspaceLine(defaultWorkspace)),
    ],
    formatWorkspaceList: [(o) => format.formatWorkspaceList(as([workspace]), o, defaultWorkspace)],
    formatWorkspaceUse: [
      (o) => format.formatWorkspaceUse({ workspace: as(workspace), host: H }, o),
      (o) => format.formatWorkspaceUse({ workspace: null, cleared: true, host: H }, o),
      (o) => format.formatWorkspaceUse({ workspace: null, host: H }, o),
    ],
    formatReservationCreated: [
      (o) => format.formatReservationCreated({ reservation: as(anyReservation), claim_token: H }, o),
    ],
    formatReservationList: [(o) => format.formatReservationList(as([anyReservation]), cursor, o)],
    formatReservationRevoked: [(o) => format.formatReservationRevoked(as(anyReservation), o)],
    formatSharedList: [
      (o) =>
        format.formatSharedList(
          as([{ page_id: H, title: H, full_url: H, shared_by: H, shared_at: H, expires_at: H }]),
          cursor,
          o,
        ),
    ],
    formatLinkCreated: [(o) => format.formatLinkCreated(as(link), o)],
    formatLinkList: [
      (o) => format.formatLinkList(as([link, { ...link, audience: "anyone", status: "active" }]), o),
    ],
    formatLinkPeopleUpdated: [
      (o) =>
        format.formatLinkPeopleUpdated(
          as({ id: H, added: H, removed: H, emails: [H, H], email_warning: warning }),
          o,
        ),
    ],
    formatLinkRevoked: [(o) => format.formatLinkRevoked(H, o)],
    formatPersonalLinkCreated: [
      (o) => format.formatPersonalLinkCreated(as(personalLink), o),
      (o) => format.formatPersonalLinkCreated(as({ ...personalLink, created: false }), o),
    ],
    formatPersonalLinksCreated: [
      (o) => format.formatPersonalLinksCreated(as([{ ...personalLink, created: false }]), o),
    ],
    formatPersonalLinkList: [
      (o) => format.formatPersonalLinkList(as({ links: [personalLink], next_cursor: H }), o),
    ],
    formatPersonalLinkUpdated: [(o) => format.formatPersonalLinkUpdated(as(personalLink), o)],
    formatPersonalLinkRevoked: [(o) => format.formatPersonalLinkRevoked(H, o)],
    formatPageOpens: [
      (o) => format.formatPageOpens(as({ opens: [open, { ...open, viewer: null }], next_cursor: H }), o),
    ],
    formatWhoami: [
      (o) => format.formatWhoami(as(me), H, o, defaultWorkspace),
      (o) => format.formatWhoami(as({ ...me, scope: "workspace", workspace }), H, o),
      (o) => format.formatWhoami(as({ ...me, scope: "personal", workspaces: [workspace] }), H, o),
    ],
  };
  const commandPrinters: Record<string, Print[]> = {
    formatUploadResult: [
      (o) =>
        formatUploadResult(
          as({
            page_id: H, title: H, url: H, full_url: H, mode: H, kind: H, version: H,
            warnings: [{ code: H, message: H }],
            same_title_pages: [{ id: H, full_url: H }],
          }),
          "https://app.example.com",
          o,
        ),
    ],
    formatCheckResult: [
      (o) =>
        formatCheckResult(
          as({
            kind: H, mode_effective: H, size_bytes: H, size_limit_bytes: H, files: H,
            external_resource_hosts: [H, H], images_extracted: 1,
            warnings: [{ code: H, message: H }],
            same_title_pages: [{ id: H, full_url: H }],
          }),
          o,
        ),
      (o) => formatCheckResult(as({ size_ok: false, size_bytes: 1, message: H }), o),
    ],
    reportSkipped: [
      (o) => {
        reportSkipped(as([{ path: H, reason: H }]), o);
        return "{}";
      },
    ],
  };

  /** What a printer returns, plus what it writes to stderr itself. */
  function printed(print: Print, opts: { json?: boolean }): { out: string; err: string } {
    const err: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((line) => void err.push(String(line)));
    try {
      return { out: print(opts), err: err.join("\n") };
    } finally {
      spy.mockRestore();
    }
  }

  it("covers every formatter in output/format.ts", () => {
    const exported = Object.keys(format).filter((name) => name.startsWith("format"));
    expect(Object.keys(formatters).sort()).toEqual(exported.sort());
  });

  it.each(Object.entries({ ...formatters, ...commandPrinters }))("%s", (_name, prints) => {
    for (const print of prints) {
      const text = printed(print, {});
      const shown = `${text.out}\n${text.err}`.replace(COLOURS, "");
      expect(shown).not.toMatch(CONTROL);
      // A line break in the text would let it forge a line of its own.
      expect(shown).not.toMatch(/(^|[^J])Logged in/);

      const json = printed(print, { json: true });
      expect(json.out + json.err).not.toMatch(CONTROL);
      expect(() => JSON.parse(json.out)).not.toThrow();
    }
  });
});

describe("JSON output keeps the text, escaped", () => {
  it("formatSharedList --json", () => {
    const out = formatSharedList([share], PAGINATION, { json: true });
    expect(out).not.toMatch(CONTROL);
    expect(out).toContain("/bob/q3abcd\\u009b2J");
    expect(JSON.parse(out)).toEqual({ data: [share], pagination: PAGINATION });
  });

  it("formatPageList --json", () => {
    const out = formatPageList([page], PAGINATION, { json: true });
    expect(out).toBe(JSON.stringify({ data: [page], pagination: PAGINATION }, null, 2));
    expect(JSON.parse(out).data[0]).toEqual(page);
  });

  it("formatPage --json", () => {
    expect(formatPage(page, { json: true })).toBe(JSON.stringify({ data: page }, null, 2));
  });

  it("formatTrashList --json", () => {
    expect(formatTrashList([trashItem], { json: true })).toBe(
      JSON.stringify({ items: [trashItem] }, null, 2),
    );
  });

  it("formatReservationCreated --json", () => {
    const result = { reservation, claim_token: "sdr_test" };
    const out = formatReservationCreated(result, { json: true });
    expect(out).not.toMatch(CONTROL);
    expect(JSON.parse(out)).toEqual(result);
  });
});
