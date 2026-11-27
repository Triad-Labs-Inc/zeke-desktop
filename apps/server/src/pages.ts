import { signInPagePath } from "@zeke/shared";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { pageStyles } from "./pageStyles.ts";

/**
 * What the server's two HTML pages, the sign-in page (`signInPage/`) and
 * the invite page (`invitePage/`), share: their security headers, HTML
 * escaping and one stylesheet.
 */

/**
 * Sent with both pages and their files. The policy allows only this
 * origin's script, stylesheet and fetches: no inline script or style, no
 * images, no other site, no framing. `no-referrer` keeps the address, which
 * holds the desktop app's sign-in values or an invite code, out of other
 * sites' logs.
 */
const securityHeaders = {
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; " +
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
 * The stylesheet both pages link to. It lives under the sign-in page's path
 * because that page had it first.
 */
export const pageStylePath = `${signInPagePath}/style.css`;

/** The response for `GET` {@link pageStylePath}. */
export const pageStyleResponse = () => pageFileResponse(pageStyles, "text/css; charset=utf-8");
