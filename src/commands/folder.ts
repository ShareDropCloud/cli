import {
  SharedropApiClient,
  SharedropApiError,
  type FolderNode,
  type OwnerNode,
} from "../client/api-client.js";
import { resolveAuth, resolveBaseUrl } from "../auth/resolve.js";
import { resolveWorkspace, staleDefaultHint, type WorkspaceChoice } from "../auth/workspace.js";
import { requireAuth, handleError, statusToExitCode } from "../output/errors.js";
import {
  formatFolderAlreadyExists,
  formatFolderCreated,
  formatFolderDeleted,
  formatFolderList,
  formatFolderMoved,
  formatFolderNotEmpty,
  formatFolderRenamed,
  formatRestore,
  type FolderListRow,
} from "../output/format.js";

interface GlobalOpts {
  url?: string;
  token?: string;
}

/** Canonical UUID shape: a --folder value matching this is used as a folder_id directly. */
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Mirrors lib/pages/folder-tree.ts MAX_FOLDER_DEPTH. Duplicated because the CLI
 * is published as @sharedrop/cli and cannot import from `@/lib/...`. The server
 * enforces the authoritative depth check at create time; this is a fast local
 * guard so an obviously-too-deep path fails before any request.
 */
const MAX_FOLDER_DEPTH = 10;

/**
 * Split, trim, drop empties, and validate a slash path into folder-name segments,
 * mirroring the server's folderNameSchema (min 1, max 255, no control chars) and
 * the depth bound. Depth is checked BEFORE per-segment validation so a wildly
 * deep path fails fast. Throws a VALIDATION_ERROR (400) SharedropApiError.
 */
export function parseFolderSegments(path: string): string[] {
  const segments = path
    .split("/")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  if (segments.length === 0) {
    throw new SharedropApiError("VALIDATION_ERROR", "Folder path cannot be empty.", 400);
  }
  if (segments.length > MAX_FOLDER_DEPTH) {
    throw new SharedropApiError(
      "VALIDATION_ERROR",
      `Folder path cannot be deeper than ${MAX_FOLDER_DEPTH} levels.`,
      400,
    );
  }
  for (const seg of segments) {
    if (seg.length > 255) {
      throw new SharedropApiError(
        "VALIDATION_ERROR",
        `Folder name "${seg}" must be at most 255 characters.`,
        400,
      );
    }
    if (/[\x00-\x1f\x7f]/.test(seg)) {
      throw new SharedropApiError(
        "VALIDATION_ERROR",
        `Folder name "${seg}" cannot contain control characters.`,
        400,
      );
    }
  }
  return segments;
}

/**
 * Resolve a --folder value to a folder id. A uuid-shaped value is used directly.
 * Otherwise the slash path is walked against the caller's owner tree: existing
 * segments match case-insensitively; missing tail segments are created (when
 * `create`, the upload default). Any SharedropApiError during the walk (notably
 * FOLDERS_RESTRICTED on a free key) propagates UNCHANGED so the upload aborts and
 * never silently lands at root (D-A3, Pitfall 3).
 *
 * `create: false` (the list path) resolves an existing folder only and throws
 * FOLDER_NOT_FOUND on a miss, so a read never creates folders as a side effect.
 *
 * #410: `workspace` (id or address) walks and creates in that workspace's tree.
 */
export async function resolveDestinationFolder(
  client: SharedropApiClient,
  value: string,
  options: { create?: boolean; workspace?: string } = {},
): Promise<string> {
  const create = options.create ?? true;
  const trimmed = value.trim();
  if (UUID_RE.test(trimmed)) return trimmed;

  const segments = parseFolderSegments(trimmed);
  const { leafId } = await ensureFolderPath(client, segments, null, {
    create,
    pathLabel: trimmed,
    workspace: options.workspace,
  });
  return leafId;
}

/**
 * Walk `segments` down the caller's owner tree starting at `startParentId`
 * (root when null): existing segments match case-insensitively; missing tail
 * segments are created in order (unless `create` is false). Returns the leaf
 * folder id and the LAST-created node (`null` when the whole path already
 * existed, so callers can distinguish a fresh create from an idempotent hit).
 *
 * Shared by `resolveDestinationFolder` (the upload/list path) and
 * `folder create` (nested-path auto-create). Any SharedropApiError during the
 * walk, notably FOLDERS_RESTRICTED on a free key, propagates UNCHANGED so the
 * caller aborts and never silently lands at root. With `create: false` an
 * unknown segment throws FOLDER_NOT_FOUND and creates nothing.
 */
export async function ensureFolderPath(
  client: SharedropApiClient,
  segments: string[],
  startParentId: string | null,
  options: { create?: boolean; pathLabel?: string; workspace?: string } = {},
): Promise<{ leafId: string; created: FolderNode | null }> {
  const create = options.create ?? true;
  const pathLabel = options.pathLabel ?? segments.join("/");
  const workspace = options.workspace;

  // Read the target tree once and resolve as far as possible; POST only the
  // genuine misses (the create 409 has no id, so match existing via the tree).
  const me = await client.getMe();
  const { pages } = await client.listTree(me.username, workspace);
  const folders = pages.filter((n) => n.nodeType === "folder");

  let parentId: string | null = startParentId;
  let created: FolderNode | null = null;
  for (const segment of segments) {
    const match = folders.find(
      (f) => (f.parentId ?? null) === parentId && f.title.toLowerCase() === segment.toLowerCase(),
    );
    if (match) {
      parentId = match.id;
      continue;
    }
    if (!create) {
      throw new SharedropApiError(
        "FOLDER_NOT_FOUND",
        `Folder path "${pathLabel}" does not exist.`,
        404,
      );
    }
    const { folder } = await client.createFolder({ name: segment, parentId, workspace });
    parentId = folder.id;
    created = folder;
  }

  // segments is non-empty, so the loop set parentId to the leaf id.
  return { leafId: parentId as string, created };
}

