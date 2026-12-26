import chalk from "chalk";
import Table from "cli-table3";
import type {
  V1Page,
  V1PageVersion,
  V1Pagination,
  V1ShareGrant,
  V1MeResponse,
  Reservation,
  TrashEmptyResult,
  EphemeralLink,
  EphemeralLinkPeopleResult,
  PersonalLink,
  PersonalLinkOpen,
  Workspace,
  SharedPage,
} from "../client/types.js";
import type { FolderNode, TrashItem } from "../client/api-client.js";
import {
  defaultSourceLabel,
  defaultWorkspaceJson,
  type DefaultWorkspaceInfo,
} from "../auth/workspace.js";

export interface FormatOptions {
  json?: boolean;
}

/**
 * #446: drop C0 and C1 control characters (escape sequences, terminal links,
 * bells) from server text before it is printed in a table or an error (#486).
 */
export function plain(text: string): string {
  return text.replace(/[\x00-\x1f\x7f-\x9f]/g, "");
}

/** #487: a copy of a server reply with `plain` applied to every text in it, for text output. */
export function plainAll<T>(value: T): T {
  return JSON.parse(JSON.stringify(value), (_key, item) =>
    typeof item === "string" ? plain(item) : item,
  );
}

/**
 * #487: indented JSON output. JSON.stringify escapes only the C0 controls, so
 * U+007F to U+009F are escaped here; a parser reads back the same text.
 */
export function toJson(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(
    /[\x7f-\x9f]/g,
    (char) => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"),
  );
}

export function isTTY(): boolean {
  return process.stdout.isTTY === true;
}

export function shouldOutputJson(opts: FormatOptions): boolean {
  return opts.json === true || !isTTY();
}

export function formatUpload(page: V1Page, opts: FormatOptions): string {
  if (shouldOutputJson(opts)) {
    return toJson({ data: page });
  }
  return [
    chalk.bold(plain(page.title)),
    `  ${chalk.cyan(plain(page.full_url))}`,
    chalk.dim(`  ID: ${plain(page.id)}`),
  ].join("\n");
}

export function formatPage(page: V1Page, opts: FormatOptions): string {
  if (shouldOutputJson(opts)) {
    return toJson({ data: page });
  }
  return [
    chalk.bold(plain(page.title)),
    `  URL:        ${chalk.cyan(plain(page.full_url))}`,
    `  ID:         ${plain(page.id)}`,
    `  Mode:       ${plain(page.mode)}`,
    `  Visibility: ${plain(page.visibility)}`,
    `  Size:       ${(page.file_size / 1024).toFixed(1)} KB`,
    `  Created:    ${new Date(page.created_at).toLocaleDateString()}`,
  ].join("\n");
}

export function formatPageList(pages: V1Page[], pagination: V1Pagination, opts: FormatOptions): string {
  if (shouldOutputJson(opts)) {
    return toJson({ data: pages, pagination });
  }

  if (pages.length === 0) {
    return chalk.dim("No pages found.");
  }

  const table = new Table({
    head: ["ID", "Title", "URL", "Visibility", "Created"],
    style: { head: ["cyan"] },
  });

  for (const p of pages) {
    const title = plain(p.title);
    table.push([
      plain(p.id),
      title.length > 40 ? title.slice(0, 37) + "..." : title,
      chalk.cyan(plain(p.full_url)),
      plain(p.visibility),
      new Date(p.created_at).toLocaleDateString(),
    ]);
  }

  let output = table.toString();
  if (pagination.has_more && pagination.next_cursor) {
    output += "\n" + chalk.dim(`More pages available. Use --cursor ${plain(pagination.next_cursor)}`);
  }
  return output;
}

/** #418: `sharedrop versions`, the live version first. */
export function formatVersionList(versions: V1PageVersion[], opts: FormatOptions): string {
  if (shouldOutputJson(opts)) {
    return toJson({ data: versions });
  }
  const table = new Table({
    head: ["Version", "Kind", "Size", "Created", "Original"],
    style: { head: ["cyan"] },
  });
  for (const v of plainAll(versions)) {
    table.push([
      v.live ? `v${v.version} (latest)` : `v${v.version}`,
      v.kind,
      `${(v.file_size / 1024).toFixed(1)} KB`,
      new Date(v.created_at).toLocaleString(),
      v.has_original ? "yes" : chalk.dim("no"),
    ]);
  }
  return [
    table.toString(),
    chalk.dim("Download one with: sharedrop download <page> --version <number|latest>"),
  ].join("\n");
}

