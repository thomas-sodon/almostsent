// Tiny HTML templating: every interpolated value is escaped unless wrapped in raw().

export class Raw {
  constructor(readonly html: string) {}
  toString(): string {
    return this.html;
  }
}

export function raw(html: string): Raw {
  return new Raw(html);
}

export function escape(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function render(v: unknown): string {
  if (v instanceof Raw) return v.html;
  if (Array.isArray(v)) return v.map(render).join("");
  if (v === null || v === undefined || v === false) return "";
  return escape(v);
}

export function h(strings: TemplateStringsArray, ...values: unknown[]): Raw {
  let out = strings[0] ?? "";
  values.forEach((v, i) => {
    out += render(v) + (strings[i + 1] ?? "");
  });
  return new Raw(out);
}


// The AlmostSent mark: a paper plane, half filled in, for a form that almost went out.
const MARK_PATH = `<path d="M7 16.2 24.8 8.4c.6-.3 1.2.3.9.9L18 25.1c-.3.6-1.1.6-1.3 0l-2.3-5.9-5.9-2.3c-.6-.2-.6-1-.1-1.3Z" fill="#fff" fill-opacity=".35"/><path d="M14.4 19.2 25.4 8.6 18 25.1c-.3.6-1.1.6-1.3 0Z" fill="#fff"/>`;
const MARK = `<svg width="30" height="30" viewBox="0 0 32 32" aria-hidden="true" focusable="false"><rect width="32" height="32" rx="8" fill="#3d3a8c"/>${MARK_PATH}</svg>`;
const FAVICON =
  "data:image/svg+xml," +
  encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#3d3a8c"/>${MARK_PATH}</svg>`);

// Shared by every page.
const CSS = `
:root{--ink:#14212b;--ink2:#3c4a56;--muted:#55616c;--line:#e2ddd3;--field:#8a8478;--bg:#f7f5f0;--accent:#3d3a8c;--accent-d:#2e2b6e;--mint:#ebeaf7;--ok:#17663f;--warn:#8a4b00;--bad:#b42318;
--serif:ui-serif,"Iowan Old Style",Charter,"Palatino Linotype",Georgia,serif;--sans:system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif}
*{box-sizing:border-box}body{margin:0;font:16px/1.55 var(--sans);color:var(--ink);background:var(--bg);-webkit-font-smoothing:antialiased}
a{color:var(--accent)}a:hover{color:var(--accent-d)}:focus-visible{outline:3px solid var(--accent);outline-offset:2px;border-radius:3px}
.skip{position:absolute;left:-999px;top:8px;background:var(--ink);color:#fff;padding:8px 14px;border-radius:6px;z-index:9}.skip:focus{left:12px;color:#fff}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.site-top{border-bottom:1px solid var(--line)}.bar,.foot-in{max-width:1120px;margin:0 auto;padding:0 24px}
.bar{display:flex;align-items:center;justify-content:space-between;gap:16px;height:64px}
.wordmark{display:flex;align-items:center;gap:10px;text-decoration:none;color:var(--ink);font:650 1.25rem/1 var(--sans);letter-spacing:-.02em}.wordmark svg{flex:none}
.site-nav ul{list-style:none;display:flex;gap:24px;margin:0;padding:0;font-size:.95rem}.site-nav a{color:var(--ink2);text-decoration:none}.site-nav a:hover{color:var(--ink);text-decoration:underline}
main.narrow{max-width:752px;margin:0 auto;padding:28px 16px 64px}
h1,h2,h3{font-family:var(--serif);font-weight:600;letter-spacing:-.01em;line-height:1.2}
h1{font-size:1.9rem;margin:.2em 0 .4em}h2{font-size:1.3rem;margin:1.6em 0 .5em}
.card{background:#fff;border:1px solid var(--line);border-radius:12px;padding:18px 20px;margin:14px 0}.card>h2:first-child{margin-top:.1em}
.muted{color:var(--muted)}.small{font-size:.9rem}label{display:block;margin:.7em 0 .25em;font-weight:600}
input,select,textarea{font:inherit;width:100%;padding:8px 10px;border:1px solid var(--field);border-radius:8px;background:#fff;color:var(--ink)}
input[type=checkbox],input[type=radio]{width:auto;accent-color:var(--accent)}
button,.button{font:inherit;font-weight:600;display:inline-block;padding:9px 16px;border-radius:8px;border:1px solid var(--accent);background:var(--accent);color:#fff;cursor:pointer;text-decoration:none}
button:hover,.button:hover{background:var(--accent-d);color:#fff}
button.secondary{background:#fff;color:var(--accent)}button.danger{background:#fff;color:var(--bad);border-color:var(--bad)}button:disabled{opacity:.5;cursor:default}
.row{display:flex;gap:10px;flex-wrap:wrap;align-items:center}table{width:100%;border-collapse:collapse}td,th{text-align:left;padding:6px 4px;border-bottom:1px solid var(--line);vertical-align:top}
.ok{color:var(--ok)}.warn{color:var(--warn)}.bad{color:var(--bad)}code{background:#ece8df;padding:2px 5px;border-radius:5px;word-break:break-all}
.site-foot{border-top:1px solid var(--line);padding:28px 0 40px;font-size:.9rem;color:var(--muted)}
.foot-in{display:flex;flex-wrap:wrap;justify-content:space-between;gap:14px 32px}.foot-in p{margin:0;max-width:36em}
.foot-in ul{list-style:none;display:flex;flex-wrap:wrap;gap:8px 20px;margin:0;padding:0}
@media (max-width:640px){.bar,.foot-in{padding:0 18px}.site-nav li:not(.keep){display:none}.card{padding:16px 14px}}
@media (prefers-reduced-motion:reduce){*{scroll-behavior:auto!important;transition:none!important;animation:none!important}}
`;

const DESCRIPTION =
  "AlmostSent sends the answers from people who start your Tally form but never submit it to your webhook, Slack or Discord. Free and open source, built by Thomas Sodon. Not affiliated with Tally.";

export interface PageOptions {
  /** Extra CSS for this page only. */
  css?: string;
  /** Links for the header, as <li> items. */
  nav?: Raw;
  /** Full-width layout: the body brings its own containers. */
  wide?: boolean;
  description?: string;
  /** Signed-in pages: never cached, so secrets and history don't linger after sign-out. */
  private?: boolean;
}

let baseUrl = "";
/** Set once per request from env.BASE_URL, so link previews can use absolute URLs. */
export function setBaseUrl(url: string): void {
  baseUrl = url.replace(/\/+$/, "");
}

export function page(title: string, body: Raw, opts: PageOptions = {}): Response {
  const description = opts.description ?? DESCRIPTION;
  const layout = opts.wide ? "wide" : "narrow";
  const html = h`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><meta name="description" content="${description}">
<meta property="og:type" content="website"><meta property="og:site_name" content="AlmostSent">
<meta property="og:title" content="${title}"><meta property="og:description" content="${description}">
<meta name="twitter:card" content="summary">
<link rel="icon" href="${FAVICON}">
<style>${raw(CSS)}${raw(opts.css ?? "")}</style></head>
<body class="${layout}"><a class="skip" href="#main">Skip to content</a>
<header class="site-top"><div class="bar"><a class="wordmark" href="/">${raw(MARK)}AlmostSent</a>${opts.nav ? h`<nav class="site-nav" aria-label="Main"><ul>${opts.nav}</ul></nav>` : ""}</div></header>
<main id="main" class="${layout === "wide" ? "home" : "narrow"}">${body}</main>
<footer class="site-foot"><div class="foot-in">
<p>AlmostSent is an independent app. It is not made by, endorsed by or affiliated with Tally. Tally is a trademark of its owner, named here only to describe what AlmostSent works with.</p>
<ul><li><a href="/privacy">Privacy</a></li><li><a href="https://github.com/thomas-sodon/almostsent">Source code</a></li><li><a href="mailto:contact@thomassodon.com">contact@thomassodon.com</a></li><li>Made by <a href="https://thomassodon.com">Thomas Sodon</a></li></ul>
</div></footer>
</body></html>`;
  return new Response(html.html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'unsafe-inline'; script-src 'none'; connect-src 'none'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      // same-origin, not no-referrer: no-referrer makes browsers send "Origin: null" on
      // form posts, which the forgery check would then refuse.
      "Referrer-Policy": "same-origin",
      "X-Content-Type-Options": "nosniff",
      // no-transform keeps proxies from changing the page. On Cloudflare it also stops
      // Web Analytics from injecting its script, which this page promises not to have.
      "Cache-Control": opts.private ? "no-store, private, no-transform" : "no-transform",
    },
  });
}
