import { createReadStream, readFileSync, readdirSync, statSync } from "node:fs";
import { Readable } from "node:stream";
import {
  basename,
  extname,
  join,
  relative,
  resolve as resolvePath,
  sep,
} from "node:path";
import {
  SharedropApiClient,
  SharedropApiError,
  type FinalizeBundleResponse,
  type FinalizeUploadResponse,
  type SameTitlePage,
  type SanitiserWarning,
  type SignUploadResponse,
  type UploadWarning,
} from "../client/api-client.js";
import { resolveAuth, resolveBaseUrl } from "../auth/resolve.js";
import { resolveWorkspace, staleDefaultHint, type WorkspaceChoice } from "../auth/workspace.js";
import { requireAuth, handleError } from "../output/errors.js";
import { isTTY, plain, plainAll, shouldOutputJson, toJson } from "../output/format.js";
import { startSpinner } from "../output/spinner.js";
import { resolveDestinationFolder } from "./folder.js";
import { resolveReservationTarget } from "./reservation.js";

/**
 * Filename→MIME map, kept aligned with `lib/uploads/types.ts` EXTENSION_TO_KIND
 * (7-69). Duplicated because the CLI is published as @sharedrop/cli and cannot
 * import from `@/lib/...` (Next.js app boundary).
 *
 * The server derives the page KIND from the extension (`detectKind`), so this
 * value is informational, it becomes the `upload.sign` correlation log entry
 * and the upload token's `mime` claim. We send the file's NATURAL, bare MIME
 * (no `; charset`: the uploads Worker 415s on parameters). A complete map keeps
 * uploads out of `application/octet-stream` and lets the CLI reject unsupported
 * files before the PUT (see `isSupportedUpload`).
 */