export function formatShare(grant: V1ShareGrant, pageTitle: string, opts: FormatOptions): string {
  if (shouldOutputJson(opts)) {
    return toJson({ data: grant });
  }
  const { email, email_warning } = plainAll(grant);
  const shared = chalk.green(`Shared "${plain(pageTitle)}" with ${email}`);
  // #366: the share stands, but the daily share-email limit stopped the email.
  return email_warning
    ? `${shared}\n${chalk.yellow(`  ${email_warning.message}`)}`
    : shared;
}

export function formatDelete(pageTitle: string, opts: FormatOptions): string {
  if (shouldOutputJson(opts)) {
    return toJson({ success: true });
  }
  return chalk.dim(`Deleted "${plain(pageTitle)}"`);
}

// ─── #185 folder formatters ───────────────────────────────────────────────
//
// One flat row per folder: id, name, direct item count. All copy is em-dash
// free (project rule). --json mode emits the structured object verbatim.

/** A folder row shaped for the list table (direct-child count computed upstream). */
export interface FolderListRow {
  id: string;
  name: string;
  items: number;
}

export function formatFolderList(folders: FolderListRow[], opts: FormatOptions): string {
  if (shouldOutputJson(opts)) {
    return toJson({ folders });
  }

  if (folders.length === 0) {
    return chalk.dim("No folders found.");
  }

  const table = new Table({
    head: ["ID", "Name", "Items"],
    style: { head: ["cyan"] },
  });

  for (const f of plainAll(folders)) {
    table.push([f.id, f.name, String(f.items)]);
  }

  return table.toString();
}

export function formatFolderCreated(folder: FolderNode, opts: FormatOptions): string {
  if (shouldOutputJson(opts)) {
    return toJson({ folder });
  }
  return [chalk.bold(plain(folder.name)), chalk.dim(`  ID: ${plain(folder.id)}`)].join("\n");
}

/**
 * #191: a nested `folder create` whose whole path already existed. Idempotent:
 * nothing was created, exit 0. Names the leaf id so the caller can act on it.
 */
export function formatFolderAlreadyExists(path: string, id: string, opts: FormatOptions): string {
  if (shouldOutputJson(opts)) {
    return toJson({ folder: { id }, alreadyExists: true });
  }
  return chalk.dim(plain(`Folder "${path}" already exists (${id}).`));
}

export function formatFolderRenamed(id: string, name: string, opts: FormatOptions): string {
  if (shouldOutputJson(opts)) {
    return toJson({ success: true, id, name });
  }
  return chalk.green(plain(`Renamed folder ${id} to "${name}".`));
}

export function formatFolderMoved(
  id: string,
  parentId: string | null,
  opts: FormatOptions,
): string {
  if (shouldOutputJson(opts)) {
    return toJson({ success: true, id, parentId });
  }
  const where = parentId === null ? "your top level" : `folder ${parentId}`;
  return chalk.green(plain(`Moved folder ${id} to ${where}.`));
}

export function formatPageMoved(
  id: string,
  parentId: string | null,
  opts: FormatOptions,
): string {
  if (shouldOutputJson(opts)) {
    return toJson({ success: true, id, parentId });
  }
  const where = parentId === null ? "your top level" : `folder ${parentId}`;
  return chalk.green(plain(`Moved page ${id} to ${where}.`));
}

export function formatFolderDeleted(
  id: string,
  res: { pages: number; folders: number },
  opts: FormatOptions,
): string {
  if (shouldOutputJson(opts)) {
    return toJson({ success: true, pages: res.pages, folders: res.folders });
  }
  const pageLabel = `${res.pages} page${res.pages === 1 ? "" : "s"}`;
  const folderLabel = `${res.folders} folder${res.folders === 1 ? "" : "s"}`;
  return chalk.dim(plain(`Deleted folder ${id}. Moved ${pageLabel} and ${folderLabel} to trash.`));
}

