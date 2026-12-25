import chalk from "chalk";
import { SharedropApiError } from "../client/api-client.js";
import type { AuthResult } from "../auth/resolve.js";
import { plain, shouldOutputJson, type FormatOptions } from "./format.js";
import type { BillingErrorEnvelope } from "../client/types.js";

export const EXIT_CODES = {
  SUCCESS: 0,
  ERROR: 1,
  AUTH_REQUIRED: 2,
  AUTH_FAILED: 3,
  RATE_LIMITED: 4,
  NOT_FOUND: 5,
  VALIDATION_ERROR: 6,
  /** Phase 12 / AGENT-06: emitted on HTTP 402 billing-envelope responses. */
  PAYMENT_REQUIRED: 7,
} as const;

/**
 * #383: a server 401 means the API token was rejected (invalid, revoked, or an
 * OAuth session that failed after its refresh), so it exits 3 like a 403.
 * Exit 2 is kept for "no token found locally" (requireAuth).
 */
export function statusToExitCode(status: number): number {
  switch (status) {
    case 401: return EXIT_CODES.AUTH_FAILED;
    case 402: return EXIT_CODES.PAYMENT_REQUIRED;
    case 403: return EXIT_CODES.AUTH_FAILED;
    case 429: return EXIT_CODES.RATE_LIMITED;
    case 404: return EXIT_CODES.NOT_FOUND;
    case 400:
    case 413:
    case 422: return EXIT_CODES.VALIDATION_ERROR;
    default: return EXIT_CODES.ERROR;
  }
}

/**
 * Format a 402 billing envelope as a 3-line friendly block for terminal users.
 * Per CONTEXT.md D-19:
 *   line 1 (red): the limit headline.
 *   line 2 (plain): cost comparison sourced from envelope.pricing.
 *   line 3 (cyan url): the upgrade link.
 */
function renderEnvelope(env: BillingErrorEnvelope["error"]): string {
  // #334, the billing-lock refusal never upsells: the owner already pays, the
  // card just failed, and the message already names the page to fix it on. The
  // code is kept out of api-client's BILLING_CODES, so a 402 PAYMENT_REQUIRED
  // reaches the plain `Error: <message>` path instead of here. This guard exists
  // because the final branch below is an unguarded SEAT_LIMIT fallthrough, which
  // would otherwise turn a failed card into a "seat limit reached" upsell.
  if (env.code === "PAYMENT_REQUIRED") {
    return chalk.red(env.message);
  }

  const upgradeLine = `Upgrade: ${chalk.cyan(env.upgradeUrl)}`;

  if (env.code === "STORAGE_LIMIT") {
    const headline = chalk.red(
      `Storage limit reached: ${env.currentUsageGb} GB of ${env.capGb} GB used.`,
    );
    // #126: recommend the add-on block the server picked (matches upgradeUrl),
    // falling back to the smallest block (storageAddons[0] = 25 GB).
    const addon =
      (env.recommendedAddonGb !== undefined
        ? env.pricing.storageAddons.find((a) => a.blockGb === env.recommendedAddonGb)
        : undefined) ?? env.pricing.storageAddons[0];
    const costLine = addon
      ? `Pro: $${env.pricing.pro.monthly}/mo · Pro + ${addon.blockGb} GB add-on: $${env.pricing.pro.monthly + addon.monthly}/mo`
      : `Pro: $${env.pricing.pro.monthly}/mo`;
    const trashLine =
      env.trashedGb !== undefined && env.trashedGb > 0
        ? `Trash: ${env.trashedGb} GB. Empty trash to release it.`
        : null;
    return [headline, trashLine, costLine, upgradeLine]
      .filter((line): line is string => line !== null)
      .join("\n");
  }

  if (env.code === "FILE_SIZE_EXCEEDED") {
    const mb = (bytes?: number) =>
      bytes !== undefined ? Math.round(bytes / (1024 * 1024)) : "?";
    const headline = chalk.red(
      `File too large: ${mb(env.requestedBytes)} MB exceeds the ${mb(env.limitBytes)} MB per-file limit.`,
    );
    const costLine =
      env.requiredTier === "team"
        ? `Team workspace: $${env.pricing.team.bundle.monthly}/mo (${env.pricing.team.bundle.seats} seats)`
        : `Pro: $${env.pricing.pro.monthly}/mo`;
    return [headline, costLine, upgradeLine].join("\n");
  }

  if (env.code === "TIER_LIMIT") {
    const tierLabel = env.currentTier === "free" ? "Free" : env.currentTier;
    const headline = chalk.red(`${tierLabel} tier limit reached.`);
    let costLine: string;
    if (env.requiredTier === "team") {
      costLine = `Team workspace: $${env.pricing.team.bundle.monthly}/mo (${env.pricing.team.bundle.seats} seats)`;
    } else {
      // Default to pro (covers requiredTier === "pro" and undefined).
      costLine = `Pro: $${env.pricing.pro.monthly}/mo`;
    }
    return [headline, costLine, upgradeLine].join("\n");
  }

  // SEAT_LIMIT
  const headline = chalk.red(
    `Seat limit reached: ${env.currentSeats} seats in use.`,
  );
  const costLine = `Team additional seat: $${env.pricing.team.additionalPerSeat}/mo each`;
  return [headline, costLine, upgradeLine].join("\n");
}