const EXTENSION_TO_MIME: Record<string, string> = {
  // HTML
  html: "text/html",
  htm: "text/html",
  // MHTML (single-file web archives)
  mhtml: "multipart/related",
  mht: "multipart/related",
  // Markdown
  md: "text/markdown",
  markdown: "text/markdown",
  // PDF
  pdf: "application/pdf",
  // JSON / JSONL
  json: "application/json",
  jsonl: "application/jsonl",
  // Images
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  apng: "image/apng",
  svg: "image/svg+xml",
  heic: "image/heic",
  heif: "image/heif",
  tif: "image/tiff",
  tiff: "image/tiff",
  // Video, Pro/Team only (allow-list: mp4/webm/mov/m4v). Kind gate is server-side.
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  m4v: "video/mp4",
  // Source code: rendered to syntax-highlighted HTML server-side (vj9). Free-tier.
  js: "text/javascript", mjs: "text/javascript", cjs: "text/javascript",
  jsx: "text/javascript", ts: "text/plain", tsx: "text/plain",
  py: "text/plain", go: "text/plain", rs: "text/plain", rb: "text/plain",
  java: "text/plain", c: "text/plain", cc: "text/plain", cpp: "text/plain",
  h: "text/plain", hpp: "text/plain", cs: "text/plain", php: "text/plain",
  swift: "text/plain", kt: "text/plain", kts: "text/plain",
  sh: "text/plain", bash: "text/plain", zsh: "text/plain",
  sql: "text/plain", yaml: "text/plain", yml: "text/plain",
  toml: "text/plain", ini: "text/plain", jsonc: "text/plain",
  css: "text/css", scss: "text/plain", less: "text/plain", xml: "application/xml",
  // Plain text (vj9). Free-tier.
  txt: "text/plain", log: "text/plain", text: "text/plain",
  // Office documents (wxj): doc (.docx) + sheet (.csv/.xlsx). Free-tier, v1.
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  csv: "text/csv",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

/**
 * Skill files are detected by FILENAME, not extension (mirrors detectKind):
 * `SKILL.md`, `*.skill.md`, `*.skill` → the "skill" kind.
 */
function isSkillFile(filename: string): boolean {
  const b = basename(filename).toLowerCase();
  return b === "skill.md" || b.endsWith(".skill.md") || b.endsWith(".skill");
}

function detectContentType(filename: string): string {
  if (isSkillFile(filename)) return "text/markdown";
  const ext = extname(filename).replace(/^\./, "").toLowerCase();
  return EXTENSION_TO_MIME[ext] ?? "application/octet-stream";
}

/** Sorted list of supported single-file extensions, for error messages. */
const SUPPORTED_EXTENSIONS = Object.keys(EXTENSION_TO_MIME).sort();

/**
 * True if the CLI recognises this filename as an uploadable single file.
 * Mirrors `lib/uploads/types.ts` detectKind acceptance (extension map + skill
 * filenames). Lets us reject unsupported files client-side before signing,
 * instead of burning a PUT and failing at finalize with `unsupported_file_type`.
 */
export function isSupportedUpload(filename: string): boolean {
  if (isSkillFile(filename)) return true;
  const ext = extname(filename).replace(/^\./, "").toLowerCase();
  return ext in EXTENSION_TO_MIME;
}

/**
 * Serveable bundle-asset extensions → the MIME sent on the wire (the bundle/sign
 * `content_type` and the matching PUT `Content-Type`). These are the extensions
 * the server's allowlist (lib/uploads/bundle-path.ts:ASSET_CONTENT_TYPES) accepts;
 * a file whose extension isn't here is skipped from a folder upload (the server
 * would reject the whole bundle otherwise: e.g. a stray .DS_Store or README.md).
 *
 * MUST be bare types with NO `; charset=…` parameter. The uploads Worker checks
 * the PUT against the signed token's `mime` claim by stripping parameters from
 * the actual header but comparing it against the VERBATIM claim, so a
 * charset-qualified value ("text/css; charset=utf-8") never matches the stripped
 * "text/css" and fails with `mime_mismatch`. (The server re-derives the stored
 * content-type from the extension at finalize, so charset isn't lost on serve.)
 */
const BUNDLE_ASSET_MIME: Record<string, string> = {
  js: "text/javascript",
  mjs: "text/javascript",
  css: "text/css",
  json: "application/json",
  map: "application/json",
  csv: "text/csv",
  txt: "text/plain",
  svg: "image/svg+xml",
  png: "image/png",
  apng: "image/apng",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  wasm: "application/wasm",
};

function bundleAssetMime(filename: string): string | undefined {
  const ext = extname(filename).replace(/^\./, "").toLowerCase();
  return BUNDLE_ASSET_MIME[ext];
}

/** True when a path points at an existing directory. */
export function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

async function readStdin(): Promise<Buffer> {
  if (process.stdin.isTTY) {
    throw new Error("No input on stdin. Use: cat file.html | sharedrop upload -");
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/**
 * Read HTML from a file path or stdin ("-"). Used by `update <id> <file>`
 * (kept as a back-compat export: update still uses the streamed pipeline
 * via `uploadFileStreamed` below for the file branch; this helper survives
 * for any caller that wants the raw HTML string).
 */
export async function readHtmlInput(file: string): Promise<string> {
  if (file === "-") {
    const buf = await readStdin();
    return buf.toString("utf-8");
  }
  try {
    const buf = readFileSync(file);
    return buf.toString("utf-8");
  } catch (err: unknown) {
    if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
      console.error(`Error: File not found: ${file}`);
      process.exit(6);
    }
    throw err;
  }
}

/** Default page title from a file path, matching upload/update behaviour. */
export function defaultTitle(file: string): string | undefined {
  if (file === "-") return undefined;
  const ext = extname(file);
  return basename(file, ext);
}

export interface PipelineOptions {
  title?: string;
  visibility?: "public" | "private" | "shared";
  mode?: "static" | "interactive";
  workspace?: string;
  pageId?: string;
  /**
   * #185: resolved destination folder id for a NEW upload (single file, or a
   * bundle since #383). Threaded into finalize as snake_case folder_id, and only on a new upload (a re-upload
   * with pageId never moves: the server ignores folder_id then).
   */
  folderId?: string;
  /**
   * #198: resolved reservation id for a NEW single-file upload claiming a
   * reserved address. Threaded into signUpload as snake_case reservation_id (the
   * claim rides the upload token); finalize is untouched. Mirrors the folderId
   * new-upload-only precedent: a re-upload (pageId) never claims a reservation.
   */
  reservationId?: string;
  /** Backoff sleep injection for retry tests. */
  sleep?: (ms: number) => Promise<void>;
}

const UPLOAD_MAX_ATTEMPTS = 4;
const UPLOAD_BACKOFF_CAP_MS = 30_000;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isNetworkFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code =
    error && typeof error === "object" && "code" in error
      ? String(error.code)
      : "";
  return (
    error instanceof TypeError ||
    /^(?:AbortError|TimeoutError|ECONNRESET|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|EPIPE|ETIMEDOUT)$/i.test(
      error.name || code,
    ) ||
    /\b(?:fetch failed|network|socket|timed? out|timeout|connection (?:closed|refused|reset))\b/i.test(
      error.message,
    )
  );
}

/** Retry an explicitly transient response, or a network-level failure during PUT. */
export function isRetryableUploadFailure(
  error: unknown,
  stage: "sign" | "put" | "finalize",
): boolean {
  if (error instanceof SharedropApiError) {
    if (stage === "finalize") {
      return error.response?.reason === "storage_unavailable";
    }
    return error.status === 503 || error.response?.retryable === true;
  }
  return stage === "put" && isNetworkFailure(error);
}

/**
 * #313: finalize answers 409 with `retryable: true` while another request owns
 * the page (`page_mutation_in_progress`: another replacement holds its storage
 * lease; `target_page_pending`: another finalize of the same token is still
 * running). Only the finalize call is repeated, with the same token and object
 * key: the bytes stay in quarantine and the token lasts 5 minutes, so nothing
 * is re-uploaded. Each wait honours Retry-After up to the per-wait cap, and the
 * loop stops at the attempt cap or when the next wait would pass the total
 * budget, rethrowing the last 409 so its reason and Retry-After reach output.
 */
export const FINALIZE_CONFLICT_MAX_ATTEMPTS = 5;
/** Floor per wait, so a Retry-After of 0 or a past date never fires retries back to back. */
export const FINALIZE_CONFLICT_MIN_WAIT_MS = 500;
export const FINALIZE_CONFLICT_MAX_WAIT_MS = 30_000;
export const FINALIZE_CONFLICT_TOTAL_WAIT_MS = 60_000;

function isRetryableFinalizeConflict(error: unknown): error is SharedropApiError {
  return (
    error instanceof SharedropApiError &&
    error.status === 409 &&
    error.response?.retryable === true
  );
}

export async function finalizeWithConflictRetry<T>(
  finalize: () => Promise<T>,
  sleep: (ms: number) => Promise<void> = defaultSleep,
): Promise<T> {
  let waitedMs = 0;
  for (let attempt = 1; ; attempt++) {
    try {
      return await finalize();
    } catch (error) {
      if (
        !isRetryableFinalizeConflict(error) ||
        attempt >= FINALIZE_CONFLICT_MAX_ATTEMPTS
      ) {
        throw error;
      }
      const delay = Math.max(
        FINALIZE_CONFLICT_MIN_WAIT_MS,
        Math.min(
          error.response?.retryAfterMs ?? 2 ** (attempt - 1) * 1000,
          FINALIZE_CONFLICT_MAX_WAIT_MS,
        ),
      );
      if (waitedMs + delay > FINALIZE_CONFLICT_TOTAL_WAIT_MS) throw error;
      waitedMs += delay;
      await sleep(delay);
    }
  }
}

function uploadRetryDelayMs(error: unknown, attempt: number): number {
  const retryAfter =
    error instanceof SharedropApiError ? error.response?.retryAfterMs : undefined;
  return Math.min(
    retryAfter ?? 2 ** (attempt - 1) * 1000,
    UPLOAD_BACKOFF_CAP_MS,
  );
}

/** A file left out of a folder bundle, with the reason (#383). */
export interface SkippedFile {
  path: string;
  reason: string;
}

/**
 * #383: what an upload or re-upload returns to the formatter, the JSON shape
 * agents read. Optional fields are absent only when an older server omits them.
 */
export interface UploadResult {
  url: string;
  full_url?: string;
  /** #491: absent when the server sends neither a title nor an address. */
  title?: string;
  page_id: string;
  kind?: string;
  mode?: string;
  visibility?: string;
  was_reupload?: boolean;
  version?: number;
  scripts_will_run?: boolean;
  external_resource_hosts?: string[];
  warnings?: UploadWarning[];
  same_title_pages?: SameTitlePage[];
  /** Bundles only. */
  skipped?: SkippedFile[];
  /** Kept for callers that still read the pre-#383 field. */
  sanitiser_warnings?: SanitiserWarning[];
}

/**
 * Map a finalize response to an UploadResult. `warnings` falls back to the
 * older `sanitiser_warnings`, and `was_reupload` to whether a page id was sent.
 */
function toUploadResult(
  result: FinalizeUploadResponse | FinalizeBundleResponse,
  options: PipelineOptions,
  fallbackTitle: string,
): UploadResult {
  // #491: a caller without pages:read gets neither back, and a local file name
  // is not the page's title.
  const title = result.title ?? (result.url ? (options.title ?? fallbackTitle) : undefined);
  return {
    url: result.url,
    // #271: the server's recipient URL (branded when the owner has a live
    // custom domain) travels with the result to the formatter.
    ...(result.full_url ? { full_url: result.full_url } : {}),
    ...(title === undefined ? {} : { title }),
    page_id: result.page_id,
    kind: result.kind,
    mode: result.mode,
    visibility: result.visibility,
    was_reupload: result.was_reupload ?? Boolean(options.pageId),
    version: result.version,
    scripts_will_run: result.scripts_will_run,
    external_resource_hosts: result.external_resource_hosts,
    warnings: result.warnings ?? result.sanitiser_warnings ?? [],
    ...(result.same_title_pages ? { same_title_pages: result.same_title_pages } : {}),
    ...(result.sanitiser_warnings?.length
      ? { sanitiser_warnings: result.sanitiser_warnings }
      : {}),
  };
}

/**
 * UPLOAD-07 streamed pipeline. Used by `upload` and `update <id> <file>`:
 *   1. sign: POST /api/upload/sign with filename/content_type/size_bytes
 *   2. PUT: streaming PUT to Worker (uploads.sharedrop.cloud) with
 *              duplex: "half" and explicit Content-Length
 *   3. final: POST /api/upload/finalize with the object_key + token
 *
 * Single locked path: no Buffer fallback, no fetch capability sniffing:
 * the engines.node >= 20.10.0 pin in packages/cli/package.json is the
 * executor's guarantee that streaming fetch with duplex: "half" is
 * available.
 */
export async function uploadFileStreamed(
  client: SharedropApiClient,
  filePath: string,
  options: PipelineOptions,
): Promise<UploadResult> {
  const file = await prepareSingleFile(filePath);
  const result = await signPutThen(client, file, options, (signed) =>
    finalizeWithConflictRetry(
      () =>
        client.finalizeUpload({
          object_key: signed.object_key,
          upload_token: signed.upload_token,
          title: options.title,
          visibility: options.visibility,
          // #383: no --mode sends no mode, so the server applies the account
          // default to a new page and keeps the current mode on a re-upload.
          ...(options.mode ? { mode: options.mode } : {}),
          workspace_id: options.workspace,
          page_id: options.pageId,
          ...(options.folderId && !options.pageId ? { folder_id: options.folderId } : {}),
        }),
      options.sleep ?? defaultSleep,
    ),
  );
  return toUploadResult(result, options, file.filename);
}

/** A single file read and classified for the streamed pipeline. */
export interface PreparedFile {
  createBodyStream: () => Readable;
  size_bytes: number;
  filename: string;
  content_type: string;
}

/** Resolve a path (or "-" for stdin) into what sign and PUT need. */
export async function prepareSingleFile(filePath: string): Promise<PreparedFile> {
  if (filePath === "-") {
    const buf = await readStdin();
    return {
      createBodyStream: () => Readable.from(buf),
      size_bytes: buf.byteLength,
      filename: "stdin.html",
      content_type: "text/html",
    };
  }
  const abs = resolvePath(filePath);
  let stat;
  try {
    stat = statSync(abs);
  } catch (err: unknown) {
    if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
      console.error(`Error: File not found: ${filePath}`);
      process.exit(6);
    }
    throw err;
  }
  // Guard the single-file path against a directory: streaming a dir into the
  // PUT body fails late with an opaque "fetch failed". `upload`, `update` and
  // `check` route folders to the bundle pipeline before reaching here.
  if (stat.isDirectory()) {
    throw new SharedropApiError(
      "UNSUPPORTED_INPUT",
      `"${filePath}" is a directory. Use \`sharedrop upload <folder>\` to upload it as a bundle; folder bundles aren't supported here.`,
      400,
    );
  }
  const filename = basename(abs);
  // Reject unsupported extensions client-side, before signing/PUT, otherwise
  // the file streams to storage and only fails at finalize with
  // `unsupported_file_type`, after burning bandwidth and quota checks.
  if (!isSupportedUpload(filename)) {
    throw new SharedropApiError(
      "UNSUPPORTED_FILE_TYPE",
      `Unsupported file type: ${filename}. Supported: ${SUPPORTED_EXTENSIONS.join(", ")}. (Upload a folder as an HTML bundle with \`sharedrop upload <folder>\`.)`,
      400,
    );
  }
  return {
    createBodyStream: () => createReadStream(abs),
    size_bytes: stat.size,
    filename,
    content_type: detectContentType(filename),
  };
}