/**
 * The non-forced delete refusal. Names the descendant counts and points at
 * --force. Printed to stderr by the command, which then exits non-zero.
 */
export function formatFolderNotEmpty(
  id: string,
  details: { pages: number; folders: number } | undefined,
  opts: FormatOptions,
): string {
  const pages = details?.pages ?? 0;
  const folders = details?.folders ?? 0;
  if (shouldOutputJson(opts)) {
    return toJson({ error: { code: "FOLDER_NOT_EMPTY", pages, folders } });
  }
  const pageLabel = `${pages} page${pages === 1 ? "" : "s"}`;
  const folderLabel = `${folders} folder${folders === 1 ? "" : "s"}`;
  return chalk.red(
    plain(`Folder ${id} is not empty: it holds ${pageLabel} and ${folderLabel}. `) +
      `Pass --force to move the whole subtree to trash.`,
  );
}

export function formatRestore(
  id: string,
  res: { reparentedToRoot: boolean },
  opts: FormatOptions,
): string {
  if (shouldOutputJson(opts)) {
    return toJson({ success: true, reparentedToRoot: res.reparentedToRoot });
  }
  const where = res.reparentedToRoot
    ? " Its original parent is gone, so it now sits at your top level."
    : "";
  return chalk.green(plain(`Restored ${id} from trash.${where}`));
}

export function formatTrashEmptied(
  result: TrashEmptyResult,
  freedSize: string,
  opts: FormatOptions,
): string {
  if (shouldOutputJson(opts)) {
    return toJson(result);
  }
  const itemLabel = `${result.purged} item${result.purged === 1 ? "" : "s"}`;
  return chalk.green(plain(`Emptied trash: ${itemLabel} purged, ${freedSize} freed.`));
}

/** #408: one row per trashed page or folder. */
export function formatTrashList(items: TrashItem[], opts: FormatOptions): string {
  if (shouldOutputJson(opts)) {
    return toJson({ items });
  }
  if (items.length === 0) {
    return chalk.dim("Trash is empty.");
  }
  const table = new Table({
    head: ["ID", "Title", "Type", "Deleted"],
    style: { head: ["cyan"] },
  });
  for (const item of items) {
    table.push([
      plain(item.id),
      plain(item.title),
      plain(item.nodeType),
      item.deletedAt ? new Date(item.deletedAt).toLocaleDateString() : "",
    ]);
  }
  return table.toString();
}

// ─── #408 workspaces ────────────────────────────────────────────────────

/** What the caller may do in a workspace. Older servers omit the booleans: use the role. */
function workspaceAccess(w: Workspace): string {
  const canUpload = w.can_upload ?? (w.role === "owner" || w.role === "member");
  const canEditAll = w.can_edit_all_pages ?? w.role === "owner";
  if (!canUpload) return "access: read only";
  return canEditAll ? "access: upload, edit all pages" : "access: upload, edit own pages";
}

function workspaceLine(w: Workspace): string {
  return `${chalk.bold(w.name)}  address: ${w.slug}  id: ${w.id}  role: ${w.role}  ${workspaceAccess(w)}`;
}

/** #409: "Default workspace: <address> (<name>), set by <source>". */
export function formatDefaultWorkspaceLine(d: DefaultWorkspaceInfo): string {
  const ref = plain(d.slug ?? d.id ?? "");
  const name = d.name ? ` (${plain(d.name)})` : "";
  const stale = d.member === false ? ". You are not a member of it" : "";
  return `Default workspace: ${ref}${name}, set by ${defaultSourceLabel(d.source)}${stale}`;
}

export function formatWorkspaceList(
  workspaces: Workspace[],
  opts: FormatOptions,
  defaultWorkspace: DefaultWorkspaceInfo | null = null,
): string {
  if (shouldOutputJson(opts)) {
    return toJson({
      data: { workspaces, default_workspace: defaultWorkspaceJson(defaultWorkspace) },
    });
  }
  const lines =
    workspaces.length === 0
      ? [
          chalk.dim(
            "You are not a member of any team workspace. Uploads go to your personal space.",
          ),
        ]
      : plainAll(workspaces).map(workspaceLine);
  if (defaultWorkspace) lines.push(formatDefaultWorkspaceLine(defaultWorkspace));
  return lines.join("\n");
}