/** Build an authed client from the resolved credentials + base URL. */
async function connect(
  globalOpts: GlobalOpts,
): Promise<{ client: SharedropApiClient; baseUrl: string; token: string }> {
  const auth = await resolveAuth(globalOpts.token, globalOpts.url);
  requireAuth(auth);
  const baseUrl = resolveBaseUrl(globalOpts.url, { flagToken: globalOpts.token });
  return {
    client: new SharedropApiClient({ apiKey: auth.token, baseUrl }),
    baseUrl,
    token: auth.token,
  };
}

/**
 * Reduce the owner tree to the direct folder children of `parentId` (root when
 * null), each carrying its direct-child count. The tree route returns one flat
 * node list, so counts are computed here (there is no per-parent endpoint).
 */
export function buildFolderRows(pages: OwnerNode[], parentId: string | null): FolderListRow[] {
  const childCount = new Map<string, number>();
  for (const node of pages) {
    if (node.parentId) {
      childCount.set(node.parentId, (childCount.get(node.parentId) ?? 0) + 1);
    }
  }
  return pages
    .filter((n) => n.nodeType === "folder" && (n.parentId ?? null) === parentId)
    .map((f) => ({ id: f.id, name: f.title, items: childCount.get(f.id) ?? 0 }));
}

export async function folderCreateCommand(
  name: string,
  opts: { parent?: string; workspace?: string; personal?: boolean; json?: boolean },
  globalOpts: GlobalOpts = {},
): Promise<void> {
  let ws: WorkspaceChoice | undefined;
  try {
    const { client, baseUrl, token } = await connect(globalOpts);
    // #410: the target space follows the default workspace precedence; a
    // --parent must be a folder in that same space.
    ws = resolveWorkspace(opts, baseUrl, token);
    // A slash path auto-creates each missing segment (parity with `upload
    // --folder`); a single-segment name is the common one-folder case. When the
    // whole path already exists nothing is created and we print an idempotent
    // "already exists" line (exit 0).
    const segments = parseFolderSegments(name);
    const { leafId, created } = await ensureFolderPath(client, segments, opts.parent ?? null, {
      workspace: ws.workspace,
    });
    if (created) {
      console.log(formatFolderCreated(created, opts));
    } else {
      console.log(formatFolderAlreadyExists(name, leafId, opts));
    }
  } catch (err) {
    handleError(err, opts, staleDefaultHint(err, ws));
  }
}

export async function folderRenameCommand(
  id: string,
  newName: string,
  opts: { json?: boolean },
  globalOpts: GlobalOpts = {},
): Promise<void> {
  try {
    const { client } = await connect(globalOpts);
    const { folder } = await client.updateFolder(id, { name: newName });
    console.log(formatFolderRenamed(id, folder?.name ?? newName, opts));
  } catch (err) {
    handleError(err, opts);
  }
}

export async function folderMoveCommand(
  id: string,
  opts: { parent?: string; root?: boolean; json?: boolean },
  globalOpts: GlobalOpts = {},
): Promise<void> {
  try {
    // Exactly one destination: --parent <id> or --root. Reject before auth so a
    // bad flag combo fails fast with a clear validation message.
    if (Boolean(opts.parent) === Boolean(opts.root)) {
      throw new SharedropApiError(
        "VALIDATION_ERROR",
        "Specify exactly one destination: --parent <id> or --root.",
        400,
      );
    }
    const { client } = await connect(globalOpts);
    const parentId = opts.root ? null : (opts.parent as string);
    await client.updateFolder(id, { parentId });
    console.log(formatFolderMoved(id, parentId, opts));
  } catch (err) {
    handleError(err, opts);
  }
}

export async function folderListCommand(
  opts: { parent?: string; workspace?: string; personal?: boolean; json?: boolean },
  globalOpts: GlobalOpts = {},
): Promise<void> {
  let ws: WorkspaceChoice | undefined;
  try {
    const { client, baseUrl, token } = await connect(globalOpts);
    ws = resolveWorkspace(opts, baseUrl, token);
    // No per-parent folder endpoint: read the target tree (personal, or the
    // workspace's with #410) and filter client-side. The username comes from
    // whoami (one extra call).
    const me = await client.getMe();
    const { pages } = await client.listTree(me.username, ws.workspace);
    const rows = buildFolderRows(pages, opts.parent ?? null);
    console.log(formatFolderList(rows, opts));
  } catch (err) {
    handleError(err, opts, staleDefaultHint(err, ws));
  }
}

export async function folderDeleteCommand(
  id: string,
  opts: { force?: boolean; json?: boolean },
  globalOpts: GlobalOpts = {},
): Promise<void> {
  try {
    const { client } = await connect(globalOpts);
    const res = await client.deleteFolder(id, Boolean(opts.force));
    console.log(formatFolderDeleted(id, res, opts));
  } catch (err) {
    // A non-empty folder without --force refuses with the descendant counts and
    // a --force hint, then exits non-zero (parity with UI + MCP, D-A2).
    if (err instanceof SharedropApiError && err.code === "FOLDER_NOT_EMPTY") {
      console.error(formatFolderNotEmpty(id, err.details, opts));
      process.exit(statusToExitCode(err.status));
    }
    handleError(err, opts);
  }
}

export async function folderRestoreCommand(
  id: string,
  opts: { json?: boolean },
  globalOpts: GlobalOpts = {},
): Promise<void> {
  try {
    const { client } = await connect(globalOpts);
    const res = await client.restoreNode(id);
    console.log(formatRestore(id, res, opts));
  } catch (err) {
    handleError(err, opts);
  }
}
