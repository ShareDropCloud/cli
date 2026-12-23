import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getStoredToken, getOAuth, storeOAuth, clearOAuth } from "./store.js";
import { refreshOAuth } from "./oauth.js";
import { SharedropApiError } from "../client/api-client.js";

export const DEFAULT_BASE_URL = "https://sharedrop.cloud";

export interface AuthResult {
  token: string;
  source: "flag" | "env" | "dotenv" | "oauth" | "stored";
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

function readDotenv(key: string): string | undefined {
  try {
    const envFile = readFileSync(resolve(process.cwd(), ".env"), "utf-8");
    const match = envFile.match(new RegExp(`^${key}=(.+)$`, "m"));
    return match?.[1] || undefined;
  } catch {
    /* no .env file */
    return undefined;
  }
}

/**
 * Resolve the Bearer credential for a command.
 *
 * Default is the Clerk OAuth session from `sharedrop login` (auto-refreshed
 * when the 24h access token is near expiry). An API key only takes over when
 * the user explicitly provides one: `--token`, then SHAREDROP_TOKEN. A saved
 * login (OAuth, then a legacy stored sd_ key) is next, and is refused when the
 * command targets a server other than the one it was issued by (#460). A `.env`
 * token is the last resort: only with no saved login, and only when the
 * address also comes from the `.env` file or the default.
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

  // 4. .env file in the current directory, never combined with a --url flag or
  // SHAREDROP_URL environment variable.
  if (!flagUrl && !process.env.SHAREDROP_URL) {
    const token = readDotenv("SHAREDROP_TOKEN");
    if (token) return { token: token.trim(), source: "dotenv" };
  }

  return null;
}

function normalizeUrl(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, "");
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

/** #460: true only when resolveAuth would take its token from the `.env` file. */
function dotenvTokenInUse(flagToken: string | undefined): boolean {
  if (flagToken || process.env.SHAREDROP_TOKEN) return false;
  if (getOAuth() || getStoredToken()) return false;
  return Boolean(readDotenv("SHAREDROP_TOKEN"));
}

/**
 * Resolve the target base URL. Precedence: `--url` flag > SHAREDROP_URL env >
 * `.env` (unless `dotenv` is false) > the production default. The `.env` URL is
 * used only when the token also comes from the `.env` file (#460): with a
 * `--token` flag, a SHAREDROP_TOKEN variable or a saved login it is ignored.
 */
export function resolveBaseUrl(
  flagUrl?: string,
  opts: { dotenv?: boolean; flagToken?: string } = {},
): string {
  if (flagUrl) return normalizeUrl(flagUrl);

  if (process.env.SHAREDROP_URL) return normalizeUrl(process.env.SHAREDROP_URL);

  if (opts.dotenv !== false && dotenvTokenInUse(opts.flagToken)) {
    const url = readDotenv("SHAREDROP_URL");
    if (url) return normalizeUrl(url);
  }

  return DEFAULT_BASE_URL;
}
