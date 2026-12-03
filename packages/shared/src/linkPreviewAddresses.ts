import { linkUrlMaxLength } from "./messageLinks.ts";
import { productionServerOrigin } from "./serverOrigins.ts";

/**
 * The one rule for which address the server may fetch for a link preview
 * (`apps/server/src/linkPreviews`): a page, each redirect it answers with,
 * and each picture a preview names. It imports nothing, so the server, the
 * database package (which keeps a message's links only when they pass) and
 * the tests share it.
 *
 * The server fetches what other people wrote, so every address is hostile
 * until this rule says otherwise. A fetch must never reach the server's
 * own network: a loopback, private, link-local, shared (CGNAT),
 * unique-local, multicast, reserved or unspecified address, or a cloud's
 * metadata address (`169.254.169.254`, `fd00:ec2::254`,
 * `100.100.100.200`, all inside those ranges). Cloudflare's deployed
 * Workers cannot reach such addresses anyway, but the Worker under
 * `alchemy dev` runs on a developer's computer, so the rule stands on its
 * own.
 *
 * An address may be fetched when:
 *
 * - it is an absolute `http:` or `https:` URL with no user name or
 *   password, on its scheme's default port (no port written, or the one
 *   the parser drops: `:80` for `http:`, `:443` for `https:`), at most
 *   `linkUrlMaxLength` characters;
 * - its host is a name of at least two labels that is not local or
 *   reserved ({@link isPublicHostName}), or an IP address that
 *   {@link isPublicIpAddress} allows. The URL parser has already turned
 *   every way of writing an IPv4 address (`0x7f.1`, `2130706433`,
 *   `0177.0.0.1`) into dotted decimal, and every IPv6 address into its
 *   short form, so the check reads only those.
 *
 * - its host is not Zeke's own zone ({@link ownZone}, `zeke.so` and every
 *   name under it, {@link isOwnZoneHost}). Cloudflare's cache
 *   (`caches.default`) is shared with fetches of the same zone, so a fetch
 *   of our own addresses could reach what the server keeps for another
 *   workspace; and nothing of ours needs a preview. The server also
 *   refuses its own public origin's host and the names under it
 *   (`publicFetch.ts`), which this file cannot know.
 *
 * A host name passes this rule by its spelling alone. Before fetching it,
 * the server resolves it and checks every address it answers with
 * {@link isPublicIpAddress} (`dnsOverHttps.ts` in the server), at every
 * redirect.
 */

/**
 * Names that never lead to a public site: `localhost` and the special-use
 * and private-use suffixes (RFC 6761, RFC 6762, RFC 8375, RFC 7686, and
 * the suffixes companies use inside their own networks).
 */
const localSuffixes = [
  "localhost",
  "local",
  "internal",
  "intranet",
  "lan",
  "home",
  "corp",
  "private",
  "home.arpa",
  "arpa",
  "test",
  "invalid",
  "example",
  "onion",
] as const;

/**
 * Whether `host` (a URL's `hostname`, already lower case and IDNA-encoded
 * by the parser) is a name the server may resolve: at least two labels,
 * each of letters, digits, hyphens and underscores, no label empty, the
 * last not all digits (that would be an IPv4 address in a form the parser
 * refused), and none of {@link localSuffixes}. One trailing dot is
 * allowed and ignored.
 */
export const isPublicHostName = (host: string): boolean => {
  const name = (host.endsWith(".") ? host.slice(0, -1) : host).toLowerCase();
  if (name.length === 0 || name.length > 253) {
    return false;
  }
  const labels = name.split(".");
  if (labels.length < 2) {
    return false;
  }
  for (const label of labels) {
    if (label.length === 0 || label.length > 63 || !/^[a-z0-9_-]+$/.test(label)) {
      return false;
    }
  }
  if (/^[0-9]+$/.test(labels.at(-1)!)) {
    return false;
  }
  return !localSuffixes.some((suffix) => name === suffix || name.endsWith(`.${suffix}`));
};

/** `host` in lower case without its one trailing dot. */
const bareHost = (host: string) => (host.endsWith(".") ? host.slice(0, -1) : host).toLowerCase();

