import { signInPagePath } from "@zeke/shared/Server";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { pageFontData } from "./fontData.ts";

/**
 * The fonts of the sign-in, invite and download pages: Geist for text,
 * Geist Mono for codes and Manrope for headings, the desktop window's own.
 * The page policy blocks other sites and `data:` fonts, so the Worker serves
 * them itself from `fontData.ts` (written by `scripts/embed-page-fonts.ts`).
 * Only the Latin subset is embedded; other scripts fall back to the system
 * font.
 */

type PageFont = keyof typeof pageFontData;

const pathOfFile = (fileName: string) => `${signInPagePath}/fonts/${fileName}`;

/** Where a font is served: under the sign-in page, like the stylesheet. */
export const pageFontPath = (font: PageFont) => pathOfFile(pageFontData[font].fileName);

/**
 * Sent with each font. A font's name holds a hash of its bytes, so a
 * changed font is a new address and the browser may keep each one for a
 * year. Everything else the pages serve stays `no-store`.
 */
const fontHeaders = {
  "cache-control": "public, max-age=31536000, immutable",
  "x-content-type-options": "nosniff",
};

type FontEntry = (typeof pageFontData)[PageFont];

// Decoded on the first request for each font, not when the Worker starts:
// most requests never need a font. Kept by file name.
const decodedFonts = new Map<string, Uint8Array>();

const fontBytes = (font: FontEntry) => {
  const decoded = decodedFonts.get(font.fileName);
  if (decoded !== undefined) {
    return decoded;
  }
  const binary = atob(font.base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) {
    bytes[index] = binary.charCodeAt(index);
  }
  decodedFonts.set(font.fileName, bytes);
  return bytes;
};

const fontOfPath = new Map<string, FontEntry>(
  Object.values(pageFontData).map((font) => [pathOfFile(font.fileName), font]),
);

/** The response for `GET` on a font's path, or `undefined` for any other path. */
export const pageFontResponse = (pathname: string) => {
  const font = fontOfPath.get(pathname);
  if (font === undefined) {
    return undefined;
  }
  return HttpServerResponse.uint8Array(fontBytes(font), {
    contentType: "font/woff2",
    headers: fontHeaders,
  });
};
