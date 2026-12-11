import { isSafeDocLinkUrl } from "@zeke/doc-format";

export type LinkInputResult =
  { readonly ok: true; readonly href: string } | { readonly ok: false; readonly message: string };

const hasScheme = /^[a-z][a-z\d+.-]*:/i;
const looksLikeDomain = /^[^\s/:@]+\.[^\s/:@]+(?:[/?#].*)?$/;

export const unsafeLinkMessage =
  "That link can’t be used. Start it with https://, http:// or mailto:.";

/**
 * The address to store for what someone typed into the link box. A bare
 * `fernhill.example` gets `https://`; anything else must already be a web
 * or mail address.
 */
export const parseLinkInput = (typed: string): LinkInputResult => {
  const value = typed.trim();
  if (value === "") return { ok: false, message: "Type a web address first." };
  const href = !hasScheme.test(value) && looksLikeDomain.test(value) ? `https://${value}` : value;
  return isSafeDocLinkUrl(href) ? { ok: true, href } : { ok: false, message: unsafeLinkMessage };
};
