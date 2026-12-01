/**
 * The rules of `pnpm dev:tunnel` (`devTunnel.ts`), as pure functions the
 * tests call: where the cloudflared config file is, the public address its
 * `ingress` gives, and how that address is kept out of everything the
 * command prints. See `docs/operations/dev-tunnel.md`.
 *
 * The address is a developer's own, so nothing here ever puts it in a
 * sentence: problems name the file, never what is in it.
 */

/** The setting that names another cloudflared config file. */
export const tunnelConfigVariable = "ZEKE_TUNNEL_CONFIG";

/** The config file's place under the home folder, when the setting is not set. */
export const defaultTunnelConfig = ".cloudflared/zeke-desktop-dev.yml";

/** The local Worker's address, which the tunnel must forward to (`alchemy dev`'s fixed port). */
export const localService = "http://localhost:1337";

/** What the command prints in place of the address, in its own lines and in its children's. */
export const hiddenAddress = "<tunnel address>";

/** The config file to read: the setting's value, or the default under `home`. */
export const tunnelConfigPath = (
  env: Readonly<Record<string, string | undefined>>,
  home: string,
) => {
  const configured = env[tunnelConfigVariable]?.trim();
  return configured !== undefined && configured !== ""
    ? configured
    : `${home.replace(/\/+$/, "")}/${defaultTunnelConfig}`;
};

/** A path as the command prints it: the home folder as `~`, so no user name is shown. */
export const shownPath = (path: string, home: string) =>
  home !== "" && path.startsWith(`${home}/`) ? `~/${path.slice(home.length + 1)}` : path;

export type TunnelConfig =
  | { readonly ok: true; readonly hostname: string }
  | { readonly ok: false; readonly problem: string };

/** A host name as cloudflared's `ingress` takes it: letters, digits, dots and hyphens, no wildcard. */
const hostnamePattern =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

/** A YAML scalar as written on one line: its comment and its quotes taken away. */
const scalarOf = (raw: string) => {
  const text = raw.trim();
  if (text.startsWith('"') || text.startsWith("'")) {
    const quote = text[0];
    const end = text.indexOf(quote ?? "", 1);
    return end === -1 ? text.slice(1) : text.slice(1, end);
  }
  const comment = text.search(/\s#/);
  return (comment === -1 ? text : text.slice(0, comment)).trim();
};

/** `key: value` in a line of a mapping, or `undefined`. */
const keyValueOf = (text: string) => {
  const match = /^([A-Za-z_-]+):(?:\s+(.*))?$/.exec(text);
  if (match === null) {
    return undefined;
  }
  return { key: match[1] ?? "", value: scalarOf(match[2] ?? "") };
};

const indentOf = (line: string) => line.length - line.trimStart().length;

/**
 * The entries of the top-level `ingress:` list, each as its keys and
 * values. Only the shape cloudflared's guide writes is read: a block list
 * of mappings, one `key: value` per line. Anything else gives no entries.
 */
const ingressEntries = (text: string): ReadonlyArray<Readonly<Record<string, string>>> => {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => /^ingress:\s*(#.*)?$/.test(line));
  if (start === -1) {
    return [];
  }
  const entries: Array<Record<string, string>> = [];
  let current: Record<string, string> | undefined;
  for (const line of lines.slice(start + 1)) {
    const content = line.trim();
    if (content === "" || content.startsWith("#")) {
      continue;
    }
    if (indentOf(line) === 0 && !content.startsWith("-")) {
      // The next top-level key: the list ended.
      break;
    }
    if (content.startsWith("-")) {
      current = {};
      entries.push(current);
      const rest = content.slice(1).trim();
      const pair = rest === "" ? undefined : keyValueOf(rest);
      if (pair !== undefined) {
        current[pair.key] = pair.value;
      }
      continue;
    }
    const pair = keyValueOf(content);
    if (pair !== undefined && current !== undefined) {
      current[pair.key] = pair.value;
    }
  }
  return entries;
};

/** The service an ingress entry names, as the comparison with {@link localService} needs it. */
const normalService = (service: string) => service.trim().replace(/\/+$/, "").toLowerCase();

/**
 * The public host name in a cloudflared config file's text: the first
 * `ingress` entry with a `hostname`, whose `service` must be the local
 * Worker ({@link localService}). The problem, when there is one, says what
 * to fix without quoting the file.
 */
export const readTunnelConfig = (text: string): TunnelConfig => {
  const entries = ingressEntries(text);
  if (entries.length === 0) {
    return {
      ok: false,
      problem: "it has no ingress list. Add one as docs/operations/dev-tunnel.md shows.",
    };
  }
  const entry = entries.find((candidate) => (candidate["hostname"] ?? "") !== "");
  if (entry === undefined) {
    return {
      ok: false,
      problem: "no ingress entry has a hostname. Add your tunnel's address as the first entry.",
    };
  }
  const hostname = entry["hostname"] ?? "";
  if (!hostnamePattern.test(hostname)) {
    return {
      ok: false,
      problem:
        "the first ingress hostname is not a plain host name (no scheme, path, port or wildcard).",
    };
  }
  if (normalService(entry["service"] ?? "") !== localService) {
    return {
      ok: false,
      problem: `the first ingress entry with a hostname must have service: ${localService}.`,
    };
  }
  return { ok: true, hostname: hostname.toLowerCase() };
};

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `text` with every mention of `hostname`, in any letter case, replaced by {@link hiddenAddress}. */
export const redactHostname = (text: string, hostname: string) =>
  hostname === "" ? text : text.replace(new RegExp(escapeRegExp(hostname), "gi"), hiddenAddress);

/** The most of an unfinished line a splitter keeps before it lets part of it out. */
export const maxPendingLength = 16 * 1024;

/**
 * Splits a child's output into whole lines with every mention of
 * `hostname` redacted ({@link redactHostname}), so an address split across
 * two chunks is still redacted: `push` answers the complete lines so far
 * and keeps the rest, `flush` answers what is left when the output ends.
 *
 * A line that never ends is not kept whole: once more than `maxPending`
 * characters wait, the splitter redacts them and lets all but the last
 * `hostname.length - 1` out as a line of their own. Every mention lying
 * wholly in what waits is redacted before the cut, and a mention the next
 * chunk completes starts within the part kept, so no mention is ever let
 * out in pieces.
 */
export const makeLineSplitter = (hostname: string, maxPending = maxPendingLength) => {
  let pending = "";
  const carry = Math.max(hostname.length - 1, 0);
  return {
    push: (chunk: string): ReadonlyArray<string> => {
      const lines = (pending + chunk).split("\n");
      pending = lines.pop() ?? "";
      const out = lines.map((line) => redactHostname(line, hostname));
      if (pending.length > maxPending) {
        const redacted = redactHostname(pending, hostname);
        const cut = Math.max(redacted.length - carry, 0);
        out.push(redacted.slice(0, cut));
        pending = redacted.slice(cut);
      }
      return out;
    },
    flush: (): ReadonlyArray<string> => {
      const rest = pending;
      pending = "";
      return rest === "" ? [] : [redactHostname(rest, hostname)];
    },
  };
};
