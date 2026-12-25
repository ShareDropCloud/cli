import { createInterface } from "node:readline";
import chalk from "chalk";
import { oauthLogin } from "../auth/oauth.js";
import { resolveBaseUrl } from "../auth/resolve.js";
import { storeOAuth, clearToken } from "../auth/store.js";
import { handleError, EXIT_CODES } from "../output/errors.js";
import { isTTY, shouldOutputJson } from "../output/format.js";
import { startSpinner } from "../output/spinner.js";

/** #480: read one pasted line. Null when the person presses Ctrl+C or Ctrl+D. */
function askInTerminal(message: string): Promise<string | null> {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    terminal.once("close", () => resolve(null));
    terminal.question(message, (answer) => {
      resolve(answer);
      terminal.close();
    });
  });
}

export async function loginCommand(
  opts: { json?: boolean; url?: string },
  globalOpts: { url?: string; token?: string } = {},
): Promise<void> {
  try {
    // Browser login needs an interactive terminal. CI/machines use
    // SHAREDROP_TOKEN (or --token) with an sd_ API key instead. #480: the code
    // is typed in, so input must be a terminal too.
    if (!isTTY() || !process.stdin.isTTY) {
      const msg =
        "Login requires an interactive terminal. Other commands take --token or SHAREDROP_TOKEN with an API key (sd_); login itself does not.";
      if (shouldOutputJson(opts)) {
        console.error(JSON.stringify({ error: { code: "AUTH_REQUIRED", message: msg } }, null, 2));
      } else {
        console.error(msg);
      }
      process.exit(EXIT_CODES.AUTH_REQUIRED);
    }

    const baseUrl = resolveBaseUrl(globalOpts.url);
    const spinner = startSpinner(`Opening browser to sign in at ${baseUrl}...`);

    try {
      const creds = await oauthLogin(baseUrl, async (message) => {
        // The spinner redraws its line and swallows typing, so it waits.
        spinner.stop();
        const pasted = await askInTerminal(message);
        if (pasted !== null) spinner.start("Signing in...");
        return pasted;
      });
      storeOAuth(creds);
      clearToken();
      spinner.succeed(chalk.green(`Logged in to ${baseUrl}`));
    } catch (err) {
      spinner.fail("Login failed");
      throw err;
    }

    // The browser-opener can leave handles open. Exit explicitly so the shell
    // prompt returns immediately.
    process.exit(0);
  } catch (err) {
    handleError(err, opts);
  }
}