/** #409: `sharedrop workspaces use` and `use --clear`. */
export function formatWorkspaceUse(
  result: {
    workspace: Workspace | null;
    cleared?: boolean;
    host: string;
    /** The SHAREDROP_WORKSPACE env var takes precedence over the saved default. */
    overriddenBy?: "env";
  },
  opts: FormatOptions,
): string {
  if (shouldOutputJson(opts)) {
    const w = result.workspace;
    return toJson({
      data: {
        default_workspace: w ? { id: w.id, slug: w.slug, source: "saved" } : null,
        ...(result.cleared !== undefined ? { cleared: result.cleared } : {}),
        ...(result.overriddenBy ? { overridden_by: result.overriddenBy } : {}),
      },
    });
  }
  const lines: string[] = [];
  const host = plain(result.host);
  if (result.workspace) {
    const w = plainAll(result.workspace);
    lines.push(
      `Default workspace for ${host}: ${w.name} (address: ${w.slug}, id: ${w.id})`,
      "Commands that take --workspace now use it. Pass --personal for your personal space.",
    );
  } else {
    lines.push(
      result.cleared
        ? `Cleared the default workspace for ${host}.`
        : `No default workspace was saved for ${host}.`,
    );
  }
  if (result.overriddenBy) {
    lines.push(
      `Note: ${defaultSourceLabel(result.overriddenBy)} is set and takes precedence over the saved default.`,
    );
  }
  return lines.join("\n");
}

function planLabel(tier: string): string {
  return tier.charAt(0).toUpperCase() + tier.slice(1);
}

// ─── #198 (RES-CLI-2) reservation formatters ──────────────────────────────
//
// All copy is em-dash free (project rule). The one-time claim token is printed
// by formatReservationCreated exactly once with a store-now warning; no other
// formatter has access to a token (the Reservation shape carries none), so a
// list can never leak it.

export function formatReservationCreated(
  result: { reservation: Reservation; claim_token: string },
  opts: FormatOptions,
): string {
  if (shouldOutputJson(opts)) {
    // Raw one-time structure verbatim (reservation + sibling claim_token).
    return toJson(result);
  }

  const { reservation, claim_token } = result;
  const lines = [
    chalk.bold(plain(reservation.title)),
    `  ${chalk.cyan(plain(reservation.full_url))}`,
    `  Status: ${plain(reservation.status)}`,
  ];
  if (reservation.intended_agent_name) {
    lines.push(`  Agent:  ${plain(reservation.intended_agent_name)}`);
  }
  lines.push("");
  lines.push(`  Claim token: ${chalk.yellow(plain(claim_token))}`);
  lines.push(
    chalk.dim("  Store this token now. It is shown once and cannot be retrieved again."),
  );
  return lines.join("\n");
}

export function formatReservationList(
  reservations: Reservation[],
  pagination: V1Pagination,
  opts: FormatOptions,
): string {
  if (shouldOutputJson(opts)) {
    return toJson({ data: reservations, pagination });
  }

  if (reservations.length === 0) {
    return chalk.dim("No reservations found.");
  }

  const table = new Table({
    head: ["Slug", "Status", "Agent", "URL", "Expires"],
    style: { head: ["cyan"] },
  });

  for (const r of plainAll(reservations)) {
    table.push([
      r.slug,
      r.status,
      r.intended_agent_name ?? "",
      chalk.cyan(r.full_url),
      r.expires_at ? new Date(r.expires_at).toLocaleDateString() : "",
    ]);
  }

  let output = table.toString();
  if (pagination.has_more && pagination.next_cursor) {
    output += "\n" + chalk.dim(`More reservations available. Use --cursor ${plain(pagination.next_cursor)}`);
  }
  return output;
}