/**
 * Sign, stream the bytes to quarantine, then run `finish` with the signed
 * coordinates: finalize for `upload`, lint for `check` (#383).
 */
export async function signPutThen<T>(
  client: SharedropApiClient,
  file: PreparedFile,
  options: PipelineOptions,
  finish: (signed: SignUploadResponse) => Promise<T>,
): Promise<T> {
  const sleep = options.sleep ?? defaultSleep;
  let lastError: unknown;

  // A Worker upload token is single-use and short-lived. Any transient failure
  // replays the entire sign -> PUT -> finalize sequence with fresh coordinates
  // and a fresh file stream, never the consumed token/body from the prior try.
  for (let attempt = 1; attempt <= UPLOAD_MAX_ATTEMPTS; attempt++) {
    let stage: "sign" | "put" | "finalize" = "sign";
    try {
      const signed = await client.signUpload({
        filename: file.filename,
        content_type: file.content_type,
        size_bytes: file.size_bytes,
        workspace: options.workspace,
        page_id: options.pageId,
        ...(options.reservationId ? { reservation_id: options.reservationId } : {}),
      });

      stage = "put";
      await client.streamUpload(
        signed.upload_url,
        signed.upload_token,
        file.createBodyStream(),
        file.content_type,
        file.size_bytes,
      );

      stage = "finalize";
      return await finish(signed);
    } catch (error) {
      lastError = error;
      if (
        attempt === UPLOAD_MAX_ATTEMPTS ||
        !isRetryableUploadFailure(error, stage)
      ) {
        throw error;
      }
      await sleep(uploadRetryDelayMs(error, attempt));
    }
  }

  throw lastError;
}

