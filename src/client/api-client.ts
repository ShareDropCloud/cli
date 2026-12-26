import type {
  V1Page, V1PageVersion, V1ShareGrant, V1Pagination, V1MeResponse,
  V1SuccessResponse, V1ListResponse, V1ErrorResponse,
  ListParams,
  BillingErrorEnvelope,
  Reservation, CreateReservationBody,
  TrashEmptyResult,
  EphemeralLink, CreateEphemeralLinkBody, EphemeralLinkPeopleResult,
  PersonalLink, CreatePersonalLinkBody, UpdatePersonalLinkBody, PersonalLinkOpen,
  Workspace,
  SharedPage,
} from "./types.js";
import { cliVersion, noteLatestVersion, UPGRADE_COMMAND } from "./version.js";

/**
 * Billing-error codes that carry a `BillingErrorEnvelope` payload (Phase 12).
 * When the response body's `error.code` is one of these, the parsed envelope
 * is attached to the thrown `SharedropApiError` so `handleError` can render
 * the friendly 402 block (or emit the verbatim envelope in --json mode).
 *
 * #126: `FILE_SIZE_EXCEEDED` (a 402 from /api/upload/sign) now carries the
 * full envelope (price + upgradeUrl) and joins the set so the CLI renders its
 * upsell consistently with the other capacity codes.
 */
// #334: PAYMENT_REQUIRED (the billing-lock write refusal) is deliberately
// ABSENT. It is not a capacity error and has nothing to upsell, so it takes the
// plain code + message path instead of the envelope's pricing block.
const BILLING_CODES = new Set([
  "STORAGE_LIMIT",
  "TIER_LIMIT",
  "SEAT_LIMIT",
  "FILE_SIZE_EXCEEDED",
]);

// Control-plane JSON calls should not hang forever, but streamed uploads and
// downloads may legitimately run for much longer. Every JSON fetch below gets a
// fresh 60s connect-inclusive deadline; byte-streaming fetches intentionally do
// not use this helper.
const JSON_REQUEST_TIMEOUT_MS = 60_000;

/** #502: far beyond any real trash, so a faulty server cannot keep `trash list` asking. */
const MAX_TRASH_PAGES = 250;

function jsonRequestSignal(signal?: AbortSignal | null): AbortSignal {
  return signal ?? AbortSignal.timeout(JSON_REQUEST_TIMEOUT_MS);
}

export interface SharedropApiErrorResponse {
  downloadUrl?: string;
  reason?: string;
  requestId?: string;
  retryable?: boolean;
  retryAfterMs?: number;
}

function responseField(body: unknown, key: string): unknown {
  if (!body || typeof body !== "object") return undefined;
  const record = body as Record<string, unknown>;
  if (record[key] !== undefined) return record[key];
  const nested = record.error;
  if (nested && typeof nested === "object" && !Array.isArray(nested)) {
    return (nested as Record<string, unknown>)[key];
  }
  return undefined;
}

