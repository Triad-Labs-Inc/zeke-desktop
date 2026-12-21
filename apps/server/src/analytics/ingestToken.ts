import { createGunzip } from "node:zlib";

/**
 * Whether a request to `/ingest` is for our own PostHog project: the check
 * that keeps the proxy from relaying anyone else's events. A project token
 * is public (every app carries it), so this proves nothing about who sends;
 * `ingestProxy.ts` limits how much one address may send.
 *
 * What our apps send, read from their SDKs' sources:
 *
 * - `posthog-js` (the desktop window): `/e/` as `{ api_key, batch }`, `/s/`
 *   as one event or an array of events with `properties.token`, `/flags/`
 *   as `{ token }`. Gzipped as `text/plain` with no `Content-Encoding` and
 *   no `compression` parameter, so gzip is told by its first bytes; or
 *   plain JSON; or, with `compression=base64`, base64 of the JSON: bare as
 *   `text/plain` for beacons, and as a form's one field `data` for flags
 *   before the remote config.
 * - The desktop's main process (`postHogTransport.ts`): one JSON event with
 *   `api_key`.
 * - `posthog-react-native`: `/flags/` as JSON `{ token }`; its native
 *   recorders' `/s/` as an array of events with `api_key` each, and
 *   `/flags` with `api_key`, gzipped with `Content-Encoding`. Its events go
 *   to `/i/v1/…`, which carries the token in `Authorization` instead
 *   (`isOwnBearer`).
 *
 * PostHog picks how to read a body from its content type and `compression`,
 * so this reads them the same way, and refuses every combination above does
 * not name: a body the two read differently could show us our token and
 * PostHog another project's.
 *
 * A body can be 10 MiB and inflate a thousandfold, so nothing inflated or
 * parsed is ever kept: the JSON is scanned as it comes, holding only the
 * places a token can be. Every token found must be ours, not just the
 * first, so one of ours cannot carry another project's events along.
 */

/** Above the 20 to 25 MiB PostHog itself takes inflated; only a bomb is larger. */
export const maxInflatedIngestBytes = 32 * 1024 * 1024;

export type IngestTokenCheck = "ours" | "refused" | "too-large";

/** The names PostHog reads a project token from. */
const tokenNames: ReadonlySet<string> = new Set(["token", "api_key", "$token"]);

/** No name or token looked for is longer, even with every character escaped. */
const maxKeptText = 2048;

const quote = 0x22;
const backslash = 0x5c;
const openBrace = 0x7b;
const closeBrace = 0x7d;
const openBracket = 0x5b;
const closeBracket = 0x5d;
const comma = 0x2c;
const colon = 0x3a;

const isSpace = (byte: number) => byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09;

/** The containers a token can be in: an event, a list of events, an event's `properties`. */
type Place = "event" | "events" | "properties";