// ── Folder / bundle upload (#81) ──────────────────────────────────────────
//
// `sharedrop upload <dir>` ships a multi-file interactive page: one entry HTML
// (default index.html) plus its relative assets (css/js/images/fonts/data).
// Mirrors the dashboard + MCP `finalize_bundle` flow against the same server
// endpoints, so relative refs in the HTML keep resolving and JS runs without
// inlining anything.

/** A maximum that matches the server's MAX_BUNDLE_ASSETS (lib/uploads/bundle-path.ts). */
const MAX_BUNDLE_ASSETS = 100;
/** Bound pipeline-wide single-file re-signs below the server's 20/min sign limit. */
const BUNDLE_RESIGN_BUDGET = 8;

export interface BundleEntry {
  /** Path as referenced in the entry HTML / sent to finalize. Root is "index.html". */
  refPath: string;
  /** Absolute path on disk. */
  abs: string;
  /** MIME for the sign request + PUT Content-Type. */
  contentType: string;
  size: number;
}

/** Recursively collect every file under `dir`, returning POSIX paths relative to it. */
function walkFiles(dir: string): string[] {
  const out: string[] = [];
  const visit = (current: string) => {
    for (const dirent of readdirSync(current, { withFileTypes: true })) {
      const abs = join(current, dirent.name);
      if (dirent.isDirectory()) {
        visit(abs);
      } else if (dirent.isFile()) {
        out.push(relative(dir, abs).split(sep).join("/"));
      }
    }
  };
  visit(dir);
  return out;
}

