import { type LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

/**
 * Which addresses an app may have. A person, or a server they trust, can name
 * any address, so one that leads back to this computer or its network is
 * refused, by what the name resolves to and not by how it looks.
 */

export interface AddressRules {
  /** `http:` and loopback addresses, for tests against a local server. Never a person's setting. */
  readonly allowsLoopback: boolean;
  readonly resolve: (hostname: string) => Promise<ReadonlyArray<LookupAddress>>;
}

export const systemResolve: AddressRules["resolve"] = (hostname) => lookup(hostname, { all: true });

/** Why a request failed. The words are fixed: an address or an answer may hold a secret. */
export type RemoteRequestProblem =
  "address_refused" | "unreachable" | "stopped" | "too_large" | "unreadable";

export class RemoteRequestError extends Error {
  readonly problem: RemoteRequestProblem;
  constructor(problem: RemoteRequestProblem) {
    super(`The request to the app failed: ${problem}.`);
    this.name = "RemoteRequestError";
    this.problem = problem;
  }
}

const loopback = new BlockList();
loopback.addSubnet("127.0.0.0", 8, "ipv4");
loopback.addAddress("::1", "ipv6");

const notPublicV4 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  notPublicV4.addSubnet(network, prefix, "ipv4");
}

const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
const notPublicV6 = new BlockList();
for (const [network, prefix] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const) {
  notPublicV6.addSubnet(network, prefix, "ipv6");
}

/** Networks with IPv6 alone reach IPv4 servers through these, so the IPv4 address inside counts. */
const nat64 = new BlockList();
nat64.addSubnet("64:ff9b::", 96, "ipv6");

const embeddedV4 = (address: string): string => {
  // The URL parser writes an IPv6 address in one way, its last 32 bits as two groups.
  const groups = new URL(`http://[${address}]`).hostname.slice(1, -1).split(":");
  const [high = 0, low = 0] = groups.slice(-2).map((group) => Number.parseInt(group || "0", 16));
  return [high >> 8, high & 255, low >> 8, low & 255].join(".");
};

export const isPublicAddress = (address: string): boolean => {
  switch (isIP(address)) {
    case 4:
      return !notPublicV4.check(address, "ipv4");
    case 6:
      return nat64.check(address, "ipv6")
        ? isPublicAddress(embeddedV4(address))
        : globalV6.check(address, "ipv6") && !notPublicV6.check(address, "ipv6");
    default:
      return false;
  }
};

const isLoopbackAddress = (address: string): boolean => {
  const version = isIP(address);
  return version !== 0 && loopback.check(address, version === 4 ? "ipv4" : "ipv6");
};

const isAllowed = (address: string, rules: AddressRules) =>
  isPublicAddress(address) || (rules.allowsLoopback && isLoopbackAddress(address));

const hostnameOf = (url: URL) => url.hostname.replace(/^\[|\]$/g, "");

/**
 * The parsed address, once its form is all right. A host written as an IP
 * address is checked here as well, since no lookup ever happens for it.
 */
export const checkedUrl = (address: string | URL, rules: AddressRules): URL => {
  const url = URL.parse(String(address));
  if (url === null || url.username !== "" || url.password !== "") {
    throw new RemoteRequestError("address_refused");
  }
  const hostname = hostnameOf(url);
  const isLocalHttp =
    rules.allowsLoopback && url.protocol === "http:" && isLoopbackAddress(hostname);
  if (
    (url.protocol !== "https:" && !isLocalHttp) ||
    (isIP(hostname) !== 0 && !isAllowed(hostname, rules))
  ) {
    throw new RemoteRequestError("address_refused");
  }
  return url;
};

/** What `hostname` resolves to. One address that is not allowed refuses them all. */
export const allowedAddressesOf = async (
  hostname: string,
  rules: AddressRules,
): Promise<ReadonlyArray<LookupAddress>> => {
  let addresses: ReadonlyArray<LookupAddress>;
  try {
    addresses = await rules.resolve(hostname);
  } catch {
    throw new RemoteRequestError("unreachable");
  }
  if (addresses.length === 0) {
    throw new RemoteRequestError("unreachable");
  }
  if (!addresses.every(({ address }) => isAllowed(address, rules))) {
    throw new RemoteRequestError("address_refused");
  }
  return addresses;
};

/** For an address that something else opens, the browser or a later request. */
export const checkAddress = async (address: string | URL, rules: AddressRules): Promise<void> => {
  const hostname = hostnameOf(checkedUrl(address, rules));
  if (isIP(hostname) === 0) {
    await allowedAddressesOf(hostname, rules);
  }
};
