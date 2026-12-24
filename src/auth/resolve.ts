import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getStoredToken, getOAuth, storeOAuth, clearOAuth } from "./store.js";
import { assertSafeServerUrl, refreshOAuth } from "./oauth.js";
import { SharedropApiError } from "../client/api-client.js";

export const DEFAULT_BASE_URL = "https://sharedrop.cloud";

export interface AuthResult {
  token: string;
  source: "flag" | "env" | "oauth" | "stored";
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

/** #460: a saved login is only sent to the server it was issued by. */
function assertSavedLoginServer(savedServer: string | undefined, baseUrl: string): void {
  const saved = originOf(savedServer ?? DEFAULT_BASE_URL);
  const target = originOf(baseUrl);
  if (saved !== target) {
    throw new SharedropApiError(
      "AUTH_REQUIRED",
      `Your saved login is for ${saved}, but this command targets ${target}. ` +
        `Run \`sharedrop login --url ${target}\` to sign in to that server.`,
      401,
    );
  }
}

/**
 * #472 W19: a folder's `.env` never signs anyone in or picks the server, since
 * a downloaded folder could then receive a logged-out user's uploads. Say so
 * when one is there, naming the variables and never their values.
 */
function warnIfDotenvIgnored(): void {
  let envFile: string;
  try {
    envFile = readFileSync(resolve(process.cwd(), ".env"), "utf-8");
  } catch {
    return; // no .env file
  }
  const found = ["SHAREDROP_TOKEN", "SHAREDROP_URL"].filter((key) =>
    new RegExp(`^${key}=.`, "m").test(envFile),
  );
  if (found.length === 0) return;
  console.error(
    `Ignored ${found.join(" and ")} in this folder's .env: the CLI no longer reads them from there. ` +
      "Run `sharedrop login`, or set them as environment variables.",
  );
}

/**
 * Resolve the Bearer credential for a command.
 *
 * Default is the Clerk OAuth session from `sharedrop login` (auto-refreshed
 * when the 24h access token is near expiry). An API key only takes over when
 * the user explicitly provides one: `--token`, then SHAREDROP_TOKEN. A saved
 * login (OAuth, then a legacy stored sd_ key) is next, and is refused when the
 * command targets a server other than the one it was issued by (#460). A `.env`
 * file in the current folder is never read for either (#472 W19).
 *
 * Async because the OAuth path may hit Clerk's token endpoint to refresh.
 */
export async function resolveAuth(
  flagToken: string | undefined,
  flagUrl: string | undefined,
): Promise<AuthResult | null> {
  // 0. --token global flag: explicit per-invocation override.
  if (flagToken) {
    return { token: flagToken, source: "flag" };
  }

  // 1. SHAREDROP_TOKEN env var: CI / machines.
  if (process.env.SHAREDROP_TOKEN) {
    return { token: process.env.SHAREDROP_TOKEN, source: "env" };
  }

  // 2. Clerk OAuth session from `sharedrop login` (the default).
  const oauth = getOAuth();
  if (oauth) {
    assertSavedLoginServer(oauth.server, resolveBaseUrl(flagUrl));
    // Refresh proactively when the access token is within 60s of expiry.
    if (Date.now() < oauth.expires_at - 60_000) {
      return { token: oauth.access_token, source: "oauth" };
    }
    const refreshed = await refreshOAuth(oauth);
    if (refreshed) {
      storeOAuth(refreshed);
      return { token: refreshed.access_token, source: "oauth" };
    }
    // Refresh failed: clear the dead session so requireAuth prompts re-login.
    clearOAuth();
    return null;
  }

  // 3. Legacy stored sd_ key from a pre-OAuth `login` (issued by the default server).
  const stored = getStoredToken();
  if (stored) {
    assertSavedLoginServer(undefined, resolveBaseUrl(flagUrl));
    return { token: stored, source: "stored" };
  }

  warnIfDotenvIgnored();
  return null;
}

function normalizeUrl(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, "");
  if (!/^http:\/\//i.test(trimmed)) return /^https:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  assertSafeServerUrl(trimmed);
  return trimmed;
}

/** Resolve the target base URL: `--url` flag > SHAREDROP_URL env > the production default. */
export function resolveBaseUrl(flagUrl?: string): string {
  if (flagUrl) return normalizeUrl(flagUrl);

  if (process.env.SHAREDROP_URL) return normalizeUrl(process.env.SHAREDROP_URL);

  return DEFAULT_BASE_URL;
}