export interface BundlePlan {
  entries: BundleEntry[];
  /** Files left out: hidden files, or a type that isn't a serveable bundle asset. */
  skipped: SkippedFile[];
}

/**
 * Plan a folder upload: resolve the entry HTML, classify every other file as a
 * serveable asset or skip it. Throws a clear validation error (no network) when
 * the entry is missing or the asset count exceeds the server cap.
 */
export function planBundleUpload(dir: string, entry: string): BundlePlan {
  const entryRel = entry.split(sep).join("/").replace(/^\.\//, "");
  const all = walkFiles(dir);

  const entryAbs = join(dir, entryRel);
  if (!all.includes(entryRel)) {
    throw new SharedropApiError(
      "VALIDATION_ERROR",
      `No "${entryRel}" found in ${dir}. A folder upload needs an entry HTML file. ` +
        `Name it index.html or pass --entry <file>.`,
      400,
    );
  }

  const entries: BundleEntry[] = [
    {
      refPath: "index.html",
      abs: entryAbs,
      contentType: "text/html",
      size: statSync(entryAbs).size,
    },
  ];
  const skipped: SkippedFile[] = [];

  for (const rel of all) {
    if (rel === entryRel) continue;
    // #383: hidden files and folders (.DS_Store, .git/, .env.json) never ship
    // in a public bundle, whatever their extension.
    if (rel.split("/").some((segment) => segment.startsWith("."))) {
      skipped.push({ path: rel, reason: "hidden file" });
      continue;
    }
    const contentType = bundleAssetMime(rel);
    if (!contentType) {
      skipped.push({ path: rel, reason: "unsupported file type" });
      continue;
    }
    const abs = join(dir, rel);
    entries.push({ refPath: rel, abs, contentType, size: statSync(abs).size });
  }

  const assetCount = entries.length - 1;
  if (assetCount > MAX_BUNDLE_ASSETS) {
    throw new SharedropApiError(
      "VALIDATION_ERROR",
      `Bundle has ${assetCount} assets; the limit is ${MAX_BUNDLE_ASSETS}.`,
      400,
    );
  }

  return { entries, skipped };
}

/**
 * Stream a folder bundle: batch-sign the manifest, PUT each file to its signed
 * Worker URL, then finalize into one page. Returns the same shape as
 * `uploadFileStreamed` so the caller's formatting is unchanged.
 */
export async function uploadBundleStreamed(
  client: SharedropApiClient,
  dir: string,
  entry: string,
  options: PipelineOptions,
): Promise<UploadResult & { skipped: SkippedFile[] }> {
  const absDir = resolvePath(dir);
  const { entries, skipped } = planBundleUpload(absDir, entry);
  const files = await signPutBundle(client, entries, options);

  // Step 3: finalize the bundle into one page.
  const result = await finalizeWithConflictRetry(
    () =>
      client.finalizeBundle({
        files,
        title: options.title,
        visibility: options.visibility,
        ...(options.mode ? { mode: options.mode } : {}),
        workspace_id: options.workspace,
        page_id: options.pageId,
        ...(options.folderId && !options.pageId ? { folder_id: options.folderId } : {}),
      }),
    options.sleep ?? defaultSleep,
  );

  return { ...toUploadResult(result, options, basename(absDir)), skipped };
}

/**
 * Steps 1 and 2 of a bundle: batch-sign the manifest and stream every file to
 * quarantine. Returns the finalize (or lint, #383) file manifest.
 */
export async function signPutBundle(
  client: SharedropApiClient,
  entries: BundleEntry[],
  options: PipelineOptions,
): Promise<Array<{ path: string; object_key: string; upload_token: string }>> {
  // Step 1: one batch sign for the whole manifest (single rate-limit charge).
  // On a re-upload (--page-id), pass page_id so sign exempts the page-count cap
  // (260703-pzs); bundle finalize re-checks the cap on its create branch.
  const signed = await client.signBundle({
    files: entries.map((e) => ({
      filename: basename(e.refPath),
      content_type: e.contentType,
      size_bytes: e.size,
    })),
    workspace: options.workspace,
    page_id: options.pageId,
  });
  let resignCalls = 0;

  // Step 2: stream each file to its own signed Worker URL.
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    let slot = signed.files[i];
    let lastError: unknown;
    const sleep = options.sleep ?? defaultSleep;

    // Retry only the failed bundle member. The first try uses its batch-signed
    // slot; every replay re-signs that one file and replaces its finalize token.
    for (let attempt = 1; attempt <= UPLOAD_MAX_ATTEMPTS; attempt++) {
      let stage: "sign" | "put" | "finalize" = "put";
      try {
        if (attempt > 1) {
          if (resignCalls >= BUNDLE_RESIGN_BUDGET) throw lastError;
          resignCalls += 1;
          stage = "sign";
          const refreshed = await client.signUpload({
            filename: basename(e.refPath),
            content_type: e.contentType,
            size_bytes: e.size,
            workspace: options.workspace,
            page_id: options.pageId,
          });
          slot = { filename: basename(e.refPath), ...refreshed };
        }
        stage = "put";
        await client.streamUpload(
          slot.upload_url,
          slot.upload_token,
          createReadStream(e.abs),
          e.contentType,
          e.size,
        );
        signed.files[i] = slot;
        lastError = undefined;
        break;
      } catch (error) {
        lastError = error;
        if (
          attempt === UPLOAD_MAX_ATTEMPTS ||
          !isRetryableUploadFailure(error, stage)
        ) {
          throw error;
        }
        await sleep(uploadRetryDelayMs(error, attempt));
      }
    }
    if (lastError) throw lastError;
  }

  return entries.map((e, i) => ({
    path: e.refPath,
    object_key: signed.files[i].object_key,
    upload_token: signed.files[i].upload_token,
  }));
}