/** #446: `sharedrop shared`, newest share first. */
export function formatSharedList(
  shares: SharedPage[],
  pagination: V1Pagination,
  opts: FormatOptions,
): string {
  if (shouldOutputJson(opts)) {
    return toJson({ data: shares, pagination });
  }

  if (shares.length === 0) {
    return chalk.dim("Nothing has been shared with you yet.");
  }

  const table = new Table({
    head: ["ID", "Title", "URL", "Shared by", "Shared", "Expires"],
    style: { head: ["cyan"] },
  });

  for (const s of shares) {
    const title = plain(s.title);
    table.push([
      plain(s.page_id),
      title.length > 40 ? title.slice(0, 37) + "..." : title,
      chalk.cyan(plain(s.full_url)),
      plain(s.shared_by ?? ""),
      new Date(s.shared_at).toLocaleDateString(),
      s.expires_at ? new Date(s.expires_at).toLocaleDateString() : "",
    ]);
  }

  let output = table.toString();
  if (pagination.has_more && pagination.next_cursor) {
    output += "\n" + chalk.dim(`More shares available. Use --cursor ${plain(pagination.next_cursor)}`);
  }
  return output;
}

export function formatReservationRevoked(reservation: Reservation, opts: FormatOptions): string {
  if (shouldOutputJson(opts)) {
    return toJson({ data: reservation });
  }
  return chalk.green(
    plain(`Revoked reservation "${reservation.slug}" (status: ${reservation.status}).`),
  );
}

// ─── #255 disappearing links ─────────────────────────────────────────────

function linkAudienceLabel(link: { audience: string; emails: string[] }): string {
  if (link.audience !== "people") return "Anyone with the link";
  const n = link.emails.length;
  return `${n} ${n === 1 ? "person" : "people"}`;
}

function linkViewsLabel(link: { view_count: number; max_views: number | null }): string {
  return link.max_views != null
    ? `${link.view_count} of ${link.max_views}`
    : String(link.view_count);
}

export function formatLinkCreated(created: EphemeralLink, opts: FormatOptions): string {
  if (shouldOutputJson(opts)) {
    return toJson({ data: created });
  }
  const link = plainAll(created);
  const lines = [
    chalk.green("Disappearing link created"),
    `  ${chalk.cyan(link.url ?? "hidden")}`,
    chalk.dim(`  ID: ${link.id}`),
    `  ${linkAudienceLabel(link)}`,
  ];
  if (link.audience === "people" && link.emails.length > 0) {
    lines.push(`  People: ${link.emails.join(", ")}`);
    lines.push(
      link.email_warning
        ? chalk.yellow(`  They sign in with one of these emails to open it. ${link.email_warning.message}`)
        : chalk.dim(
            link.emailed === false
              ? "  They sign in with one of these emails to open it. They were not emailed, so send them the link yourself."
              : "  They sign in with one of these emails to open it. Sharedrop is emailing them the link.",
          ),
    );
  }
  if (link.summary) lines.push(`  ${link.summary}`);
  lines.push(chalk.dim("  The page's own visibility and sharing are unchanged."));
  return lines.join("\n");
}

export function formatLinkList(links: EphemeralLink[], opts: FormatOptions): string {
  if (shouldOutputJson(opts)) {
    return toJson({ data: { links } });
  }
  if (links.length === 0) {
    return chalk.dim("No disappearing links on this page.");
  }
  const table = new Table({
    head: ["ID", "Status", "Who", "Views", "Expires", "URL"],
    style: { head: ["cyan"] },
  });
  for (const link of plainAll(links)) {
    table.push([
      link.id,
      link.status,
      link.audience === "people" && link.emails.length > 0
        ? link.emails.join("\n")
        : linkAudienceLabel(link),
      linkViewsLabel(link),
      link.expires_at ? new Date(link.expires_at).toLocaleString() : "no time limit",
      link.status === "active" ? chalk.cyan(link.url ?? "hidden") : chalk.dim(link.url ?? "hidden"),
    ]);
  }
  return table.toString();
}

export function formatLinkPeopleUpdated(
  updated: EphemeralLinkPeopleResult,
  opts: FormatOptions,
): string {
  if (shouldOutputJson(opts)) {
    return toJson({ data: updated });
  }
  const result = plainAll(updated);
  return [
    chalk.green(`Updated link ${result.id}: ${result.added} added, ${result.removed} removed.`),
    result.emails === undefined
      ? chalk.dim("  People: hidden")
      : result.emails.length > 0
        ? `  People: ${result.emails.join(", ")}`
        : chalk.dim("  Nobody is on this link now, so nobody can open it."),
    // #366: the daily share-email limit could not cover everyone added.
    ...(result.email_warning ? [chalk.yellow(`  ${result.email_warning.message}`)] : []),
  ].join("\n");
}