/**
 * Zeke's own zone: the last two labels of the production server's host
 * (`work.zeke.so` gives `zeke.so`), derived here so the address is written
 * once (`productionServerOrigin`). Two labels are the zone for `zeke.so`;
 * a host under a longer public suffix would need its own rule.
 */
export const ownZone = new URL(productionServerOrigin).hostname.split(".").slice(-2).join(".");

/** Whether `host` is `base` or a name under it, ignoring case and one trailing dot on either. */
export const isUnderHost = (host: string, base: string): boolean => {
  const name = bareHost(host);
  const parent = bareHost(base);
  return parent !== "" && (name === parent || name.endsWith(`.${parent}`));
};

/** Whether `host` is in Zeke's own zone ({@link ownZone}): never fetched for a preview. */
export const isOwnZoneHost = (host: string): boolean => isUnderHost(host, ownZone);

/** The four bytes of a dotted-decimal IPv4 address written plainly, else `undefined`. */
const ipv4Bytes = (text: string): ReadonlyArray<number> | undefined => {
  const parts = text.split(".");
  if (parts.length !== 4) {
    return undefined;
  }
  const bytes: Array<number> = [];
  for (const part of parts) {
    if (!/^(0|[1-9][0-9]{0,2})$/.test(part)) {
      return undefined;
    }
    const byte = Number(part);
    if (byte > 255) {
      return undefined;
    }
    bytes.push(byte);
  }
  return bytes;
};

/** Whether the IPv4 address `bytes` is outside every range a fetch must not reach. */
const isPublicIpv4Bytes = (bytes: ReadonlyArray<number>): boolean => {
  const [a = 0, b = 0, c = 0] = bytes;
  return !(
    // 0.0.0.0/8: this network, and the unspecified address.
    a === 0 ||
    // 10.0.0.0/8: private.
    a === 10 ||
    // 100.64.0.0/10: shared address space (CGNAT), and Alibaba's metadata address.
    (a === 100 && b >= 64 && b <= 127) ||
    // 127.0.0.0/8: loopback.
    a === 127 ||
    // 169.254.0.0/16: link-local, and the metadata address of most clouds.
    (a === 169 && b === 254) ||
    // 172.16.0.0/12: private.
    (a === 172 && b >= 16 && b <= 31) ||
    // 192.0.0.0/24: protocol assignments; 192.0.2.0/24: documentation.
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    // 192.88.99.0/24: the old 6to4 relays.
    (a === 192 && b === 88 && c === 99) ||
    // 192.168.0.0/16: private.
    (a === 192 && b === 168) ||
    // 198.18.0.0/15: benchmarking.
    (a === 198 && (b === 18 || b === 19)) ||
    // 198.51.100.0/24 and 203.0.113.0/24: documentation.
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    // 224.0.0.0/4: multicast; 240.0.0.0/4: reserved, and the broadcast address.
    a >= 224
  );
};

/** The 16-bit groups of one side of `::`, else `undefined`. */
const groupsOf = (part: string): Array<number> | undefined => {
  if (part === "") {
    return [];
  }
  const groups: Array<number> = [];
  for (const group of part.split(":")) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) {
      return undefined;
    }
    groups.push(Number.parseInt(group, 16));
  }
  return groups;
};

/**
 * The eight 16-bit groups of an IPv6 address in text (with an optional
 * `::` and an optional dotted IPv4 tail), else `undefined`. No zone
 * (`%eth0`) and no brackets.
 */
export const ipv6Groups = (text: string): ReadonlyArray<number> | undefined => {
  if (text.length === 0 || text.length > 45 || !/^[0-9a-fA-F:.]+$/.test(text)) {
    return undefined;
  }
  let body = text;
  let tail: ReadonlyArray<number> = [];
  const lastColon = body.lastIndexOf(":");
  if (body.includes(".")) {
    const bytes = ipv4Bytes(body.slice(lastColon + 1));
    if (bytes === undefined || lastColon < 0) {
      return undefined;
    }
    tail = [(bytes[0]! << 8) | bytes[1]!, (bytes[2]! << 8) | bytes[3]!];
    body = body.slice(0, lastColon + 1);
    // `::1.2.3.4` leaves `::`; `64:ff9b::1.2.3.4` leaves `64:ff9b::`;
    // `::ffff:1.2.3.4` leaves `::ffff:`, whose last colon is the tail's.
    if (body.endsWith(":") && !body.endsWith("::")) {
      body = body.slice(0, -1);
    }
  }
  const halves = body.split("::");
  if (halves.length > 2) {
    return undefined;
  }
  const head = groupsOf(halves[0]!);
  const rest = halves.length === 2 ? groupsOf(halves[1]!) : [];
  if (head === undefined || rest === undefined) {
    return undefined;
  }
  const written = head.length + rest.length + tail.length;
  if (halves.length === 1) {
    return written === 8 ? [...head, ...tail] : undefined;
  }
  if (written > 7) {
    return undefined;
  }
  return [...head, ...Array.from({ length: 8 - written }, () => 0), ...rest, ...tail];
};

