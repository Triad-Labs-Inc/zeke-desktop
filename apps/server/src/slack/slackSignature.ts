import { ByteSize, Effect } from "effect";

/**
 * Checking that a request to the events address came from Slack, before
 * anything reads what it says (https://docs.slack.dev/authentication/verifying-requests-from-slack):
 * `X-Slack-Signature` must be `v0=` and the hex HMAC-SHA256, keyed with
 * the app's signing secret, of `v0:<X-Slack-Request-Timestamp>:<raw
 * body>`, and the timestamp within five minutes of now. Web Crypto's
 * `verify` compares in constant time.
 */

/** How far Slack's timestamp may be from the server's clock, either way. */
export const slackSignatureMaxAgeSeconds = 5 * 60;

/**
 * The most body bytes the events address reads. Slack's events are a few
 * kilobytes; a larger body is refused before it is read whole.
 */
export const slackEventsMaxBodySize = ByteSize.kibibytes(256);

const encoder = new TextEncoder();

const hmacKey = (signingSecret: string, usage: "sign" | "verify") =>
  Effect.promise(() =>
    crypto.subtle.importKey(
      "raw",
      encoder.encode(signingSecret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      [usage],
    ),
  );

/** `v0:<timestamp>:` followed by the body's bytes: what Slack signs. */
const baseOf = (timestamp: string, body: Uint8Array) => {
  const prefix = encoder.encode(`v0:${timestamp}:`);
  const base = new Uint8Array(prefix.length + body.length);
  base.set(prefix);
  base.set(body, prefix.length);
  return base;
};

const fromHex = (hex: string) => {
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
};

/**
 * Whether the request is Slack's: a timestamp of digits within
 * {@link slackSignatureMaxAgeSeconds} of `nowSeconds`, and a signature
 * that matches. Any missing or malformed header is `false`.
 */
export const isSlackSigned = (input: {
  readonly signingSecret: string;
  readonly timestamp: string | undefined;
  readonly signature: string | undefined;
  readonly body: Uint8Array;
  readonly nowSeconds: number;
}): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const { timestamp, signature } = input;
    if (timestamp === undefined || !/^[0-9]{1,12}$/.test(timestamp)) {
      return false;
    }
    if (Math.abs(input.nowSeconds - Number(timestamp)) > slackSignatureMaxAgeSeconds) {
      return false;
    }
    if (signature === undefined || !/^v0=[0-9a-f]{64}$/i.test(signature)) {
      return false;
    }
    const key = yield* hmacKey(input.signingSecret, "verify");
    return yield* Effect.promise(() =>
      crypto.subtle.verify("HMAC", key, fromHex(signature.slice(3)), baseOf(timestamp, input.body)),
    );
  });

/**
 * The `X-Slack-Signature` Slack would send for `body` at `timestamp`: for
 * the local stand-in for Slack in the tests, which signs its events as
 * Slack does.
 */
export const slackSignatureOf = (signingSecret: string, timestamp: string, body: Uint8Array) =>
  Effect.gen(function* () {
    const key = yield* hmacKey(signingSecret, "sign");
    const mac = yield* Effect.promise(() =>
      crypto.subtle.sign("HMAC", key, baseOf(timestamp, body)),
    );
    return `v0=${[...new Uint8Array(mac)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  });