export function formatLinkRevoked(linkId: string, opts: FormatOptions): string {
  if (shouldOutputJson(opts)) {
    return toJson({ data: { revoked: true, link_id: linkId } });
  }
  return chalk.green(`Revoked disappearing link ${plain(linkId)}. The page itself is unchanged.`);
}

// ─── #502 personal links ─────────────────────────────────────────────────

function personalLinkLines(link: PersonalLink): string[] {
  return [
    `  ${chalk.cyan(link.url ?? "hidden")}`,
    `  Label: ${link.label}`,
    ...(link.reference ? [`  Reference: ${link.reference}`] : []),
    ...(link.note ? [`  Note: ${link.note}`] : []),
    `  Expires: ${link.expires_at ? new Date(link.expires_at).toLocaleString() : "never"}`,
    chalk.dim(`  ID: ${link.id}`),
  ];
}

function moreRows(nextCursor: string | null): string {
  return nextCursor ? "\n" + chalk.dim(`More available. Use --cursor ${plain(nextCursor)}`) : "";
}

export function formatPersonalLinkCreated(created: PersonalLink, opts: FormatOptions): string {
  if (shouldOutputJson(opts)) {
    return toJson({ data: created });
  }
  const link = plainAll(created);
  return [
    link.created === false
      ? chalk.yellow("This reference already has a live link, so no new one was made")
      : chalk.green("Personal link created"),
    ...personalLinkLines(link),
    chalk.dim("  Anyone holding this link can open the page. Its own visibility and sharing are unchanged."),
  ].join("\n");
}

export function formatPersonalLinksCreated(links: PersonalLink[], opts: FormatOptions): string {
  if (shouldOutputJson(opts)) {
    return toJson({ data: { links } });
  }
  const table = new Table({ head: ["Label", "URL", "ID"], style: { head: ["cyan"] } });
  for (const link of plainAll(links)) {
    table.push([link.label, chalk.cyan(link.url ?? "hidden"), link.id]);
  }
  const existing = links.filter((link) => link.created === false).length;
  return [
    chalk.green(`${links.length} personal ${links.length === 1 ? "link" : "links"} ready`),
    table.toString(),
    ...(existing > 0
      ? [chalk.yellow(`${existing} of them already existed, because the reference has a live link.`)]
      : []),
  ].join("\n");
}

export function formatPersonalLinkList(
  page: { links: PersonalLink[]; next_cursor: string | null },
  opts: FormatOptions,
): string {
  if (shouldOutputJson(opts)) {
    return toJson({ data: page });
  }
  if (page.links.length === 0) {
    return chalk.dim("No personal links found.");
  }
  const table = new Table({
    head: ["ID", "Label", "Reference", "Status", "Opens", "Last opened", "Expires", "URL"],
    style: { head: ["cyan"] },
  });
  for (const link of plainAll(page.links)) {
    table.push([
      link.id,
      link.label,
      link.reference ?? "",
      link.status,
      String(link.open_count),
      link.last_opened_at ? new Date(link.last_opened_at).toLocaleString() : "",
      link.expires_at ? new Date(link.expires_at).toLocaleString() : "never",
      link.status === "active" ? chalk.cyan(link.url ?? "hidden") : chalk.dim(link.url ?? "hidden"),
    ]);
  }
  return table.toString() + moreRows(page.next_cursor);
}

export function formatPersonalLinkUpdated(updated: PersonalLink, opts: FormatOptions): string {
  if (shouldOutputJson(opts)) {
    return toJson({ data: updated });
  }
  return [chalk.green("Personal link updated"), ...personalLinkLines(plainAll(updated))].join("\n");
}

export function formatPersonalLinkRevoked(linkId: string, opts: FormatOptions): string {
  if (shouldOutputJson(opts)) {
    return toJson({ data: { revoked: true, link_id: linkId } });
  }
  return chalk.green(`Revoked personal link ${plain(linkId)}. The page itself is unchanged.`);
}