/** The IPv4 address the last two groups of `groups` hold. */
const embeddedIpv4 = (groups: ReadonlyArray<number>): ReadonlyArray<number> => [
  groups[6]! >> 8,
  groups[6]! & 0xff,
  groups[7]! >> 8,
  groups[7]! & 0xff,
];

/**
 * Whether the IPv6 address `groups` is a public one: only global unicast
 * (`2000::/3`) is, without the special blocks inside it (`2001::/23`, the
 * protocol assignments with Teredo, `2001:db8::/32` and `3fff::/20` for
 * documentation, `2002::/16`, 6to4, which can carry any IPv4 address).
 * An IPv4-mapped (`::ffff:0:0/96`) or NAT64 (`64:ff9b::/96`) address is
 * judged by the IPv4 address it carries. Everything else, unique-local
 * (`fc00::/7`, AWS's metadata `fd00:ec2::254` among them), link-local
 * (`fe80::/10`), multicast (`ff00::/8`), loopback, unspecified and the
 * IPv4-compatible `::a.b.c.d`, is refused.
 */
const isPublicIpv6Groups = (groups: ReadonlyArray<number>): boolean => {
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0] = groups;
  const firstFiveZero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  if (firstFiveZero && g5 === 0xffff) {
    return isPublicIpv4Bytes(embeddedIpv4(groups));
  }
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return isPublicIpv4Bytes(embeddedIpv4(groups));
  }
  if ((g0 & 0xe000) !== 0x2000) {
    return false;
  }
  if (g0 === 0x2001 && g1 < 0x0200) {
    return false;
  }
  if (g0 === 0x2001 && g1 === 0x0db8) {
    return false;
  }
  if (g0 === 0x2002) {
    return false;
  }
  return !(g0 === 0x3fff && g1 < 0x1000);
};

/**
 * Whether `text` is an IP address a fetch may reach: a dotted-decimal
 * IPv4 address written plainly (as DNS answers and the URL parser write
 * them) outside every reserved range, or an IPv6 address (with or without
 * brackets) that is global unicast outside the special blocks. Anything
 * that is not an address is refused.
 */
export const isPublicIpAddress = (text: string): boolean => {
  const bare = text.startsWith("[") && text.endsWith("]") ? text.slice(1, -1) : text;
  const v4 = ipv4Bytes(bare);
  if (v4 !== undefined) {
    return isPublicIpv4Bytes(v4);
  }
  const v6 = ipv6Groups(bare);
  return v6 !== undefined && isPublicIpv6Groups(v6);
};

/** Whether `host`, a URL's `hostname`, is written as an IP address (IPv4 or bracketed IPv6). */
export const isIpAddressHost = (host: string) =>
  ipv4Bytes(host) !== undefined || (host.startsWith("[") && host.endsWith("]"));

/**
 * The URL a preview may fetch at `text`, normalised (`URL.href`), or
 * `undefined` when the rule at the top of this file refuses it. A host
 * name still has to resolve to public addresses only, which the server
 * checks before each fetch.
 */
export const publicWebAddress = (text: string): string | undefined => {
  if (text.length === 0 || text.length > linkUrlMaxLength) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return undefined;
  }
  if (url.username !== "" || url.password !== "" || url.port !== "") {
    return undefined;
  }
  const host = url.hostname;
  const allowed = isIpAddressHost(host)
    ? isPublicIpAddress(host)
    : isPublicHostName(host) && !isOwnZoneHost(host);
  if (!allowed || url.href.length > linkUrlMaxLength) {
    return undefined;
  }
  return url.href;
};