function parseRetryAfterMs(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

function errorResponseDetails(res: Response, body: unknown): SharedropApiErrorResponse {
  const downloadUrl = responseField(body, "download_url");
  const reason = responseField(body, "reason");
  const requestId = responseField(body, "request_id");
  const retryable = responseField(body, "retryable");
  return {
    ...(typeof downloadUrl === "string" ? { downloadUrl } : {}),
    ...(typeof reason === "string" ? { reason } : {}),
    ...(typeof requestId === "string" ? { requestId } : {}),
    ...(typeof retryable === "boolean" ? { retryable } : {}),
    ...(parseRetryAfterMs(res.headers?.get?.("retry-after") ?? null) !== undefined
      ? { retryAfterMs: parseRetryAfterMs(res.headers?.get?.("retry-after") ?? null) }
      : {}),
  };
}

/**
 * #490: every request to the Sharedrop API goes through here. It names this
 * CLI's version, keeps the latest version the server names, and turns a 426
 * (this CLI is too old) into one clear error. Byte transfers at a signed
 * address do not use it.
 */
async function apiFetch(url: string, init: RequestInit): Promise<Response> {
  const res = await fetch(url, {
    ...init,
    headers: { ...(init.headers as Record<string, string>), "X-Sharedrop-Cli": cliVersion() },
  });
  if (res.status === 426) {
    // Never the server's text: it could name a command of its own to run.
    throw new SharedropApiError(
      "CLI_UPGRADE_REQUIRED",
      `This version of the sharedrop CLI is too old. Upgrade with: ${UPGRADE_COMMAND}`,
      426,
    );
  }
  // A download that redirects to storage names none; keep the one already seen.
  const latest = res.headers?.get?.("x-sharedrop-cli-latest");
  if (latest) noteLatestVersion(latest);
  return res;
}

/**
 * #383: finalize answers 401 with code "upload_token_invalid" when the
 * short-lived upload token fails verification, and 401 "Unauthorized" (no
 * code) when the API token is rejected. Older servers send only the
 * "Invalid token" text, so that stays as the fallback.
 */
function uploadTokenRejected(status: number, body: unknown): boolean {
  if (status !== 401 || !body || typeof body !== "object") return false;
  const b = body as { error?: unknown; code?: unknown };
  return b.code === "upload_token_invalid" || b.error === "Invalid token";
}

// ─── UPLOAD-07 streamed-upload types ──────────────────────────────────────

export interface SignUploadParams {
  filename: string;
  content_type: string;
  size_bytes: number;
  workspace?: string;
  /** Set on a re-upload; exempts the sign page-count cap (260703-pzs). */
  page_id?: string;
  /**
   * #198 (RES-ME-1): claims a reserved address on a NEW upload. Mutually
   * exclusive with page_id: the sign route rejects both together with
   * reservation_claim_conflict. Flows into the sign body via JSON.stringify
   * with no signUpload method change.
   */
  reservation_id?: string;
}

export interface SignUploadResponse {
  upload_url: string;
  upload_token: string;
  finalize_url: string;
  object_key: string;
}

export interface FinalizeUploadParams {
  object_key: string;
  upload_token: string;
  title?: string;
  visibility?: "public" | "private" | "shared";
  mode?: "static" | "interactive";
  /** Finalize reads workspace_id (sign reads workspace); it must match the token's scope. */
  workspace_id?: string;
  page_id?: string;
  /**
   * #185: destination folder for a NEW upload (snake_case; the finalize route
   * validates it is an owned live folder and gates on Pro). Ignored by the
   * server on a re-upload (page_id set), so the caller must not send it then.
   */
  folder_id?: string;
}

export interface SanitiserWarning {
  code: "removed_tag" | "removed_attribute";
  detail: string;
  count: number;
  message: string;
}

/**
 * #383: the top-level `warnings` array on finalize (and lint) carries the
 * sanitiser codes plus `images_extracted` and `external_refs_block_scripts`.
 */
export interface UploadWarning {
  code: SanitiserWarning["code"] | "images_extracted" | "external_refs_block_scripts";
  detail: string;
  count: number;
  message: string;
}

/** #383: an existing page with the same title, sent only for a new page. */
export interface SameTitlePage {
  id: string;
  full_url: string;
  updated_at: string;
}

/**
 * #383 fields shared by single and bundle finalize. Optional because an older
 * server omits them; the CLI fills `warnings` and `was_reupload` itself then.
 */
export interface FinalizeResultFields {
  title?: string;
  was_reupload?: boolean;
  version?: number;
  scripts_will_run?: boolean;
  external_resource_hosts?: string[];
  warnings?: UploadWarning[];
  /** Present only on the new-page branch. */
  same_title_pages?: SameTitlePage[];
}

export interface FinalizeUploadResponse extends FinalizeResultFields {
  url: string;
  /** #271, absolute recipient URL from the server: the owner's branded share
   *  hostname when they have a live custom domain and the page is eligible,
   *  otherwise the standard Sharedrop address. Older servers omit it. */
  full_url?: string;
  page_id: string;
  slug: string;
  visibility: string;
  mode: string;
  kind: string;
  contentType: string;
  sanitiser_warnings?: SanitiserWarning[];
}

// ─── #383 pre-check (lint) types ──────────────────────────────────────────

/**
 * POST /api/upload/lint body: the single finalize body's upload-token fields
 * plus the options that change the result. Lint never publishes.
 */
export interface LintUploadParams {
  object_key: string;
  upload_token: string;
  title?: string;
  mode?: "static" | "interactive";
  workspace_id?: string;
  page_id?: string;
  slides?: boolean;
}

/** POST /api/upload/bundle/lint body: the bundle finalize body's file fields. */
export interface LintBundleParams {
  files: Array<{ path: string; object_key: string; upload_token: string }>;
  title?: string;
  mode?: "static" | "interactive";
  workspace_id?: string;
  page_id?: string;
}

/** 200 response from either lint endpoint (bundle lint adds `files`). */
export interface LintResponse {
  kind: string;
  mode_effective: string;
  detected_slides: boolean;
  size_ok: boolean;
  size_bytes: number;
  size_limit_bytes: number;
  title: string;
  warnings: UploadWarning[];
  images_extracted: number;
  external_resource_hosts: string[];
  scripts_would_run: boolean;
  same_title_pages: SameTitlePage[];
  would_change: boolean;
  /** Bundle lint only: number of files in the bundle. */
  files?: number;
}

// ─── Bundle (folder) upload types: Epic 2 / #81, #90 ─────────────────────

export interface SignBundleParams {
  files: Array<{ filename: string; content_type: string; size_bytes: number }>;
  workspace?: string;
  /** Set on a bundle re-upload; exempts the sign page-count cap (260703-pzs). */
  page_id?: string;
}

export interface SignBundleResponse {
  /** Index-aligned with the request `files`: one signed slot per file. */
  files: Array<{
    filename: string;
    upload_url: string;
    upload_token: string;
    object_key: string;
  }>;
  finalize_url: string;
}

export interface FinalizeBundleParams {
  /** Exactly one file must have path "index.html"; the rest are assets. */
  files: Array<{ path: string; object_key: string; upload_token: string }>;
  title?: string;
  visibility?: "public" | "private" | "shared";
  mode?: "static" | "interactive";
  workspace_id?: string;
  page_id?: string;
  /**
   * #383: destination folder for a NEW bundle, same rules as single finalize's
   * folder_id (owned live folder, Pro gate). Not sent on a re-upload.
   */
  folder_id?: string;
}

export interface FinalizeBundleResponse extends FinalizeResultFields {
  url: string;
  /** #271: absolute recipient URL from the server (branded when the owner has
   *  a live custom domain). Older servers omit it. */
  full_url?: string;
  page_id: string;
  slug: string;
  visibility: string;
  mode: string;
  kind: string;
  assets: number;
  was_reupload?: boolean;
  sanitiser_warnings?: SanitiserWarning[];
}

// ─── #207 archive (large-artifact) multipart types ────────────────────────
//
// The archive control plane is the one-decision-point contract: POST create
// returns a transport PLAN the client follows. Small archives ride the same
// single sign->PUT->finalize path as a normal upload; large ones run presigned
// multipart direct to R2. These wire shapes mirror app/api/archives/* verbatim.

export interface ArchiveCreateParams {
  filename: string;
  size_bytes: number;
  workspace?: string;
  /** Resolved destination folder id (path -> id resolved client-side). */
  folder_id?: string;
  /** #198: claims a reserved address; the claim itself fires at complete. */
  reservation_id?: string;
  /** #207: store ANY file as a blob (skip the server's archive-extension check). */
  as_archive?: boolean;
}

/** Small-archive plan: today's single Worker PUT + finalize (backward compatible). */
export interface ArchiveSinglePlan {
  transport: "single";
  upload_url: string;
  upload_token: string;
  finalize_url: string;
  object_key: string;
}

/** Large-archive plan: presigned multipart direct to R2. NO part URLs (front-load ban). */
export interface ArchiveMultipartPlan {
  transport: "multipart";
  page_id: string;
  upload_id: string;
  part_size_bytes: number;
  part_count: number;
  sign_parts_url: string;
  complete_url: string;
  abort_url: string;
  effective_cap_bytes?: number;
}

export type ArchiveCreatePlan = ArchiveSinglePlan | ArchiveMultipartPlan;

export interface ArchiveSignPartsResult {
  /** Fresh presigned UploadPart URLs for the requested (outstanding) parts. */
  parts: Array<{ part_number: number; url: string }>;
  /** Parts R2 already received (full list, drives resume). */
  uploaded: Array<{ part_number: number; etag: string }>;
  part_size_bytes: number;
}

export interface ArchiveCompleteResult {
  page: { id: string; slug: string; kind: string; status: string; file_size: number };
  download_url: string;
}

export class SharedropApiError extends Error {
  constructor(
    public code: string,
    message: string,
    public status: number,
    /** Populated only when status === 402 and code ∈ BILLING_CODES. */
    public envelope?: BillingErrorEnvelope["error"],
    /**
     * #185: the folder-delete 409 (`FOLDER_NOT_EMPTY`) carries the descendant
     * counts so the command layer can print the refusal ("N page(s), M
     * folder(s)") and prompt for --force. Additive; unused by other codes.
     */
    public details?: { pages: number; folders: number },
    /** Retry/correlation fields returned by the API or uploads Worker. */
    public response?: SharedropApiErrorResponse,
  ) {
    super(message);
    this.name = "SharedropApiError";
  }
}

// ─── #185 folder tree types (flat-body routes) ────────────────────────────
//
// The folder / trash / move / tree routes return FLAT JSON bodies, not the v1
// { data } envelope. These local shapes describe just the fields the CLI reads.

/** A folder node as returned by POST /api/folders ({ folder }). */
export interface FolderNode {
  id: string;
  name: string;
  title: string;
  parentId: string | null;
  path: string;
  nodeType: string;
  /** #410: the folder's workspace; null for a personal folder. Older servers omit it. */
  workspaceId?: string | null;
  createdAt: string;
}

/**
 * An owner-tree node from GET /api/tree/:username ({ pages }). Both folders and
 * pages carry the flat nesting fields; only the ones the CLI filters/lists on
 * are typed here (the serializer returns more).
 */
export interface OwnerNode {
  id: string;
  slug?: string;
  title: string;
  nodeType: "page" | "folder";
  parentId: string | null;
  path: string | null;
  sortOrder?: number;
  // Present on page rows (serializeOwnerPage). Optional so folder rows and older
  // servers stay assignable; the list-in-folder path reads them when present.
  mode?: string;
  visibility?: string;
  fileSize?: number;
  // #271: the recipient-facing URL the server built for this page. Branded when
  // the owner has a live custom domain and the page is eligible, standard
  // otherwise. Optional so folder rows and older servers stay assignable.
  fullUrl?: string | null;
  // #410: the page's /<owner>/<slug> path from the server (page rows only).
  url?: string;
  createdAt?: string;
  updatedAt?: string;
}

/** A trashed row from GET /api/trash ({ items, nextCursor? }). */
export interface TrashItem {
  id: string;
  title: string;
  nodeType: string;
  parentId: string | null;
  path: string;
  deletedAt: string | null;
  kind: string;
  fileSize: number;
}

/** `?a=1&b=2` from the values that are set, or an empty string. */
function queryString(params: Record<string, string | undefined>): string {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value) qs.set(key, value);
  }
  const s = qs.toString();
  return s ? `?${s}` : "";
}