export function formatPageOpens(
  page: { opens: PersonalLinkOpen[]; next_cursor: string | null },
  opts: FormatOptions,
): string {
  if (shouldOutputJson(opts)) {
    return toJson({ data: page });
  }
  if (page.opens.length === 0) {
    return chalk.dim("No opens yet.");
  }
  const table = new Table({
    head: ["Opened", "Link", "Who", "Place", "Device", "Came from"],
    style: { head: ["cyan"] },
  });
  for (const open of plainAll(page.opens)) {
    const who = open.viewer
      ? [open.viewer.name, open.viewer.email]
      : [open.visitor && `Visitor ${open.visitor.number} (visits: ${open.visitor.visits})`];
    table.push([
      new Date(open.opened_at).toLocaleString(),
      open.link?.label ?? "",
      who.filter(Boolean).join("\n") || "Unknown",
      [open.city, open.country].filter(Boolean).join(", "),
      [open.device, open.browser].filter(Boolean).join(", "),
      open.referrer_host ?? "",
    ]);
  }
  return table.toString() + moreRows(page.next_cursor);
}

export function formatWhoami(
  caller: V1MeResponse,
  baseUrl: string,
  opts: FormatOptions,
  defaultWorkspace: DefaultWorkspaceInfo | null = null,
): string {
  if (shouldOutputJson(opts)) {
    return toJson({
      data: { ...caller, default_workspace: defaultWorkspaceJson(defaultWorkspace) },
    });
  }

  const me = plainAll(caller);
  const tierColor = me.tier === "pro" ? chalk.cyan : me.tier === "team" ? chalk.magenta : chalk.dim;
  const limitDisplay = me.pages_limit === -1 ? "unlimited" : String(me.pages_limit);
  const storageKB = (me.storage_used / 1024).toFixed(1);
  const storageMB = (me.storage_used / (1024 * 1024)).toFixed(2);
  const storageDisplay = me.storage_used > 1024 * 1024 ? `${storageMB} MB` : `${storageKB} KB`;

  let host = baseUrl;
  try {
    host = new URL(baseUrl).host;
  } catch {
    /* not a parseable URL: show the raw value */
  }

  // #408: name whose plan this is. Older servers send no scope: keep "Tier".
  let planLine = `  Tier:    ${tierColor(me.tier)}`;
  if (me.scope === "workspace" && me.workspace) {
    planLine = `  Plan:    ${planLabel(me.workspace.tier)} (workspace)`;
  } else if (me.scope === "personal") {
    planLine = `  Plan:    ${tierColor(planLabel(me.tier))} (personal)`;
  }

  const lines = [
    chalk.bold(me.username),
    `  Email:   ${me.email}`,
    ...(me.scope === "workspace" && me.workspace
      ? [`  Key:     bound to workspace ${me.workspace.name} (address: ${me.workspace.slug})`]
      : []),
    planLine,
    `  Pages:   ${me.pages_used} / ${limitDisplay}`,
    `  Storage: ${storageDisplay}`,
    `  Host:    ${plain(host)}`,
  ];

  // #198 (RES-ME-1): reserved-addresses headroom, only when the server
  // advertises it (older servers omit the field and render the prior output).
  const reservations = me.entitlements?.reservations;
  if (reservations) {
    const reservedDisplay =
      reservations.maxReservations === -1
        ? "unlimited"
        : `${reservations.remaining} of ${reservations.maxReservations} remaining`;
    lines.push(`  Reserved: ${reservedDisplay}`);
  }

  // #408: a personal key lists its workspaces so an agent can pass an address
  // to --workspace.
  if (me.scope === "personal" && me.workspaces) {
    if (me.workspaces.length === 0) {
      lines.push("  Workspaces: none");
    } else {
      lines.push("  Workspaces:");
      for (const w of me.workspaces) {
        lines.push(`    ${w.name}  address: ${w.slug}  role: ${w.role}  ${workspaceAccess(w)}`);
      }
    }
  }
  if (defaultWorkspace) lines.push(`  ${formatDefaultWorkspaceLine(defaultWorkspace)}`);

  return lines.join("\n");
}
