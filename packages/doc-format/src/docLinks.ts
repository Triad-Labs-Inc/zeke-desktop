/**
 * The link addresses a doc may hold. Tiptap's own list also allows `ftp`,
 * `tel`, `sms` and others; a doc keeps to web pages and email.
 */
const safeLinkProtocols = new Set(["http:", "https:", "mailto:"]);

const protocolOf = (url: string): string | null => {
  // `new URL`, not `URL.parse`: the iPhone WebView before iOS 18 lacks it.
  try {
    return new URL(url).protocol;
  } catch {
    return null;
  }
};

/** Whether `url` is an absolute `http`, `https` or `mailto` address. */
export const isSafeDocLinkUrl = (url: string | undefined): boolean => {
  const protocol = url === undefined ? null : protocolOf(url.trim());
  return protocol !== null && safeLinkProtocols.has(protocol);
};
