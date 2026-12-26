export interface V1Page {
  id: string;
  slug: string;
  title: string;
  mode: string;
  // #207: page kind (e.g. "archive", "html", "doc"). Optional: older servers
  // omit it, in which case the CLI treats the page as the non-archive zip path.
  kind?: string;
  file_size: number;
  visibility: string;
  url: string;
  full_url: string;
  created_at: string;
  updated_at: string;
}

/** #418: one entry of GET /api/v1/pages/:id/versions (the live one first). */
export interface V1PageVersion {
  version: number;
  /** What `download --version` sends: "latest" or the version's row id. */
  selector: string;
  live: boolean;
  file_size: number;
  kind: string;
  content_type: string;
  has_original: boolean;
  created_at: string;
}

/**
 * #366: set when the account's daily share-email limit (Free 10, Pro 500, Team 2000)
 * stopped an invite email. The share or link itself still succeeded.
 */
export interface EmailWarning {
  code: string;
  limit: number;
  message: string;
}

export interface V1ShareGrant {
  id: string;
  email: string;
  status: string;
  created_at: string;
  email_warning?: EmailWarning | null;
}

// ─── #198 (RES-CLI-1) reservations ────────────────────────────────────────
//
// Typed from serializeReservation (lib/pages/serializers.ts): the enveloped v1
// shape returned by GET/POST /api/v1/reservations and the revoke route. status
// is one of reserved | claimed | expired | revoked. claim_token is NOT part of
// this shape, it is a one-time SIBLING field on the 201 create response only.

export interface Reservation {
  id: string;
  slug: string;
  title: string;
  description: string | null;
  intended_agent_name: string | null;
  visibility: string;
  mode: string;
  watermark_enabled: boolean;
  status: string;
  claimed_page_id: string | null;
  url: string;
  full_url: string;
  expires_at: string | null;
  created_at: string;
  updated_at: string;
}

/** Only-provided keys are sent (snake_case, matching v1CreateReservationSchema). */
export interface CreateReservationBody {
  slug?: string;
  title?: string;
  description?: string;
  intended_agent_name?: string;
  visibility?: "public" | "private" | "shared";
  mode?: "static" | "interactive";
  watermark_enabled?: boolean;
  folder_id?: string;
  expires_at?: string;
  /** #408: reserve in this workspace (id or address). */
  workspace_id?: string;
}

export interface V1Pagination {
  next_cursor: string | null;
  has_more: boolean;
}

export interface V1SuccessResponse<T> {
  data: T;
}

export interface V1ListResponse<T> {
  data: T[];
  pagination: V1Pagination;
}

export interface V1ErrorResponse {
  error: {
    code: string;
    message: string;
  };
}

export interface UploadParams {
  html: string;
  title?: string;
  visibility?: "public" | "private" | "shared";
  mode?: "static" | "interactive";
  workspace?: string;
  /**
   * When set, replace an existing page's content instead of creating a new one.
   * The slug/URL stays stable; on paid tiers the previous content is snapshotted
   * as a version (free tier replaces in place with no snapshot).
   */
  pageId?: string;
}

export interface ListParams {
  workspace?: string;
  limit?: number;
  cursor?: string;
  /** Free-text filter matched against title, slug, id, and file type. */
  search?: string;
}

// ─── Billing envelope (Phase 12 / AGENT-06) ─────────────────────────────
//
// DUPLICATED VERBATIM from lib/billing/error-envelope.ts. The CLI is a
// separate npm package (`@sharedrop/cli`) without Next.js context, so it
// cannot import from `@/lib/...`. Keep these definitions in sync with the
// canonical source.

export type BillingErrorCode =
  | "TIER_LIMIT"
  | "STORAGE_LIMIT"
  | "SEAT_LIMIT"
  | "FILE_SIZE_EXCEEDED"
  // #334: the billing-lock write refusal. Deliberately NOT in the client's
  // BILLING_CODES set: it is not a capacity error and there is nothing to
  // upsell, so it renders through the plain `code` + `message` path instead of
  // the envelope block. Listed here to keep the union in sync with the server.
  | "PAYMENT_REQUIRED";

export interface PricingBlock {
  pro: { monthly: number; storageGb: number; currency: "USD" };
  team: {
    bundle: { seats: number; monthly: number };
    additionalPerSeat: number;
    storagePerSeatGb: number;
    currency: "USD";
  };
  storageAddons: { blockGb: number; monthly: number }[];
}

export interface BillingErrorEnvelope {
  error: {
    code: BillingErrorCode;
    message: string;
    currentTier: "free" | "pro" | "team";
    /** Set only for TIER_LIMIT: the tier the caller must upgrade to. */
    requiredTier?: "pro" | "team";
    /** Set only for STORAGE_LIMIT. */
    currentUsageGb?: number;
    /** Set only for STORAGE_LIMIT when recoverable trash contributes to usage. */
    trashedGb?: number;
    /** Set only for STORAGE_LIMIT. */
    capGb?: number;
    /** Set only for SEAT_LIMIT. */
    currentSeats?: number;
    /** Set only for FILE_SIZE_EXCEEDED: the tier's per-file cap in bytes. */
    limitBytes?: number;
    /** Set only for FILE_SIZE_EXCEEDED: the size the client tried to upload. */
    requestedBytes?: number;
    /** Set only for paid-tier STORAGE_LIMIT: the recommended add-on block (GB). */
    recommendedAddonGb?: 25 | 250 | 1024;
    upgradeUrl: string;
    pricing: PricingBlock;
  };
}

