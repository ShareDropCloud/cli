/** #490: what the CLI tells the server about its version, and hears back. */
export const UPGRADE_COMMAND = "npm i -g @sharedrop/cli@latest";

// Declared here too: the root type check reaches this file without globals.d.ts.
declare const __CLI_VERSION__: string | undefined;

/** This CLI's version (set at build time; tests run the source without it). */
export function cliVersion(): string {
  return typeof __CLI_VERSION__ === "string" ? __CLI_VERSION__ : "0.0.0";
}

let latest: string | null = null;

/** Keep the latest version a server reply named; anything but a plain version is dropped. */
export function noteLatestVersion(version: string | null): void {
  latest = version !== null && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(version) ? version : null;
}

export function latestVersion(): string | null {
  return latest;
}
