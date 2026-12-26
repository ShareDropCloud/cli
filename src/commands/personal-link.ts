// #502, personal links from the terminal: create one or many, list, update,
// revoke, and read who opened the page. One link per person; it opens the page
// without a sign-in and never changes the page's own visibility or sharing.
import { SharedropApiError } from "../client/api-client.js";
import { normalizePageRef } from "../client/page-ref.js";
import type { CreatePersonalLinkBody, UpdatePersonalLinkBody } from "../client/types.js";
import { handleError } from "../output/errors.js";
import {
  formatPageOpens,
  formatPersonalLinkCreated,
  formatPersonalLinkList,
  formatPersonalLinkRevoked,
  formatPersonalLinksCreated,
  formatPersonalLinkUpdated,
} from "../output/format.js";
import { connect, parseDuration } from "./link.js";
import { readHtmlInput } from "./upload.js";

type GlobalOpts = Parameters<typeof connect>[0];

/** The most links the server makes in one request. */
const MAX_BULK_LINKS = 100;
/** The longest label the server takes, after trimming. */
const MAX_LABEL_LENGTH = 120;
const ENTRY_FIELDS = new Set(["label", "note", "reference", "expires_in_seconds"]);

function invalid(message: string): SharedropApiError {
  return new SharedropApiError("VALIDATION_ERROR", message, 400);
}

/**
 * The links in a --from file: one label per line, or a JSON array of
 * { label, note?, reference?, expires_in_seconds? }. An unknown field is refused,
 * so a misspelt expiry cannot make a link that never expires.
 */
export function parseLinkFile(input: string): CreatePersonalLinkBody[] {
  const text = input.replace(/^\uFEFF/, "").trim();
  let links: CreatePersonalLinkBody[];
  if (text.startsWith("{")) {
    throw invalid(
      'The --from input starts with "{". Use one label per line, or a JSON array such as [{"label":"Dana at Acme"}]. No links were created.',
    );
  }
  if (text.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw invalid('The --from input starts with "[" but is not valid JSON. No links were created.');
    }
    links = (parsed as unknown[]).map((entry, i) => {
      const item = (entry ?? {}) as Record<string, unknown>;
      if (typeof item.label !== "string") {
        throw invalid(`Entry ${i + 1} in the --from input needs a "label". No links were created.`);
      }
      const unknown = Object.keys(item).find((key) => !ENTRY_FIELDS.has(key));
      if (unknown) {
        throw invalid(
          `Entry ${i + 1} in the --from input has an unknown field "${unknown}". Use ${[...ENTRY_FIELDS].join(", ")}. No links were created.`,
        );
      }
      return item as unknown as CreatePersonalLinkBody;
    });
  } else {
    links = text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((label) => ({ label }));
  }
  if (links.length === 0) throw invalid("The --from input has no labels in it.");
  if (links.length > MAX_BULK_LINKS) {
    throw invalid(
      `The --from input has ${links.length} links. Create at most ${MAX_BULK_LINKS} at a time. No links were created.`,
    );
  }
  links.forEach(({ label }, i) => {
    const length = label.trim().length;
    if (length > MAX_LABEL_LENGTH) {
      throw invalid(
        `Entry ${i + 1} ("${label.trim().slice(0, 40)}...") in the --from input has a label of ${length} characters. Use at most ${MAX_LABEL_LENGTH}. No links were created.`,
      );
    }
  });
  return links;
}

export async function personalLinkCreateCommand(
  id: string,
  opts: {
    label?: string;
    note?: string;
    reference?: string;
    expires?: string;
    from?: string;
    json?: boolean;
  },
  globalOpts: GlobalOpts = {},
): Promise<void> {
  try {
    const expiry: { expires_in_seconds?: number } =
      opts.expires === undefined
        ? {}
        : { expires_in_seconds: parseDuration(opts.expires, "--expires") };

    if (opts.from !== undefined) {
      if (opts.label !== undefined || opts.note !== undefined || opts.reference !== undefined) {
        throw invalid("--from takes labels, notes and references from the file. Leave out --label, --note and --reference.");
      }
      if (opts.from === "-" && process.stdin.isTTY) {
        throw invalid("No input on stdin. Use: cat people.txt | sharedrop personal-link create <page> --from -");
      }
      const links = parseLinkFile(await readHtmlInput(opts.from)).map((link) => ({
        ...link,
        expires_in_seconds: link.expires_in_seconds ?? expiry.expires_in_seconds,
      }));
      const client = await connect(globalOpts);
      const result = await client.createPersonalLinks(normalizePageRef(id), links);
      console.log(formatPersonalLinksCreated(result.links, opts));
      return;
    }

    if (!opts.label) throw invalid("Pass --label or --from.");
    const client = await connect(globalOpts);
    const link = await client.createPersonalLink(normalizePageRef(id), {
      label: opts.label,
      ...(opts.note ? { note: opts.note } : {}),
      ...(opts.reference ? { reference: opts.reference } : {}),
      ...expiry,
    });
    console.log(formatPersonalLinkCreated(link, opts));
  } catch (err) {
    handleError(err, opts);
  }
}

export async function personalLinkListCommand(
  id: string,
  opts: { limit?: string; cursor?: string; status?: string; reference?: string; json?: boolean },
  globalOpts: GlobalOpts = {},
): Promise<void> {
  try {
    const client = await connect(globalOpts);
    const { limit, cursor, status, reference } = opts;
    const page = await client.listPersonalLinks(normalizePageRef(id), {
      limit,
      cursor,
      status,
      reference,
    });
    console.log(formatPersonalLinkList(page, opts));
  } catch (err) {
    handleError(err, opts);
  }
}

export async function personalLinkUpdateCommand(
  id: string,
  linkId: string,
  opts: { label?: string; note?: string; reference?: string; expires?: string; json?: boolean },
  globalOpts: GlobalOpts = {},
): Promise<void> {
  try {
    const change: UpdatePersonalLinkBody = {};
    if (opts.label !== undefined) change.label = opts.label;
    if (opts.note !== undefined) change.note = opts.note || null;
    if (opts.reference !== undefined) change.reference = opts.reference || null;
    if (opts.expires !== undefined) {
      change.expires_at =
        opts.expires === "never"
          ? null
          : new Date(Date.now() + parseDuration(opts.expires, "--expires") * 1000).toISOString();
    }
    if (Object.keys(change).length === 0) {
      throw invalid("Pass at least one of --label, --note, --reference or --expires.");
    }
    const client = await connect(globalOpts);
    const link = await client.updatePersonalLink(normalizePageRef(id), linkId, change);
    console.log(formatPersonalLinkUpdated(link, opts));
  } catch (err) {
    handleError(err, opts);
  }
}

export async function personalLinkRevokeCommand(
  id: string,
  linkId: string,
  opts: { json?: boolean },
  globalOpts: GlobalOpts = {},
): Promise<void> {
  try {
    const client = await connect(globalOpts);
    await client.revokePersonalLink(normalizePageRef(id), linkId);
    console.log(formatPersonalLinkRevoked(linkId, opts));
  } catch (err) {
    handleError(err, opts);
  }
}

export async function personalLinkOpensCommand(
  id: string,
  opts: { link?: string; limit?: string; cursor?: string; json?: boolean },
  globalOpts: GlobalOpts = {},
): Promise<void> {
  try {
    const client = await connect(globalOpts);
    const { link, limit, cursor } = opts;
    const page = await client.listPageOpens(normalizePageRef(id), { link, limit, cursor });
    console.log(formatPageOpens(page, opts));
  } catch (err) {
    handleError(err, opts);
  }
}
