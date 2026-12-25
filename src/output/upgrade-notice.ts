import { writeFileSync } from "node:fs";
import Conf from "conf";
import { cliVersion, latestVersion, UPGRADE_COMMAND } from "../client/version.js";
import { isSupportedNodeVersion as isAtLeast } from "../node-version.js";
import { plain, shouldOutputJson } from "./format.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * #490: one line on stderr when the server named a newer CLI, at most once a
 * day. Runs as the process exits, so it must stay synchronous and never throw.
 */
export function printUpgradeNotice(
  { json, verbose }: { json?: boolean; verbose?: boolean },
  now = Date.now(),
): void {
  const latest = latestVersion();
  if (latest === null || isAtLeast(cliVersion(), latest)) return;
  // JSON or piped output may be read together with stderr, so --verbose does not override this.
  if (shouldOutputJson({ json })) return;
  if (!process.stderr.isTTY && !verbose) return;
  try {
    // Its own file in the config folder, so it never rewrites the saved login.
    const store = new Conf<{ shownAt: number }>({
      projectName: "sharedrop",
      configName: "upgrade-notice",
      clearInvalidConfig: true,
    });
    if (Math.abs(now - store.get("shownAt", -Infinity)) < DAY_MS) return;
    // Not store.set: that retries for a second when the folder refuses writes.
    writeFileSync(store.path, JSON.stringify({ shownAt: now }));
  } catch {
    return; // the date cannot be kept, so say nothing rather than repeat it
  }
  console.error(
    `A newer sharedrop CLI is available: ${plain(latest)} (this is ${cliVersion()}). Upgrade with: ${UPGRADE_COMMAND}`,
  );
}