export interface TrashEmptyResult {
  success: boolean;
  purged: number;
  freedBytes: number;
}

/** #408: a workspace the caller belongs to (GET /api/v1/workspaces). */
export interface Workspace {
  id: string;
  name: string;
  /** The workspace address; --workspace takes this or the id. */
  slug: string;
  role: string;
  tier: string;
  /** False for a read-only viewer. Absent on servers before this field. */
  can_upload?: boolean;
  /** True for an owner or member (#442); false for a viewer, and for a member on older servers. */
  can_edit_all_pages?: boolean;
}

/** #446: a page someone shared with the caller (GET /api/v1/shared). */
export interface SharedPage {
  page_id: string;
  title: string;
  kind: string;
  /** Relative path, /{owner or workspace}/{slug}, as on V1Page. */
  url: string;
  /** Absolute link, as on V1Page. */
  full_url: string;
  shared_by: string | null;
  shared_at: string;
  expires_at: string | null;
}

export interface V1MeResponse {
  username: string;
  email: string;
  tier: string;
  pages_used: number;
  pages_limit: number;
  storage_used: number;
  // Phase 12 / AGENT-04 additive fields: optional so older servers don't break.
  entitlements?: {
    maxFileSizeBytes: number;
    // #360: the lower per-file limit for HTML, other text files and SVG.
    maxTextFileSizeBytes?: number;
    // #227: the separate per-file ceiling for `sharedrop archive`. Optional so
    // older servers that predate the field still type-check.
    maxArchiveBytes?: number;
    allowedVisibilities: string[];
    maxVersionRetention: number;
    // #185: folders capability (catch-up for the shipped Phase 24 field).
    folders?: boolean;
    // #198 (RES-ME-1): reserved-addresses capability. Optional so older
    // servers that predate the field render exactly the prior whoami output.
    reservations?: {
      enabled: boolean;
      maxReservations: number;
      remaining: number;
    };
  };
  storage?: { usedGb: number; capGb: number; addonGb: number };
  pricing?: PricingBlock;
  upgradeUrl?: string;
  // #408: optional so older servers print the prior whoami output.
  scope?: "personal" | "workspace";
  /** The workspace an sdw_ key is bound to; null for a personal key. */
  workspace?: Workspace | null;
  workspaces?: Workspace[];
}

// ─── #255 disappearing links ─────────────────────────────────────────────
// A separate link that stops working at its time or view limit. It never
// changes the page's own visibility or share list.
export type EphemeralLinkAudience = "anyone" | "people";

export interface EphemeralLink {
  id: string;
  /** Address and token: left out for a caller without the share permission. */
  url?: string;
  token?: string;
  audience: EphemeralLinkAudience;
  /** The named people on a "people" link; empty for "anyone". */
  emails: string[];
  /** Only on create: whether Sharedrop emails the people the link. */
  emailed?: boolean;
  /** Only on create: the daily share-email limit could not cover everyone. */
  email_warning?: EmailWarning | null;
  expires_at: string | null;
  max_views: number | null;
  view_count: number;
  present_only: boolean;
  status: "active" | "expired" | "revoked";
  revoked_at?: string | null;
  created_at?: string;
  /** Only on create: human summary of the limits. */
  summary?: string;
}

export interface CreateEphemeralLinkBody {
  audience?: EphemeralLinkAudience;
  emails?: string[];
  /** "people" links: email each person the link (default true). */
  notify?: boolean;
  expires_in_seconds?: number;
  max_views?: number;
  present_only?: boolean;
}

// ─── #502 personal links ─────────────────────────────────────────────────
// One link per person. It opens the page without a sign-in and never changes
// the page's visibility or share list.
export interface PersonalLink {
  id: string;
  label: string;
  note: string | null;
  reference: string | null;
  /** Left out for a caller without the share permission. */
  url?: string | null;
  status: "active" | "expired" | "revoked";
  expires_at: string | null;
  revoked_at: string | null;
  created_at: string;
  open_count: number;
  first_opened_at: string | null;
  last_opened_at: string | null;
  /** Only on create: false when a live link already had the reference. */
  created?: boolean;
}

export interface CreatePersonalLinkBody {
  label: string;
  note?: string;
  reference?: string;
  expires_in_seconds?: number;
}

export interface UpdatePersonalLinkBody {
  label?: string;
  note?: string | null;
  reference?: string | null;
  expires_at?: string | null;
}

export interface PersonalLinkOpen {
  id: string;
  opened_at: string;
  link: { id: string; label: string; reference: string | null } | null;
  /** null when the viewer is named. */
  visitor: { number: number; visits: number } | null;
  viewer: { name: string; email: string | null } | null;
  country: string | null;
  city: string | null;
  device: string | null;
  browser: string | null;
  referrer_host: string | null;
}

export interface EphemeralLinkPeopleResult {
  id: string;
  audience: EphemeralLinkAudience;
  /** Left out when the caller cannot read the people list (#486). */
  emails?: string[];
  added: number;
  removed: number;
  /** The newly added people who are being emailed the link. */
  emailed?: string[];
  /** The daily share-email limit could not cover everyone added. */
  email_warning?: EmailWarning | null;
  view_count: number;
  max_views: number | null;
  expires_at: string | null;
  status: "active" | "expired" | "revoked";
}