/** A string's own text; `undefined` when it is malformed. */
const unescaped = (raw: string): string | undefined => {
  if (!raw.includes("\\")) {
    return raw;
  }
  try {
    const value: unknown = JSON.parse(`"${raw}"`);
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Scans one JSON document, given in pieces, for project tokens: at the top,
 * in each event of a top-level array or of `batch`, and in an event's
 * `properties`. It keeps no value, and counts depth instead of nesting, so
 * its memory never grows with the document. It is exact for valid JSON;
 * what is not JSON, PostHog refuses anyway.
 */
export const makeTokenScanner = (token: string) => {
  const places: Array<Place> = [];
  /** How deep inside a value no token can be in; 0 outside one. */
  let skippedDepth = 0;
  let name: string | undefined;
  let expectsName = false;
  let inString = false;
  let escaped = false;
  let keepsText = false;
  let text = "";
  let found = false;
  let refused = false;
  let finished = false;

  const placeOf = (byte: number): Place | undefined => {
    const parent = places.at(-1);
    if (byte === openBrace) {
      return parent === undefined || parent === "events"
        ? "event"
        : parent === "event" && name === "properties"
          ? "properties"
          : undefined;
    }
    return parent === undefined || (parent === "event" && name === "batch" && places.length === 1)
      ? "events"
      : undefined;
  };

  const stringEnded = () => {
    if (!keepsText) {
      return;
    }
    const value = unescaped(text);
    if (value === undefined) {
      refused = true;
    } else if (expectsName) {
      name = value;
    } else if (value === token) {
      found = true;
    } else {
      refused = true;
    }
  };

  /** Whether the string that starts now is a member's name or a token. */
  const stringMatters = () => {
    const place = places.at(-1);
    if (skippedDepth > 0 || place === undefined || place === "events") {
      return false;
    }
    if (expectsName) {
      return true;
    }
    // Only PostHog's own `token` counts in `properties`: the rest are the event's.
    return name !== undefined && (place === "properties" ? name === "token" : tokenNames.has(name));
  };

  const write = (bytes: Uint8Array) => {
    for (let index = 0; index < bytes.length && !refused; index += 1) {
      const byte = bytes[index] ?? 0;
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (byte === backslash) {
          escaped = true;
        } else if (byte === quote) {
          inString = false;
          stringEnded();
          continue;
        }
        if (keepsText && text.length <= maxKeptText) {
          text += String.fromCharCode(byte);
        }
        continue;
      }
      if (isSpace(byte)) {
        continue;
      }
      if (finished || (places.length === 0 && byte !== openBrace && byte !== openBracket)) {
        // A second document, or one that is neither an object nor an array.
        refused = true;
      } else if (byte === quote) {
        inString = true;
        keepsText = stringMatters();
        text = "";
      } else if (byte === openBrace || byte === openBracket) {
        const place = skippedDepth > 0 ? undefined : placeOf(byte);
        if (place === undefined) {
          skippedDepth += 1;
        } else {
          places.push(place);
          expectsName = byte === openBrace;
          name = undefined;
        }
      } else if (byte === closeBrace || byte === closeBracket) {
        if (skippedDepth > 0) {
          skippedDepth -= 1;
        } else {
          places.pop();
          expectsName = false;
          name = undefined;
          finished = places.length === 0;
        }
      } else if (skippedDepth === 0 && byte === comma) {
        expectsName = places.at(-1) !== "events";
        name = undefined;
      } else if (skippedDepth === 0 && byte === colon) {
        expectsName = false;
      }
    }
  };

  return {
    write,
    refused: () => refused,
    /** Whether the whole document was read, held our token, and held no other. */
    isOurs: () => finished && found && !refused,
  };
};

/** Whether `Authorization` is our own project's token, as capture v1 sends it. */
export const isOwnBearer = (authorization: string | undefined, token: string): boolean =>
  authorization === `Bearer ${token}`;

const formMediaType = "application/x-www-form-urlencoded";

const allowedMediaTypes: ReadonlySet<string> = new Set([
  "",
  "application/json",
  "text/plain",
  formMediaType,
]);

const allowedCompressions: ReadonlySet<string> = new Set(["gzip-js", "gzip", "base64"]);

/** The media type alone, without parameters; `""` without a `Content-Type`. */
export const mediaTypeOf = (contentType: string | undefined): string =>
  contentType?.split(";")[0]?.trim().toLowerCase() ?? "";

const isGzip = (bytes: Uint8Array) => bytes[0] === 0x1f && bytes[1] === 0x8b;

const checkJson = (bytes: Uint8Array, token: string): IngestTokenCheck => {
  const scanner = makeTokenScanner(token);
  scanner.write(bytes);
  return scanner.isOurs() ? "ours" : "refused";
};

/** `atob` takes whole groups of four characters. */
const base64Slice = 64 * 1024;

const checkBase64 = (encoded: string, token: string): IngestTokenCheck => {
  // A space may be a form's `+`, which would shift every byte after it: not
  // whitespace to skip like a line break. Our SDKs send neither.
  if (encoded.includes(" ")) {
    return "refused";
  }
  const packed = encoded.replace(/\s+/g, "");
  const scanner = makeTokenScanner(token);
  try {
    for (let start = 0; start < packed.length && !scanner.refused(); start += base64Slice) {
      const decoded = atob(packed.slice(start, start + base64Slice));
      scanner.write(Uint8Array.from(decoded, (character) => character.charCodeAt(0)));
    }
  } catch {
    return "refused";
  }
  return scanner.isOurs() ? "ours" : "refused";
};

/**
 * A form with `data` as its one field, as our SDK sends it: any other field
 * could name a project, or another way to read `data`.
 */
const checkForm = (
  body: string,
  compression: string | undefined,
  token: string,
): IngestTokenCheck => {
  const [field, ...more] = new URLSearchParams(body);
  if (field === undefined || more.length > 0 || field[0] !== "data") {
    return "refused";
  }
  const data = field[1];
  if (compression === "base64" || !/^\s*[[{]/.test(data)) {
    return checkBase64(data, token);
  }
  return checkJson(new TextEncoder().encode(data), token);
};

/**
 * Inflates through Node's stream, a few kilobytes at a time and only as
 * fast as they are scanned. (`DecompressionStream` has no backpressure in
 * Workers: it would inflate a whole bomb before the first read.)
 */
const checkGzip = async (bytes: Uint8Array, token: string): Promise<IngestTokenCheck> => {
  const scanner = makeTokenScanner(token);
  const gunzip = createGunzip();
  let total = 0;
  try {
    gunzip.end(bytes);
    // Leaving the loop early destroys the stream.
    for await (const chunk of gunzip) {
      const inflated: unknown = chunk;
      if (!(inflated instanceof Uint8Array)) {
        return "refused";
      }
      total += inflated.byteLength;
      if (total > maxInflatedIngestBytes) {
        return "too-large";
      }
      scanner.write(inflated);
      if (scanner.refused()) {
        return "refused";
      }
    }
  } catch {
    return "refused";
  }
  return scanner.isOurs() ? "ours" : "refused";
};

/** Whether every token named in the query is ours. */
const hasOnlyOwnTokens = (parameters: URLSearchParams, token: string) =>
  [...tokenNames].every((name) => parameters.getAll(name).every((value) => value === token));

/** Whether a `POST` to one of PostHog's body-token paths is for our project alone. */
export const checkIngestToken = async (
  request: {
    readonly query: URLSearchParams;
    readonly contentType: string | undefined;
    readonly contentEncoding: string | undefined;
    readonly body: Uint8Array | undefined;
  },
  token: string,
): Promise<IngestTokenCheck> => {
  const { query, contentType, contentEncoding, body } = request;
  // PostHog reads a payload in `data` before the body; no app of ours sends one.
  if (body === undefined || query.has("data") || !hasOnlyOwnTokens(query, token)) {
    return "refused";
  }
  const mediaType = mediaTypeOf(contentType);
  const [compression, ...moreCompressions] = query.getAll("compression");
  if (
    !allowedMediaTypes.has(mediaType) ||
    moreCompressions.length > 0 ||
    (compression !== undefined && !allowedCompressions.has(compression))
  ) {
    return "refused";
  }
  const gzipped = isGzip(body);
  const encoding = contentEncoding?.trim().toLowerCase() ?? "";
  if (encoding !== "" && encoding !== "identity" && !(encoding === "gzip" && gzipped)) {
    return "refused";
  }
  if (mediaType === formMediaType) {
    // Never gzipped by our SDKs. PostHog may read a gzip file's own bytes as
    // the form (its header can hold any text), so it is refused, not inflated.
    return gzipped || (compression !== undefined && compression !== "base64")
      ? "refused"
      : checkForm(new TextDecoder().decode(body), compression, token);
  }
  if (compression === "base64") {
    return checkBase64(new TextDecoder().decode(body), token);
  }
  return gzipped ? checkGzip(body, token) : checkJson(body, token);
};
