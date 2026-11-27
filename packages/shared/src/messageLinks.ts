/**
 * The one rule for which link in a message may be opened, in a file that
 * imports nothing, so the desktop window can use it without bundling
 * Effect. The window draws a link only for a URL that passes it, and the
 * main process asks it again before it hands a URL to the system browser:
 * message text is written by other people, so a link in it is hostile until
 * this rule says otherwise.
 *
 * A link may be opened when its text is an absolute `http:` or `https:`
 * URL written plainly, with nothing that could make it look like a
 * different address than the one it opens, or a `mailto:` link to one
 * plain address and nothing else.
 */

/** The longest link text accepted, and the longest normalised URL returned. */
export const linkUrlMaxLength = 2000;

/** The schemes a message link may use, as `URL.protocol` writes them. */
const allowedSchemes = new Set(["http:", "https:", "mailto:"]);

/**
 * Characters that never belong in a link we open: whitespace of any kind,
 * control characters (`\p{Cc}`), and invisible format characters
 * (`\p{Cf}`, such as zero-width spaces and the right-to-left override that
 * can make an address read backwards). The URL parser silently removes
 * tabs and newlines and trims spaces, so `java\tscript:` would otherwise
 * become `javascript:` after it passed a check on the text. A backslash is
 * refused too: the parser reads it as `/` in `http(s)` URLs, which lets the
 * text and the address it opens disagree.
 */
const forbiddenCharacter = /[\s\p{Cc}\p{Cf}\\]/u;

/**
 * The scheme as typed at the very start of the text: a letter, then
 * letters, digits, `+`, `-` or `.`, then `:`. Reading it from the text,
 * not only from the parsed URL, refuses text the parser would repair, such
 * as a leading space.
 */
const typedScheme = /^([A-Za-z][A-Za-z0-9+.-]*):/;

/**
 * What may follow `mailto:`: one plain address, `local@domain`, with no
 * `?`, `#`, `&`, `;`, `,`, `%`, whitespace or control character anywhere,
 * and a domain of letters, digits, dots and hyphens. Mail programs read
 * parameters such as `attach` (a local file to attach) and split the text
 * differently from the URL parser, in ways no list of refused encodings
 * keeps up with; so a message link opens an address and never fills in an
 * email.
 */
const plainMailAddress = /^[^?#&;,%@\s\p{Cc}]+@[A-Za-z0-9.-]+$/u;

/**
 * The normalised URL (`new URL(text).href`) when `text` may be opened as a
 * link, else `undefined`. See the top of this file for the rule. Refused:
 * any scheme but `http:`, `https:` and `mailto:` (so `javascript:`,
 * `data:`, `file:`, `blob:` and the app's own `zeke-desktop:` in any case),
 * relative and protocol-relative text, `http(s)` text that does not start
 * with `scheme://` or has no host, a user name or password
 * (`https://google.com@evil.example` opens `evil.example`), a `mailto:`
 * link to anything but one plain address (see {@link plainMailAddress}),
 * and text longer than {@link linkUrlMaxLength}.
 */
export const safeLinkUrl = (text: string): string | undefined => {
  if (text.length === 0 || text.length > linkUrlMaxLength) {
    return undefined;
  }
  if (forbiddenCharacter.test(text)) {
    return undefined;
  }
  const typed = typedScheme.exec(text);
  if (typed === null) {
    return undefined;
  }
  const scheme = `${typed[1]!.toLowerCase()}:`;
  if (!allowedSchemes.has(scheme)) {
    return undefined;
  }
  const isWeb = scheme === "http:" || scheme === "https:";
  // The parser accepts `http:example.com`, `http:/example.com` and
  // `http:///example.com` and guesses the host. We accept only the form
  // people write: two slashes, then the host.
  if (
    isWeb &&
    (text.slice(scheme.length, scheme.length + 2) !== "//" || text[scheme.length + 2] === "/")
  ) {
    return undefined;
  }

  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return undefined;
  }
  // Both checks above read the typed text; this one makes sure the parser
  // agrees with them about the scheme.
  if (url.protocol !== scheme) {
    return undefined;
  }
  if (url.username !== "" || url.password !== "") {
    return undefined;
  }
  if (isWeb && url.hostname === "") {
    return undefined;
  }
  if (scheme === "mailto:" && !plainMailAddress.test(text.slice(scheme.length))) {
    return undefined;
  }
  // Normalising can lengthen the text, for example by percent-encoding.
  if (url.href.length > linkUrlMaxLength) {
    return undefined;
  }
  return url.href;
};
