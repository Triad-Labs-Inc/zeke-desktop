import * as Headers from "effect/http/Headers";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

/**
 * Default security headers applied to every response returned by the Worker.
 * Route-level headers (such as the stricter page/doc/icon policies in
 * `pages.ts`, `publicDocPage.ts`, and `pageIcon.ts`) take precedence when
 * already present on the response.
 */
export const defaultSecurityHeaders = {
  "strict-transport-security": "max-age=63072000; includeSubDomains",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
} as const;

const defaultEntries = Object.entries(defaultSecurityHeaders);

/**
 * Adds any missing {@link defaultSecurityHeaders} to `response` without
 * overwriting headers already set by a route handler.
 */
export const applySecurityHeaders = (
  response: HttpServerResponse.HttpServerResponse,
): HttpServerResponse.HttpServerResponse => {
  let next = response;
  for (const [name, value] of defaultEntries) {
    if (!Headers.has(next.headers, name)) {
      next = HttpServerResponse.setHeader(next, name, value);
    }
  }
  return next;
};
