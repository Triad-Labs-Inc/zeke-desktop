import { signInPagePath } from "@zeke/shared/Server";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { pageIconPath } from "./pageIcon.ts";
import { pageStyles } from "./pageStyles.ts";
import { pageThemePath, pageThemeScript } from "./pageTheme.ts";

/**
 * What the server's HTML pages, the sign-in page (`signInPage/`), the
 * invite page (`invitePage/`), the download page (`downloads/`) and the
 * pages of connecting an app (`connectedAgents/approvalPages.ts`), share:
 * their security headers, HTML escaping, one stylesheet, the theme script
 * (`pageTheme.ts`), the favicon (`pageIcon.ts`), the fonts (`pageFonts/`)
 * and the markup around each page's own content.
 */

/**
 * Sent with every page and its files. The policy allows only this
 * origin's script, stylesheet, fonts, favicon and fetches: no inline script
 * or style, no other site, no framing. `no-referrer` keeps the address,
 * which holds the desktop app's sign-in values or an invite code, out of
 * other sites' logs. The fonts and the favicon send their own headers
 * (`pageFonts/pageFonts.ts`, `pageIcon.ts`).
 */
const securityHeaders = {
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; " +
    "font-src 'self'; img-src 'self'; " +
    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

/** Escapes text for HTML element content and quoted attribute values. */
export const escapeHtml = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

/** A page or one of its files, with the {@link securityHeaders}. */
export const pageFileResponse = (body: string, contentType: string) =>
  HttpServerResponse.text(body, { contentType, headers: securityHeaders });

/**
 * The stylesheet every page links to. It lives under the sign-in page's path
 * because that page had it first.
 */
export const pageStylePath = `${signInPagePath}/style.css`;

/** The response for `GET` {@link pageStylePath}. */
export const pageStyleResponse = () => pageFileResponse(pageStyles, "text/css; charset=utf-8");

/** The response for `GET` {@link pageThemePath}. */
export const pageThemeResponse = () =>
  pageFileResponse(pageThemeScript, "text/javascript; charset=utf-8");

/**
 * The app mark, drawn inline so it follows the page's theme: its shapes
 * carry classes and no colours, and the stylesheet fills them from the
 * `--logo-*` tokens. Decorative, since the heading names the page.
 */
export const pageLogo = (size: "tiny" | "small" | "large") => {
  const pixels = { tiny: 32, small: 48, large: 72 }[size];
  return `<svg class="logo logo-${size}" viewBox="0 0 100 100" width="${pixels}" height="${pixels}" aria-hidden="true" focusable="false">
        <rect class="logo-tile" width="100" height="100" rx="22.6" />
        <circle class="logo-person" cx="42" cy="57" r="18" />
        <circle class="logo-ring" cx="63" cy="38" r="12" fill="none" stroke-width="7" />
      </svg>`;
};

/** A 14px line icon for the theme picker, from a 24px drawing. */
const pickerIcon = (paths: string) =>
  `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${paths}</svg>`;

const pickerChoices = [
  {
    value: "system",
    label: "System",
    icon: pickerIcon(
      '<rect x="2" y="3" width="20" height="14" rx="2" /><path d="M8 21h8M12 17v4" />',
    ),
  },
  {
    value: "light",
    label: "Light",
    icon: pickerIcon(
      '<circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />',
    ),
  },
  {
    value: "dark",
    label: "Dark",
    icon: pickerIcon('<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />'),
  },
] as const;

/**
 * The System, Light and Dark picker: native radio buttons, so the arrow
 * keys and focus work as in any radio group, each drawn as its icon. It
 * starts hidden; the theme script checks the remembered choice and shows
 * it.
 */
const themePicker = `<fieldset id="theme-picker" class="theme-picker" hidden>
      <legend class="visually-hidden">Theme</legend>
      ${pickerChoices
        .map(
          ({ value, label, icon }) =>
            `<input id="theme-${value}" class="visually-hidden" type="radio" name="theme" value="${value}" />
      <label for="theme-${value}" title="${label}">${icon}<span class="visually-hidden">${label}</span></label>`,
        )
        .join("\n      ")}
    </fieldset>`;

/** What one HTML page is made of; {@link pageDocument} writes the rest. */
interface PageParts {
  readonly title: string;
  /**
   * The page's own script, or none. A page with a script also gets the
   * theme script and the picker; a page without one follows the system's
   * appearance through the stylesheet alone, and carries no script at all.
   */
  readonly scriptPath?: string;
  /**
   * `wide` for the 400px column of the download and release notes pages,
   * `approval` for the left-aligned one of connecting an app; others are 360px.
   */
  readonly column?: "narrow" | "wide" | "approval";
  /** The column's content: escaped already, or written here. */
  readonly content: string;
}

/**
 * A whole page: its head, one centred column holding {@link PageParts}'
 * content, and the theme picker when the page has a script. The theme
 * script comes before the stylesheet and blocks, so a remembered theme is
 * set before the first paint.
 */
export const pageDocument = ({ title, scriptPath, column = "narrow", content }: PageParts) => {
  const scripted = scriptPath !== undefined;
  const themeScript = scripted
    ? `<script src="${escapeHtml(pageThemePath)}"></script>
    `
    : "";
  const pageScript = scripted
    ? `
    <script type="module" src="${escapeHtml(scriptPath)}"></script>`
    : "";
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="light dark" />
    <title>${escapeHtml(title)}</title>
    ${themeScript}<link rel="stylesheet" href="${escapeHtml(pageStylePath)}" />
    <link rel="icon" href="${escapeHtml(pageIconPath)}" type="image/svg+xml" />${pageScript}
  </head>
  <body${scripted ? ' class="has-picker"' : ""}>
    <main class="column column-${column}">
      ${content}
    </main>${scripted ? `\n    ${themePicker}` : ""}
  </body>
</html>
`;
};
