import { signInPagePath } from "@zeke/shared/Server";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

/**
 * The pages' favicon: the app mark as SVG. Its colours follow the browser's
 * appearance through a `<style>` block inside the file, not the pages'
 * theme picker, which a favicon cannot see.
 *
 * That block is inline style, which the pages' policy (`pages.ts`) forbids.
 * So the icon gets its own, stricter policy that allows only that one block,
 * by its hash, and nothing else. The pages' policy does not change.
 * `test/handleRequest.test.ts` recomputes the hash, so editing the block
 * without updating {@link iconStyleHash} fails there.
 */
export const pageIconPath = `${signInPagePath}/icon.svg`;

/** The style block, kept on one line: the hash covers it byte for byte. */
export const iconStyle =
  ".tile{fill:#1f2024}.person{fill:#ffffff}" +
  "@media (prefers-color-scheme:dark){.tile{fill:#ffffff}.person{fill:#1f2024}}";

/** The base64 SHA-256 of {@link iconStyle}, as the policy names it. */
export const iconStyleHash = "sha256-i2WuT3TdzJp/sJkTNUadRg+29Hs45M8tAIlWheriSIM=";

const icon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><style>${iconStyle}</style><rect class="tile" width="100" height="100" rx="22.6"/><circle class="person" cx="42" cy="57" r="18"/><circle cx="63" cy="38" r="12" fill="none" stroke="#c2603f" stroke-width="7"/></svg>
`;

const iconHeaders = {
  "content-security-policy": `default-src 'none'; style-src '${iconStyleHash}'`,
  "x-content-type-options": "nosniff",
  "cache-control": "no-store",
};

/** The response for `GET` {@link pageIconPath}. */
export const pageIconResponse = () =>
  HttpServerResponse.text(icon, { contentType: "image/svg+xml", headers: iconHeaders });