export class SharedropApiClient {
  private baseUrl: string;
  private apiKey: string;

  constructor(config: { apiKey: string; baseUrl: string }) {
    this.apiKey = config.apiKey;
    this.baseUrl = config.baseUrl;
  }

  private async request<T>(path: string, options: RequestInit = {}): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const res = await apiFetch(url, {
      ...options,
      signal: jsonRequestSignal(options.signal),
      headers: {
        "Authorization": `Bearer ${this.apiKey}`,
        ...options.headers,
      },
    });

    const body = await res.json() as V1SuccessResponse<T> | V1ErrorResponse;

    if (!res.ok) {
      const errorBody = body as V1ErrorResponse;
      const error = errorBody.error || { code: "UNKNOWN", message: res.statusText };
      const envelope = BILLING_CODES.has(error.code)
        ? (error as unknown as BillingErrorEnvelope["error"])
        : undefined;
      throw new SharedropApiError(
        error.code,
        error.message,
        res.status,
        envelope,
        undefined,
        errorResponseDetails(res, body),
      );
    }

    return (body as V1SuccessResponse<T>).data;
  }

  private async requestList<T>(path: string): Promise<{ data: T[]; pagination: V1Pagination }> {
    const url = `${this.baseUrl}${path}`;
    const res = await apiFetch(url, {
      signal: jsonRequestSignal(),
      headers: { "Authorization": `Bearer ${this.apiKey}` },
    });

    const body = await res.json() as V1ListResponse<T> | V1ErrorResponse;

    if (!res.ok) {
      const errorBody = body as V1ErrorResponse;
      const error = errorBody.error || { code: "UNKNOWN", message: res.statusText };
      const envelope = BILLING_CODES.has(error.code)
        ? (error as unknown as BillingErrorEnvelope["error"])
        : undefined;
      throw new SharedropApiError(
        error.code,
        error.message,
        res.status,
        envelope,
        undefined,
        errorResponseDetails(res, body),
      );
    }

    const listBody = body as V1ListResponse<T>;
    return { data: listBody.data, pagination: listBody.pagination };
  }

  private async requestVoid(path: string, options: RequestInit = {}): Promise<void> {
    const url = `${this.baseUrl}${path}`;
    const res = await apiFetch(url, {
      ...options,
      signal: jsonRequestSignal(options.signal),
      headers: {
        "Authorization": `Bearer ${this.apiKey}`,
        ...options.headers,
      },
    });

    if (!res.ok) {
      const body = await res.json() as V1ErrorResponse;
      const error = body.error || { code: "UNKNOWN", message: res.statusText };
      const envelope = BILLING_CODES.has(error.code)
        ? (error as unknown as BillingErrorEnvelope["error"])
        : undefined;
      throw new SharedropApiError(
        error.code,
        error.message,
        res.status,
        envelope,
        undefined,
        errorResponseDetails(res, body),
      );
    }
  }

  async listPages(params?: ListParams): Promise<{ data: V1Page[]; pagination: V1Pagination }> {
    const queryParams = new URLSearchParams();
    if (params?.workspace) queryParams.set("workspace_id", params.workspace);
    if (params?.limit) queryParams.set("limit", String(params.limit));
    if (params?.cursor) queryParams.set("cursor", params.cursor);
    if (params?.search) queryParams.set("search", params.search);

    const qs = queryParams.toString();
    return this.requestList<V1Page>(`/api/v1/pages${qs ? `?${qs}` : ""}`);
  }

  async getPage(pageId: string): Promise<V1Page> {
    return this.request<V1Page>(`/api/v1/pages/${pageId}`);
  }

  async updatePage(pageId: string, updates: { title?: string; slug?: string; visibility?: string }): Promise<V1Page> {
    return this.request<V1Page>(
      `/api/v1/pages/${pageId}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(updates),
      }
    );
  }

  async deletePage(pageId: string): Promise<void> {
    return this.requestVoid(
      `/api/v1/pages/${pageId}`,
      { method: "DELETE" }
    );
  }

  /**
   * #139: download a page's complete artefact as a zip. The response body is
   * BINARY (application/zip), so this bypasses the JSON `request` helper and
   * returns a Buffer. On error the body is the JSON v1 error envelope; map it to
   * SharedropApiError (same shape as requestVoid) so handleError picks the right
   * exit code.
   */
  async downloadPage(pageId: string): Promise<Buffer> {
    const res = await apiFetch(`${this.baseUrl}/api/v1/pages/${pageId}/download`, {
      headers: { "Authorization": `Bearer ${this.apiKey}` },
    });

    if (!res.ok) {
      const body = await res.json().catch(() => ({})) as Partial<V1ErrorResponse>;
      const error = body.error || { code: "UNKNOWN", message: res.statusText };
      throw new SharedropApiError(error.code, error.message, res.status);
    }

    return Buffer.from(await res.arrayBuffer());
  }

  /**
   * #207: download an ARCHIVE-kind page's RAW bytes. GET /api/archives/:id/download
   * responds 302 to a short-TTL presigned R2 GetObject URL (forced
   * application/octet-stream + attachment). We follow the redirect with the
   * DEFAULT redirect mode: undici (Node's fetch) strips the Authorization header
   * on a cross-origin redirect per the fetch spec, so auto-following the 302 to
   * the presigned R2 URL never leaks the sharedrop token, no manual-redirect
   * dance needed. Distinct from downloadPage (which zips PAGES-bucket objects and
   * 404s for an archive, since an archive has none).
   *
   * Errors here are FLAT ({ error: "Not found" }, error is a STRING), unlike the
   * v1 envelope, so map both shapes into SharedropApiError.
   */
  /**
   * #207: open an archive download as a STREAM. The route 302-redirects to a
   * presigned octet-stream R2 URL (fetch follows it); we return the OK Response so
   * the caller can pipe `res.body` straight to disk. A 10 GB archive must never be
   * buffered in memory (Fable #9), so this deliberately does NOT return a Buffer.
   * Errors are decoded from the JSON body exactly as before.
   */
  async openArchiveDownload(pageId: string): Promise<Response> {
    const res = await apiFetch(`${this.baseUrl}/api/archives/${pageId}/download`, {
      headers: { "Authorization": `Bearer ${this.apiKey}` },
    });

    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as {
        error?: unknown;
      };
      const errField = body.error;
      if (errField && typeof errField === "object" && "code" in errField) {
        // v1-envelope shape ({ code, message }), same handling as downloadPage.
        const e = errField as { code: string; message: string };
        throw new SharedropApiError(e.code, e.message, res.status);
      }
      // Flat shape ({ error: "string" }), the archive route's default.
      const msg = typeof errField === "string" ? errField : res.statusText;
      const code =
        res.status === 404
          ? "NOT_FOUND"
          : res.status === 429
            ? "RATE_LIMIT_EXCEEDED"
            : "UNKNOWN";
      throw new SharedropApiError(code, msg, res.status);
    }

    return res;
  }

  /**
   * #140: fetch a page's RAW content via token handoff. Two steps: mint a
   * short-lived signed `fetch_url` from the v1 API (JSON envelope: `request`
   * maps any error envelope to SharedropApiError), then HTTP GET that URL (the
   * token is in the URL, no auth header) and return the raw bytes as a Buffer.
   * Distinct from `downloadPage`, which returns a zip of the whole artefact.
   */
  async fetchPage(pageId: string): Promise<Buffer> {
    const mint = await this.request<{
      fetch_url: string;
      expires_at: string;
      content_type: string;
      mode: string;
      size: number;
    }>(`/api/v1/pages/${pageId}/fetch`);

    const res = await fetch(mint.fetch_url);
    if (!res.ok) {
      throw new SharedropApiError(
        "FETCH_FAILED",
        `Failed to fetch page content (HTTP ${res.status})`,
        res.status,
      );
    }
    return Buffer.from(await res.arrayBuffer());
  }

  /** #418: a page's versions, the live one first. */
  async listVersions(pageId: string): Promise<V1PageVersion[]> {
    return this.request<V1PageVersion[]>(
      `/api/v1/pages/${encodeURIComponent(pageId)}/versions`,
    );
  }

  /**
   * #418: open one version's exact original as a STREAM (a version number,
   * "latest", or a selector from listVersions). Like openArchiveDownload it
   * returns the OK Response so the caller pipes `res.body` to disk; the file
   * is never buffered in memory. Errors are the v1 envelope.
   */
  async openVersionDownload(pageId: string, version: string): Promise<Response> {
    const res = await apiFetch(
      `${this.baseUrl}/api/v1/pages/${encodeURIComponent(pageId)}/versions/${encodeURIComponent(version)}/download`,
      { headers: { "Authorization": `Bearer ${this.apiKey}` } },
    );
    if (!res.ok) {
      const body = await res.json().catch(() => ({})) as Partial<V1ErrorResponse>;
      const error = body.error || { code: "UNKNOWN", message: res.statusText };
      throw new SharedropApiError(
        error.code,
        error.message,
        res.status,
        undefined,
        undefined,
        errorResponseDetails(res, body),
      );
    }
    return res;
  }

  async sharePage(pageId: string, email: string): Promise<V1ShareGrant> {
    return this.request<V1ShareGrant>(
      `/api/v1/pages/${pageId}/share`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email }),
      }
    );
  }

  async getMe(): Promise<V1MeResponse> {
    return this.request<V1MeResponse>("/api/v1/me");
  }

  /**
   * #408: the caller's workspaces. A server from before #408 has no such route
   * and answers 404 (often with an HTML page), so that maps to a clear message.
   */
  async listWorkspaces(): Promise<{ workspaces: Workspace[] }> {
    const res = await apiFetch(`${this.baseUrl}/api/v1/workspaces`, {
      signal: jsonRequestSignal(),
      headers: { "Authorization": `Bearer ${this.apiKey}` },
    });
    if (res.status === 404) {
      throw new SharedropApiError(
        "NOT_SUPPORTED",
        "This Sharedrop server cannot list workspaces yet. Update the server, or find the workspace address in its settings.",
        404,
      );
    }
    const body = (await res.json().catch(() => ({}))) as
      | V1SuccessResponse<{ workspaces: Workspace[] }>
      | Partial<V1ErrorResponse>;
    if (!res.ok) {
      const error = (body as Partial<V1ErrorResponse>).error ?? {
        code: "UNKNOWN",
        message: res.statusText,
      };
      throw new SharedropApiError(
        error.code,
        error.message,
        res.status,
        undefined,
        undefined,
        errorResponseDetails(res, body),
      );
    }
    return (body as V1SuccessResponse<{ workspaces: Workspace[] }>).data;
  }

  /** #446: pages other people have shared with the caller, newest first. */
  async listSharedWithMe(
    params?: { cursor?: string; limit?: number },
  ): Promise<{ data: SharedPage[]; pagination: V1Pagination }> {
    const qs = new URLSearchParams();
    if (params?.limit) qs.set("limit", String(params.limit));
    if (params?.cursor) qs.set("cursor", params.cursor);
    const s = qs.toString();
    return this.requestList<SharedPage>(`/api/v1/shared${s ? `?${s}` : ""}`);
  }

  // ─── #255 disappearing links (enveloped v1 routes) ────────────────────

  async createEphemeralLink(
    pageId: string,
    body: CreateEphemeralLinkBody,
  ): Promise<EphemeralLink> {
    const payload: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(body)) {
      if (v !== undefined) payload[k] = v;
    }
    return this.request<EphemeralLink>(`/api/v1/pages/${pageId}/ephemeral-links`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  }

  async listEphemeralLinks(pageId: string): Promise<{ links: EphemeralLink[] }> {
    return this.request<{ links: EphemeralLink[] }>(
      `/api/v1/pages/${pageId}/ephemeral-links`,
    );
  }

  async updateEphemeralLinkPeople(
    pageId: string,
    linkId: string,
    change: { add_emails?: string[]; remove_emails?: string[]; notify?: boolean },
  ): Promise<EphemeralLinkPeopleResult> {
    return this.request<EphemeralLinkPeopleResult>(
      `/api/v1/pages/${pageId}/ephemeral-links/${linkId}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(change),
      },
    );
  }

  async revokeEphemeralLink(
    pageId: string,
    linkId: string,
  ): Promise<{ revoked: boolean; link_id: string }> {
    return this.request<{ revoked: boolean; link_id: string }>(
      `/api/v1/pages/${pageId}/ephemeral-links/${linkId}`,
      { method: "DELETE" },
    );
  }

  // ─── #502 personal links (enveloped v1 routes) ────────────────────────

  async createPersonalLink(pageId: string, body: CreatePersonalLinkBody): Promise<PersonalLink> {
    return this.request<PersonalLink>(`/api/v1/pages/${pageId}/personal-links`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  /** All or nothing: either every link is made or none is. */
  async createPersonalLinks(
    pageId: string,
    links: CreatePersonalLinkBody[],
  ): Promise<{ links: PersonalLink[] }> {
    return this.request<{ links: PersonalLink[] }>(
      `/api/v1/pages/${pageId}/personal-links/bulk`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ links }),
      },
    );
  }

  async listPersonalLinks(
    pageId: string,
    params: { limit?: string; cursor?: string; status?: string; reference?: string },
  ): Promise<{ links: PersonalLink[]; next_cursor: string | null }> {
    return this.request<{ links: PersonalLink[]; next_cursor: string | null }>(
      `/api/v1/pages/${pageId}/personal-links${queryString(params)}`,
    );
  }

  async updatePersonalLink(
    pageId: string,
    linkId: string,
    change: UpdatePersonalLinkBody,
  ): Promise<PersonalLink> {
    return this.request<PersonalLink>(
      `/api/v1/pages/${pageId}/personal-links/${encodeURIComponent(linkId)}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(change),
      },
    );
  }

  async revokePersonalLink(
    pageId: string,
    linkId: string,
  ): Promise<{ revoked: boolean; link_id: string }> {
    return this.request<{ revoked: boolean; link_id: string }>(
      `/api/v1/pages/${pageId}/personal-links/${encodeURIComponent(linkId)}`,
      { method: "DELETE" },
    );
  }

  /** Every confirmed open of the page, or of one personal link. */
  async listPageOpens(
    pageId: string,
    { link, ...params }: { link?: string; limit?: string; cursor?: string },
  ): Promise<{ opens: PersonalLinkOpen[]; next_cursor: string | null }> {
    const path = link ? `personal-links/${encodeURIComponent(link)}/opens` : "opens";
    return this.request<{ opens: PersonalLinkOpen[]; next_cursor: string | null }>(
      `/api/v1/pages/${pageId}/${path}${queryString(params)}`,
    );
  }

  // ─── #198 (RES-CLI-1) reservation methods ─────────────────────────────
  //
  // The reservation routes are ENVELOPED v1 routes, so these go through the
  // request/requestList spine (which unwraps `.data` and already normalises the
  // v1 error envelope, billing codes included). They must NOT use the flat
  // folderFetch spine, and add no custom error mapping: a 402 TIER_LIMIT on
  // create surfaces with its BillingErrorEnvelope attached automatically.

  /**
   * Reserve a placeholder address. Only the provided keys ride the body (no
   * explicit undefined fields). Resolves to the serialized reservation plus the
   * one-time sdr_ claim_token sibling: the caller MUST surface the token once
   * and never log it (it cannot be re-fetched).
   */
  async createReservation(
    body: CreateReservationBody,
  ): Promise<{ reservation: Reservation; claim_token: string }> {
    const payload: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(body)) {
      if (v !== undefined) payload[k] = v;
    }
    return this.request<{ reservation: Reservation; claim_token: string }>(
      "/api/v1/reservations",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      },
    );
  }

  async listReservations(
    params?: { cursor?: string; limit?: number; workspace?: string },
  ): Promise<{ data: Reservation[]; pagination: V1Pagination }> {
    const qs = new URLSearchParams();
    if (params?.workspace) qs.set("workspace_id", params.workspace);
    if (params?.limit) qs.set("limit", String(params.limit));
    if (params?.cursor) qs.set("cursor", params.cursor);
    const s = qs.toString();
    return this.requestList<Reservation>(`/api/v1/reservations${s ? `?${s}` : ""}`);
  }

  async revokeReservation(id: string): Promise<{ reservation: Reservation }> {
    return this.request<{ reservation: Reservation }>(
      `/api/v1/reservations/${id}/revoke`,
      { method: "POST" },
    );
  }

  // ─── UPLOAD-07: direct-streamed upload pipeline ───────────────────────
  //
  // The sign → PUT → finalize sequence replaces the legacy direct-POST raw
  // HTML upload path. The PUT step is performed by `streamUpload` below to
  // keep policy (sign / finalize) and transport (PUT) on separate methods:
  // easier to mock in tests.
  //
  // Note: the sign + finalize endpoints return a flat JSON body (not the
  // V1SuccessResponse envelope used elsewhere), so they bypass the
  // `request` helper's `data` unwrap.

  async signUpload(params: SignUploadParams): Promise<SignUploadResponse> {
    const url = `${this.baseUrl}/api/upload/sign`;
    const res = await apiFetch(url, {
      method: "POST",
      signal: jsonRequestSignal(),
      headers: {
        "Authorization": `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(params),
    });

    if (!res.ok) {
      // The sign route emits the BillingErrorEnvelope shape on 402 for
      // STORAGE_LIMIT / FILE_SIZE_EXCEEDED. Otherwise the body is
      // { error: "string" }. Normalise both into SharedropApiError.
      const body = await res.json().catch(() => ({})) as
        | { error: { code: string; message: string } | string }
        | Record<string, unknown>;
      const errField = (body as { error?: unknown }).error;
      if (errField && typeof errField === "object" && "code" in errField) {
        const e = errField as { code: string; message: string };
        const envelope = BILLING_CODES.has(e.code)
          ? (e as unknown as BillingErrorEnvelope["error"])
          : undefined;
        throw new SharedropApiError(
          e.code,
          e.message,
          res.status,
          envelope,
          undefined,
          errorResponseDetails(res, body),
        );
      }
      const msg = typeof errField === "string" ? errField : res.statusText;
      throw new SharedropApiError(
        "SIGN_FAILED",
        msg,
        res.status,
        undefined,
        undefined,
        errorResponseDetails(res, body),
      );
    }

    return (await res.json()) as SignUploadResponse;
  }

  async streamUpload(
    uploadUrl: string,
    uploadToken: string,
    body: import("node:stream").Readable,
    contentType: string,
    contentLength: number,
  ): Promise<void> {
    // Streaming PUT: duplex: "half" is REQUIRED when body is a
    // ReadableStream / Node Readable. engines.node >= 20.10.0 in package.json
    // documents that contract; no Buffer fallback exists by design.
    const res = await fetch(uploadUrl, {
      method: "PUT",
      // @ts-expect-error: `duplex` is part of the RequestInit type in Node
      // 18.5+ but missing from the lib.dom typings TS picks up here.
      duplex: "half",
      headers: {
        "Authorization": `Bearer ${uploadToken}`,
        "Content-Type": contentType,
        "Content-Length": String(contentLength),
      },
      body: body as unknown as BodyInit,
    });

    if (!res.ok) {
      // Worker returns JSON { error: "..." } on 4xx (size exceeded, mime
      // mismatch, etc.). Surface the reason verbatim.
      const body = await res.json().catch(() => ({ error: res.statusText }));
      const message =
        typeof (body as { error?: unknown }).error === "string"
          ? (body as { error: string }).error
          : res.statusText;
      // A Worker 401 rejects the upload token (it never sees the API token),
      // so it is TOKEN_EXPIRED, not an auth failure (#383).
      throw new SharedropApiError(
        res.status === 401 ? "TOKEN_EXPIRED" : "UPLOAD_FAILED",
        message,
        res.status,
        undefined,
        undefined,
        errorResponseDetails(res, body),
      );
    }
  }

  async finalizeUpload(
    params: FinalizeUploadParams,
  ): Promise<FinalizeUploadResponse> {
    const url = `${this.baseUrl}/api/upload/finalize`;
    const res = await apiFetch(url, {
      method: "POST",
      signal: jsonRequestSignal(),
      headers: {
        "Authorization": `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(params),
    });

    if (!res.ok) {
      const body = await res.json().catch(() => ({})) as
        | { error: { code: string; message: string } | string }
        | Record<string, unknown>;
      const errField = (body as { error?: unknown }).error;
      if (errField && typeof errField === "object" && "code" in errField) {
        const e = errField as { code: string; message: string };
        const envelope = BILLING_CODES.has(e.code)
          ? (e as unknown as BillingErrorEnvelope["error"])
          : undefined;
        throw new SharedropApiError(
          e.code,
          e.message,
          res.status,
          envelope,
          undefined,
          errorResponseDetails(res, body),
        );
      }
      const msg = typeof errField === "string" ? errField : res.statusText;
      // 401 from finalize is either the upload token (code "upload_token_invalid",
      // or "Invalid token" on older servers: expired upload window) or the API
      // token itself ("Unauthorized"). Only the first
      // is TOKEN_EXPIRED; the second keeps the 401 auth-failure exit (#383).
      const code = uploadTokenRejected(res.status, body) ? "TOKEN_EXPIRED" : "FINALIZE_FAILED";
      throw new SharedropApiError(
        code,
        msg,
        res.status,
        undefined,
        undefined,
        errorResponseDetails(res, body),
      );
    }

    return (await res.json()) as FinalizeUploadResponse;
  }

  // ─── Bundle (folder) upload pipeline ──────────────────────────────────
  //
  // Mirrors the single-file sign → PUT → finalize flow but batches the whole
  // manifest: one /api/upload/bundle/sign charge mints a token per file, each
  // file is streamed to its own upload_url via `streamUpload`, then
  // /api/upload/bundle/finalize promotes them into one page. Both endpoints
  // return a flat JSON body (not the V1SuccessResponse envelope), so they
  // bypass `request` and reuse `throwFlatUploadError` for billing-aware errors.

  private async throwFlatUploadError(
    res: Response,
    fallbackCode: string | ((body: unknown) => string),
  ): Promise<never> {
    const body = (await res.json().catch(() => ({}))) as
      | { error: { code: string; message: string } | string }
      | Record<string, unknown>;
    const errField = (body as { error?: unknown }).error;
    if (errField && typeof errField === "object" && "code" in errField) {
      const e = errField as { code: string; message: string };
      const envelope = BILLING_CODES.has(e.code)
        ? (e as unknown as BillingErrorEnvelope["error"])
        : undefined;
      throw new SharedropApiError(
        e.code,
        e.message,
        res.status,
        envelope,
        undefined,
        errorResponseDetails(res, body),
      );
    }
    const msg = typeof errField === "string" ? errField : res.statusText;
    throw new SharedropApiError(
      typeof fallbackCode === "function" ? fallbackCode(body) : fallbackCode,
      msg,
      res.status,
      undefined,
      undefined,
      errorResponseDetails(res, body),
    );
  }

  async signBundle(params: SignBundleParams): Promise<SignBundleResponse> {
    const url = `${this.baseUrl}/api/upload/bundle/sign`;
    const res = await apiFetch(url, {
      method: "POST",
      signal: jsonRequestSignal(),
      headers: {
        "Authorization": `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(params),
    });
    if (!res.ok) await this.throwFlatUploadError(res, "BUNDLE_SIGN_FAILED");
    return (await res.json()) as SignBundleResponse;
  }

  async finalizeBundle(
    params: FinalizeBundleParams,
  ): Promise<FinalizeBundleResponse> {
    const url = `${this.baseUrl}/api/upload/bundle/finalize`;
    const res = await apiFetch(url, {
      method: "POST",
      signal: jsonRequestSignal(),
      headers: {
        "Authorization": `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(params),
    });
    if (!res.ok) {
      // 401 "upload_token_invalid" = expired upload window: surface a distinct code.
      // An "Unauthorized" 401 is the API token and keeps the fallback (#383).
      await this.throwFlatUploadError(res, (body) =>
        uploadTokenRejected(res.status, body) ? "TOKEN_EXPIRED" : "BUNDLE_FINALIZE_FAILED",
      );
    }
    return (await res.json()) as FinalizeBundleResponse;
  }

  // ─── #383 pre-check (lint) ──────────────────────────────────────────────
  //
  // Same body and error handling as finalize, but the server runs the real
  // checks, deletes the quarantine copy and publishes nothing.

  async lintUpload(params: LintUploadParams): Promise<LintResponse> {
    return this.postLint("/api/upload/lint", params, "LINT_FAILED");
  }

  async lintBundle(params: LintBundleParams): Promise<LintResponse> {
    return this.postLint("/api/upload/bundle/lint", params, "BUNDLE_LINT_FAILED");
  }

  private async postLint(
    path: string,
    params: LintUploadParams | LintBundleParams,
    fallbackCode: string,
  ): Promise<LintResponse> {
    const res = await apiFetch(`${this.baseUrl}${path}`, {
      method: "POST",
      signal: jsonRequestSignal(),
      headers: {
        "Authorization": `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(params),
    });
    if (!res.ok) {
      await this.throwFlatUploadError(res, (body) =>
        uploadTokenRejected(res.status, body) ? "TOKEN_EXPIRED" : fallbackCode,
      );
    }
    return (await res.json()) as LintResponse;
  }

  // ─── #207 archive (large-artifact) multipart pipeline ─────────────────────
  //
  // create returns a transport PLAN; the sign-parts / complete / abort URLs it
  // returns are ABSOLUTE (built from the request origin), so those three methods
  // fetch the given URL directly rather than composing it from baseUrl. Part PUTs
  // go to presigned R2 URLs with NO auth header (the URL is the capability) and
  // NO Content-Type (the UploadPart presign signs only bucket/key/upload/part).

  /**
   * Normalise a non-OK archive control-plane response into SharedropApiError.
   * Handles both the billing envelope ({ error: { code, message, ... } }) and
   * the flat shape ({ error: "string", code?: "MULTIPART_IN_PROGRESS" }).
   */
  private async throwArchiveError(res: Response, fallbackCode: string): Promise<never> {
    const body = (await res.json().catch(() => ({}))) as {
      error?: unknown;
      code?: unknown;
    };
    const errField = body.error;
    if (errField && typeof errField === "object" && "code" in errField) {
      const e = errField as { code: string; message: string };
      const envelope = BILLING_CODES.has(e.code)
        ? (e as unknown as BillingErrorEnvelope["error"])
        : undefined;
      throw new SharedropApiError(
        e.code,
        e.message,
        res.status,
        envelope,
        undefined,
        errorResponseDetails(res, body),
      );
    }
    const msg = typeof errField === "string" ? errField : res.statusText;
    const code = typeof body.code === "string" ? body.code : fallbackCode;
    throw new SharedropApiError(
      code,
      msg,
      res.status,
      undefined,
      undefined,
      errorResponseDetails(res, body),
    );
  }

  async createArchive(params: ArchiveCreateParams): Promise<ArchiveCreatePlan> {
    const res = await apiFetch(`${this.baseUrl}/api/archives/create`, {
      method: "POST",
      signal: jsonRequestSignal(),
      headers: {
        "Authorization": `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(params),
    });
    if (!res.ok) await this.throwArchiveError(res, "ARCHIVE_CREATE_FAILED");
    return (await res.json()) as ArchiveCreatePlan;
  }

  async signArchiveParts(
    signPartsUrl: string,
    partNumbers?: number[],
  ): Promise<ArchiveSignPartsResult> {
    const res = await apiFetch(signPartsUrl, {
      method: "POST",
      signal: jsonRequestSignal(),
      headers: {
        "Authorization": `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(
        partNumbers && partNumbers.length > 0 ? { part_numbers: partNumbers } : {},
      ),
    });
    if (!res.ok) await this.throwArchiveError(res, "ARCHIVE_SIGN_PARTS_FAILED");
    return (await res.json()) as ArchiveSignPartsResult;
  }

  /**
   * PUT one part's byte range to its presigned R2 URL and return the ETag R2
   * reports (verbatim, quotes included: CompleteMultipartUpload accepts it).
   * No auth header and no Content-Type: the presigned URL is the capability and
   * the UploadPart signature covers only bucket/key/upload-id/part-number.
   */
  async putArchivePart(
    url: string,
    body: import("node:stream").Readable,
    contentLength: number,
  ): Promise<string> {
    const res = await fetch(url, {
      method: "PUT",
      // @ts-expect-error: `duplex` is required for a streamed body in Node 18.5+
      // but missing from the lib.dom RequestInit typings TS picks up here.
      duplex: "half",
      headers: { "Content-Length": String(contentLength) },
      body: body as unknown as BodyInit,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new SharedropApiError(
        "PART_UPLOAD_FAILED",
        `Part upload failed (HTTP ${res.status})${text ? `: ${text}` : ""}`,
        res.status,
        undefined,
        undefined,
        errorResponseDetails(res, undefined),
      );
    }
    const etag = res.headers.get("etag");
    if (!etag) {
      throw new SharedropApiError(
        "PART_UPLOAD_FAILED",
        "Part upload succeeded but R2 returned no ETag.",
        502,
      );
    }
    return etag;
  }

  async completeArchive(
    completeUrl: string,
    parts: Array<{ part_number: number; etag: string }>,
  ): Promise<ArchiveCompleteResult> {
    const res = await apiFetch(completeUrl, {
      method: "POST",
      signal: jsonRequestSignal(),
      headers: {
        "Authorization": `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ parts }),
    });
    if (!res.ok) await this.throwArchiveError(res, "ARCHIVE_COMPLETE_FAILED");
    return (await res.json()) as ArchiveCompleteResult;
  }

  async abortArchive(abortUrl: string): Promise<void> {
    const res = await apiFetch(abortUrl, {
      method: "POST",
      signal: jsonRequestSignal(),
      headers: { "Authorization": `Bearer ${this.apiKey}` },
    });
    if (!res.ok) await this.throwArchiveError(res, "ARCHIVE_ABORT_FAILED");
  }

  // ─── #185 folder / trash / move methods (flat-body) ──────────────────────
  //
  // These hit the folder/trash/pages-move/tree routes, which return FLAT JSON
  // success bodies ({ folder }, { pages }, { items }, { success, ... }). Errors
  // are usually flat ({ error, code? }), while restore can return a nested
  // billing envelope. They must NOT route through request/requestList (those
  // unwrap `.data`). Flat codes remain verbatim; allowlisted nested billing
  // errors retain their whole envelope for terminal and JSON rendering.

  private async folderFetch<T>(
    path: string,
    method: string,
    body: unknown | undefined,
    fallbackCode: string,
  ): Promise<T> {
    const res = await apiFetch(`${this.baseUrl}${path}`, {
      method,
      signal: jsonRequestSignal(),
      headers: {
        "Authorization": `Bearer ${this.apiKey}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as {
        error?: unknown;
        code?: unknown;
      };
      if (typeof errBody.error === "string") {
        const code = typeof errBody.code === "string" ? errBody.code : fallbackCode;
        throw new SharedropApiError(
          code,
          errBody.error,
          res.status,
          undefined,
          undefined,
          errorResponseDetails(res, errBody),
        );
      }
      if (
        errBody.error &&
        typeof errBody.error === "object" &&
        !Array.isArray(errBody.error)
      ) {
        const nested = errBody.error as { code?: unknown; message?: unknown };
        const code = typeof nested.code === "string" ? nested.code : fallbackCode;
        const message =
          typeof nested.message === "string" ? nested.message : res.statusText;
        const envelope = BILLING_CODES.has(code)
          ? (errBody.error as BillingErrorEnvelope["error"])
          : undefined;
        throw new SharedropApiError(
          code,
          message,
          res.status,
          envelope,
          undefined,
          errorResponseDetails(res, errBody),
        );
      }
      throw new SharedropApiError(fallbackCode, res.statusText, res.status);
    }

    return (await res.json()) as T;
  }

  /** #410: a workspace (id or address) creates the folder in that workspace's tree. */
  async createFolder(p: {
    name: string;
    parentId?: string | null;
    workspace?: string;
  }): Promise<{ folder: FolderNode }> {
    return this.folderFetch(
      "/api/folders",
      "POST",
      {
        name: p.name,
        parentId: p.parentId ?? null,
        ...(p.workspace ? { workspace_id: p.workspace } : {}),
      },
      "FOLDER_CREATE_FAILED",
    );
  }

  /** #410: a workspace (id or address) reads that workspace's tree; the username is then ignored. */
  async listTree(username: string, workspace?: string): Promise<{ pages: OwnerNode[] }> {
    const qs = workspace ? `?workspace_id=${encodeURIComponent(workspace)}` : "";
    return this.folderFetch(
      `/api/tree/${encodeURIComponent(username)}${qs}`,
      "GET",
      undefined,
      "TREE_FETCH_FAILED",
    );
  }

  async deleteFolder(
    id: string,
    force: boolean,
  ): Promise<{ success: boolean; pages: number; folders: number }> {
    const qs = force ? "?force=true" : "";
    const res = await apiFetch(`${this.baseUrl}/api/folders/${id}${qs}`, {
      method: "DELETE",
      signal: jsonRequestSignal(),
      headers: { "Authorization": `Bearer ${this.apiKey}` },
    });

    // 409 = non-empty folder without --force. Carry the counts so the command
    // can print the refusal and prompt for --force (parity with UI + MCP, D-A2).
    if (res.status === 409) {
      const body = (await res.json().catch(() => ({}))) as {
        error?: unknown;
        pages?: unknown;
        folders?: unknown;
      };
      const pages = typeof body.pages === "number" ? body.pages : 0;
      const folders = typeof body.folders === "number" ? body.folders : 0;
      const msg = typeof body.error === "string" ? body.error : "This folder is not empty.";
      throw new SharedropApiError("FOLDER_NOT_EMPTY", msg, 409, undefined, { pages, folders });
    }

    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: unknown; code?: unknown };
      const msg = typeof body.error === "string" ? body.error : res.statusText;
      const code = typeof body.code === "string" ? body.code : "FOLDER_DELETE_FAILED";
      throw new SharedropApiError(code, msg, res.status);
    }

    return (await res.json()) as { success: boolean; pages: number; folders: number };
  }

  async movePage(id: string, parentId: string | null): Promise<{ page: OwnerNode }> {
    return this.folderFetch(`/api/pages/${id}`, "PUT", { parentId }, "MOVE_FAILED");
  }

  /**
   * #191: PATCH /api/folders/:id to rename ({ name }) and/or reparent
   * ({ parentId }). Rename is not tier-gated; a reparent is (the server returns
   * FOLDERS_RESTRICTED 403 on a free key). Any flat error code (404 not found,
   * 400 cycle/depth, 409 duplicate sibling, FOLDERS_RESTRICTED) is preserved
   * verbatim so the command layer can route it (parity with UI + MCP).
   */
  async updateFolder(
    id: string,
    patch: { name?: string; parentId?: string | null },
  ): Promise<{ folder: FolderNode }> {
    return this.folderFetch(`/api/folders/${id}`, "PATCH", patch, "FOLDER_UPDATE_FAILED");
  }

  async restoreNode(id: string): Promise<{ success: boolean; reparentedToRoot: boolean }> {
    return this.folderFetch(
      `/api/trash/${id}/restore`,
      "POST",
      undefined,
      "RESTORE_FAILED",
    );
  }

  /**
   * #408: a workspace (id or address) lists that workspace's trash. #501: the
   * server sends at most 2,000 items a reply, so follow nextCursor to the end.
   */
  async listTrash(workspace?: string): Promise<{ items: TrashItem[] }> {
    const items: TrashItem[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let requests = 0; requests < MAX_TRASH_PAGES; requests++) {
      const page: { items: TrashItem[]; nextCursor?: string } = await this.folderFetch(
        `/api/trash${queryString({ workspace_id: workspace, cursor })}`,
        "GET",
        undefined,
        "TRASH_FETCH_FAILED",
      );
      items.push(...page.items);
      cursor = page.nextCursor;
      if (!cursor) return { items };
      if (seen.has(cursor)) {
        throw new SharedropApiError(
          "TRASH_FETCH_FAILED",
          "The server sent the same page of the trash twice, so the list was stopped. Try again later.",
          502,
        );
      }
      seen.add(cursor);
    }
    throw new SharedropApiError(
      "TRASH_FETCH_FAILED",
      `The trash has more than ${MAX_TRASH_PAGES} pages, so the list was stopped.`,
      502,
    );
  }

  async emptyTrash(workspace?: string): Promise<TrashEmptyResult> {
    const qs = workspace ? `?workspace_id=${encodeURIComponent(workspace)}` : "";
    return this.folderFetch(
      `/api/trash${qs}`,
      "DELETE",
      undefined,
      "TRASH_EMPTY_FAILED",
    );
  }
}