export function formatUploadResult(
  result: UploadResult,
  baseUrl: string,
  opts: { json?: boolean },
): string {
  // #271: the server owns the recipient address (branded when the owner has a
  // live custom domain), so prefer its full_url. Fall back to baseUrl + the
  // relative path only for an older server that does not send one.
  // #491: a re-upload by a credential without pages:read gets no address back.
  const relative = result.url as string | undefined;
  const fullUrl =
    result.full_url ??
    (relative === undefined
      ? undefined
      : relative.startsWith("http")
        ? relative
        : `${baseUrl.replace(/\/$/, "")}${relative}`);
  // #383: warnings are always present; an older server only sends the
  // sanitiser's list.
  const warnings = result.warnings ?? result.sanitiser_warnings ?? [];

  if (shouldOutputJson(opts)) {
    return toJson({
      data: {
        id: result.page_id,
        title: result.title,
        url: result.url,
        full_url: fullUrl,
        kind: result.kind,
        mode: result.mode,
        visibility: result.visibility,
        was_reupload: result.was_reupload ?? false,
        version: result.version,
        scripts_will_run: result.scripts_will_run,
        external_resource_hosts: result.external_resource_hosts,
        warnings,
        ...(result.same_title_pages ? { same_title_pages: result.same_title_pages } : {}),
        ...(result.skipped ? { skipped: result.skipped } : {}),
      },
    });
  }
  if (warnings.length) {
    console.error(
      ["Warnings:", ...warnings.map((warning) => `  ${plain(warning.message)}`)].join("\n"),
    );
  }
  if (result.same_title_pages?.length) {
    console.error(
      [
        "Other pages with this title:",
        ...result.same_title_pages.map((page) => `  ${plain(page.full_url)}`),
      ].join("\n"),
    );
  }
  const { page_id, mode, version } = plainAll(result);
  return [
    ...(result.title === undefined ? [] : [plain(result.title)]),
    fullUrl === undefined
      ? "  Uploaded. Page details need the pages:read permission."
      : `  ${plain(fullUrl)}`,
    `  ID: ${page_id}`,
    // #383: the effective mode comes from the server, so a page that took the
    // account default (or kept its mode on a re-upload) says which it got.
    ...(mode ? [`  Mode: ${mode}`] : []),
    ...(version !== undefined ? [`  Version: ${version}`] : []),
  ].join("\n");
}