/** #486: the envelope with control characters dropped from every text field the server sent. */
function plainEnvelope(env: BillingErrorEnvelope["error"]): BillingErrorEnvelope["error"] {
  return JSON.parse(JSON.stringify(env), (_key, value) =>
    typeof value === "string" ? plain(value) : value,
  );
}

/** `hint` is one extra text-mode line after an API error (never in --json). */
export function handleError(error: unknown, opts: FormatOptions, hint?: string): never {
  if (error instanceof SharedropApiError) {
    // #383: TOKEN_EXPIRED is the single-use upload token (5 minute window), not
    // the API token, so it is not an auth failure: running the command again
    // signs a fresh one. Exit 1 instead of the 401 mapping. #460: AUTH_REQUIRED
    // (a saved login for another server) exits 2 like "not signed in".
    const exitCode =
      error.code === "TOKEN_EXPIRED"
        ? EXIT_CODES.ERROR
        : error.code === "AUTH_REQUIRED"
          ? EXIT_CODES.AUTH_REQUIRED
          : statusToExitCode(error.status);
    const retryAfterSeconds =
      error.response?.retryAfterMs !== undefined
        ? Math.ceil(error.response.retryAfterMs / 1000)
        : undefined;
    // #191: free-tier folder commands (create / move) 403 with
    // FOLDERS_RESTRICTED. Surface the server reason plus an upgrade link instead
    // of a bare `Error:` line. JSON mode falls through to the structured branch
    // so machine output stays { error: { code, message } }.
    if (error.code === "FOLDERS_RESTRICTED" && !shouldOutputJson(opts)) {
      console.error(plain(error.message));
      console.error(`Upgrade: ${chalk.cyan("https://sharedrop.cloud/pricing")}`);
      process.exit(exitCode);
    }
    if (error.envelope) {
      if (shouldOutputJson(opts)) {
        // --json mode: emit envelope verbatim under `error` key per D-20.
        console.error(JSON.stringify({ error: error.envelope }, null, 2));
      } else {
        console.error(renderEnvelope(plainEnvelope(error.envelope)));
      }
    } else if (shouldOutputJson(opts)) {
      console.error(
        JSON.stringify(
          {
            error: {
              code: error.code,
              message: error.message,
              ...(error.response?.downloadUrl
                ? { download_url: error.response.downloadUrl }
                : {}),
              ...(error.response?.reason ? { reason: error.response.reason } : {}),
              ...(error.response?.requestId
                ? { request_id: error.response.requestId }
                : {}),
              ...(error.response?.retryable !== undefined
                ? { retryable: error.response.retryable }
                : {}),
              ...(retryAfterSeconds !== undefined
                ? { retry_after_seconds: retryAfterSeconds }
                : {}),
            },
          },
          null,
          2,
        ),
      );
    } else {
      console.error(chalk.red(`Error: ${plain(error.message)}`));
      if (error.response?.reason && error.response.reason !== error.message) {
        console.error(`Reason: ${plain(error.response.reason)}`);
      }
      if (error.response?.retryable === true) {
        console.error(
          retryAfterSeconds !== undefined
            ? `Retryable: yes, try again in ${retryAfterSeconds}s`
            : "Retryable: yes",
        );
      }
      if (error.response?.requestId) {
        console.error(`Request ID: ${plain(error.response.requestId)}`);
      }
      if (hint) console.error(hint);
    }
    process.exit(exitCode);
  }

  const message = error instanceof Error ? error.message : String(error);
  if (shouldOutputJson(opts)) {
    console.error(JSON.stringify({ error: { code: "UNKNOWN", message } }, null, 2));
  } else {
    console.error(chalk.red(`Error: ${plain(message)}`));
  }
  process.exit(EXIT_CODES.ERROR);
}

export function requireAuth(auth: AuthResult | null): asserts auth is AuthResult {
  if (!auth) {
    const message = "Not authenticated. Run `sharedrop login` or set SHAREDROP_TOKEN.";
    console.error(chalk.red(message));
    process.exit(EXIT_CODES.AUTH_REQUIRED);
  }
}
