/**
 * #478: the pages the login callback shows in the browser. Each is one HTML
 * document with nothing to fetch and no scripts, because the CLI serves it from
 * 127.0.0.1 and stops listening straight after. Colours are the sd-* tokens in
 * app/globals.css; the mark is components/marketing/brand-mark.tsx.
 * Dark colours: --bg is --sd-bg, --surface is --sd-surface, --border is
 * --sd-border, --ink is --sd-ink, --ink-2 is --sd-ink-2, --brand and --busy are
 * --sd-cyan, --ok is --sd-green, --error is --sd-red.
 */
function page(tone: "ok" | "error" | "busy", heading: string, lines: string[]): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${heading} | Sharedrop CLI</title>
<style>
:root{color-scheme:light dark;--bg:#f7f8fa;--surface:#fff;--border:rgba(16,24,40,.09);--ink:#101828;--ink-2:rgba(16,24,40,.8);--brand:#1d4ed8;--ok:#067647;--error:#d92d20;--busy:#1d4ed8}
@media (prefers-color-scheme: dark){:root{--bg:#0c0e12;--surface:#16181d;--border:rgba(255,255,255,.09);--ink:#f7f8fa;--ink-2:rgba(247,248,250,.78);--brand:#4f7cf7;--ok:#47cd89;--error:#f97066;--busy:#4f7cf7}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:28px;padding:24px 16px;background:var(--bg);color:var(--ink);font:16px/1.6 "Nunito Sans",-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
.brand{display:flex;align-items:center;gap:10px;font:700 18px/1 ui-monospace,"SF Mono",Menlo,Consolas,monospace}
.brand svg{width:30px;height:30px;flex:none;color:var(--brand)}
main{width:100%;max-width:440px;padding:36px 32px;border:1px solid var(--border);border-top:3px solid var(--${tone});border-radius:14px;background:var(--surface);text-align:center}
h1{margin:0 0 12px;font-size:26px;line-height:1.2;font-weight:800;letter-spacing:-.02em}
p{margin:8px 0 0;color:var(--ink-2)}
code{font:600 14px/1 ui-monospace,"SF Mono",Menlo,Consolas,monospace;color:var(--ink)}
</style>
</head>
<body>
<div class="brand"><svg viewBox="0 0 32 32" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 4 L28 26 L4 26 Z"/><path d="M16 12 L16 22"/><path d="M12 18 L16 22 L20 18"/></svg><span>sharedrop</span></div>
<main>
<h1>${heading}</h1>
${lines.map((line) => `<p>${line}</p>`).join("\n")}
</main>
</body>
</html>
`;
}

export const LOGGED_IN_PAGE = page("ok", "Logged in!", [
  "The Sharedrop CLI is ready to use.",
  "You can close this tab and return to your terminal.",
]);

export const LOGIN_FAILED_PAGE = page("error", "Login failed", [
  "You can close this tab. Your terminal shows what went wrong.",
  "To try again, run <code>sharedrop login</code>.",
]);

export const RETRYING_PAGE = page("busy", "Retrying", [
  "A new tab opens to finish signing in.",
  "You can close this one.",
]);