/**
 * Surface skipped bundle files in human mode so a missing asset isn't a silent
 * mystery. JSON output carries them in `data.skipped` instead.
 */
export function reportSkipped(skipped: SkippedFile[], opts: { json?: boolean }): void {
  if (skipped.length === 0 || shouldOutputJson(opts)) return;
  console.error(
    `Skipped ${skipped.length} file${skipped.length === 1 ? "" : "s"}: ${skipped
      .slice(0, 10)
      .map((f) => plain(`${f.path} (${f.reason})`))
      .join(", ")}${skipped.length > 10 ? "…" : ""}`,
  );
}

export async function uploadCommand(
  file: string,
  opts: {
    title?: string;
    visibility?: string;
    mode?: string;
    json?: boolean;
    workspace?: string;
    personal?: boolean;
    pageId?: string;
    entry?: string;
    folder?: string;
    to?: string;
  },
  globalOpts: { url?: string; token?: string } = {},
): Promise<void> {
  let ws: WorkspaceChoice | undefined;
  try {
    const auth = await resolveAuth(globalOpts.token, globalOpts.url);
    requireAuth(auth);

    const baseUrl = resolveBaseUrl(globalOpts.url);
    const client = new SharedropApiClient({ apiKey: auth.token, baseUrl });
    // #409: a re-upload (--page-id) or a claim (--to) keeps its target's own
    // workspace, which the server derives, so only an explicit --workspace is
    // sent. For --to, the default still picks where the slug is looked up.
    ws = resolveWorkspace(opts, baseUrl, auth.token, !opts.pageId);
    const lookupWorkspace = ws.workspace;
    const workspace = opts.to && ws.source !== "flag" ? undefined : ws.workspace;

    const replacing = Boolean(opts.pageId);
    // A directory uploads as a multi-file bundle; "-" and plain files stay on
    // the single-file streamed path.
    const bundle = file !== "-" && isDirectory(file);

    // #198: a reserved-address claim (--to) takes a single file and keeps the
    // folder it was reserved with. Reject the two conflicting combinations before
    // any bytes move, so a bad invocation fails fast (never a partial claim).
    if (opts.to && bundle) {
      throw new SharedropApiError(
        "VALIDATION_ERROR",
        "A reserved address takes a single file. Upload one file with --to, not a folder bundle.",
        400,
      );
    }
    if (opts.to && opts.folder) {
      throw new SharedropApiError(
        "VALIDATION_ERROR",
        "The reserved address keeps the folder chosen when it was reserved. Pass the folder at reserve time instead of using --folder here.",
        400,
      );
    }
    if (opts.to && opts.pageId) {
      throw new SharedropApiError(
        "VALIDATION_ERROR",
        "A reserved address claim always creates a new page. Use --to on its own, or --page-id on its own to replace an existing page.",
        400,
      );
    }

    // Resolve the reservation id up front (uuid used directly, else the caller's
    // reserved slugs are listed and matched). Any error aborts before signing.
    const reservationId = opts.to
      ? await resolveReservationTarget(client, opts.to, lookupWorkspace)
      : undefined;

    // Resolve the destination folder up front (uuid used directly, else a path is
    // walked/auto-created). Any error (notably FOLDERS_RESTRICTED) aborts the
    // upload before any bytes stream, never a silent root fallback (#185, D-A3).
    // #383: bundles honour it too (bundle finalize accepts folder_id).
    // #410: a workspace upload resolves the path in that workspace's tree.
    const folderId = opts.folder
      ? await resolveDestinationFolder(client, opts.folder, { workspace })
      : undefined;

    const useSpinner = isTTY() && !shouldOutputJson(opts);
    const spinner = useSpinner ? startSpinner(replacing ? "Updating..." : "Uploading...") : null;

    try {
      const pipelineOpts = {
        // Default the title from the filename only for a brand-new single file.
        // On a re-upload (`--page-id`) send no title so the server keeps the page's
        // existing title; bundles derive their title server-side too.
        title: opts.title || (opts.pageId || bundle ? undefined : defaultTitle(file)),
        visibility: opts.visibility as "public" | "private" | "shared" | undefined,
        mode: opts.mode as "static" | "interactive" | undefined,
        workspace,
        pageId: opts.pageId,
        folderId,
        reservationId,
      };

      let skipped: SkippedFile[] = [];
      let result: UploadResult;
      if (bundle) {
        const out = await uploadBundleStreamed(client, file, opts.entry ?? "index.html", pipelineOpts);
        skipped = out.skipped;
        result = out;
      } else {
        result = await uploadFileStreamed(client, file, pipelineOpts);
      }

      if (spinner) spinner.succeed(replacing ? "Updated" : "Uploaded");
      console.log(formatUploadResult(result, baseUrl, opts));
      // #198: confirm the claim landed on the reserved address (human mode only,
      // so machine/JSON output stays the plain upload result).
      if (reservationId && !shouldOutputJson(opts)) {
        console.log("Your reserved address is now live at the URL above.");
      }
      reportSkipped(skipped, opts);
    } catch (err) {
      if (spinner) spinner.fail(replacing ? "Update failed" : "Upload failed");
      throw err;
    }
  } catch (err) {
    handleError(err, opts, staleDefaultHint(err, ws));
  }
}
