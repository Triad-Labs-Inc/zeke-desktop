import { isOwnZoneHost } from "@zeke/shared/linkPreviewAddresses";

/**
 * Where an app may ask to have a person sent back to, with the code that
 * connects it: a web address, a server on the person's own computer, or an
 * app's own link scheme. Better Auth compares the address a sign-in names
 * with the registered ones, letter for letter but for the port of an address
 * on the person's own computer, which apps pick anew each time.
 */

export const returnAddressMaxLength = 1000;
export const returnAddressesMaxCount = 10;

/**
 * Link schemes with no dot, which any app could claim: only the editors and
 * terminals known to connect this way. Cursor sends
 * `cursor://anysphere.cursor-mcp/oauth/callback`.
 */
const appSchemes = new Set([
  "cursor",
  "goose",
  "kiro",
  "raycast",
  "trae",
  "vscode",
  "vscode-insiders",
  "warp",
  "windsurf",
  "zed",
]);

/** A scheme named after a domain its app owns, as RFC 8252 asks: `com.example.app`. */
const domainScheme = /^[a-z][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)+$/;

/** Zeke's own identifiers as a scheme (`mobileBundleId`): a code never comes back to Zeke itself. */
const ownDomainScheme = /^so\.zeke(\.|$)/;

/** The person's own computer, spelled one of the three ways apps use, never as another number. */
const ownComputer = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:[0-9]{1,5})?([/?]|$)/;

/** What kind of address `address` is, or `undefined` when an app may not use it. */
export const returnAddressKind = (address: string): "web" | "computer" | "app" | undefined => {
  // Printable ASCII without `#`, `*` and `\`: no fragment, no wildcard, and
  // nothing two parsers could read differently.
  if (address.length > returnAddressMaxLength || !/^[!"$-)+-[\]-~]+$/.test(address)) {
    return undefined;
  }
  if (!URL.canParse(address)) {
    return undefined;
  }
  const url = new URL(address);
  if (url.username !== "" || url.password !== "") {
    return undefined;
  }
  if (url.protocol === "http:") {
    return ownComputer.test(address) ? "computer" : undefined;
  }
  if (url.protocol === "https:") {
    const usable =
      address.startsWith("https://") &&
      !/^(localhost|127\..*|\[::1\]|.*\.localhost)\.?$/.test(url.hostname) &&
      !isOwnZoneHost(url.hostname);
    return usable ? "web" : undefined;
  }
  const scheme = url.protocol.slice(0, -1);
  if (domainScheme.test(scheme)) {
    return ownDomainScheme.test(scheme) ? undefined : "app";
  }
  return appSchemes.has(scheme) && url.host !== "" && url.pathname.startsWith("/")
    ? "app"
    : undefined;
};
