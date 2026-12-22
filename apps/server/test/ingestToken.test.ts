import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { gzipSync } from "node:zlib";
import {
  checkIngestToken,
  type IngestTokenCheck,
  makeTokenScanner,
  maxInflatedIngestBytes,
} from "../src/analytics/ingestToken.ts";

const token = "phc_testtoken";
const other = "phc_someoneelse";

const bytesOf = (body: string | Uint8Array) =>
  typeof body === "string" ? new TextEncoder().encode(body) : new Uint8Array(body);

/** How a body was sent: its query, `Content-Type` and `Content-Encoding`. */
interface Sent {
  readonly query?: string;
  readonly type?: string;
  readonly encoding?: string;
}

const form = "application/x-www-form-urlencoded";
const base64Query = "compression=base64";

const check = (
  body: string | Uint8Array | undefined,
  options: Sent = {},
): Effect.Effect<IngestTokenCheck> =>
  Effect.promise(() =>
    checkIngestToken(
      {
        query: new URLSearchParams(options.query),
        contentType: options.type,
        contentEncoding: options.encoding,
        body: body === undefined ? undefined : bytesOf(body),
      },
      token,
    ),
  );

const base64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64");

/** `posthog-js`: `/e/`'s envelope around events that each carry the token too. */
const windowEvents = {
  api_key: token,
  batch: [
    { uuid: "1", event: "screen_viewed", properties: { token, distinct_id: "u", screen: "/x" } },
    {
      uuid: "2",
      event: "$exception",
      properties: { token, $exception_list: [{ value: 'é " }' }] },
    },
  ],
  sent_at: "2026-12-22T00:00:00.000Z",
};
const windowSnapshot = {
  uuid: "3",
  event: "$snapshot",
  properties: { $snapshot_data: [{ type: 2, data: { token: "[text]" } }], token },
};
const windowFlags = { token, distinct_id: "u", groups: {}, person_properties: { token: "x" } };

describe("checkIngestToken", () => {
  it.effect("takes every form our apps' SDKs send", () =>
    Effect.gen(function* () {
      const forms: ReadonlyArray<readonly [string, string | Uint8Array, Sent?]> = [
        [
          "window events, gzipped with nothing saying so",
          gzipSync(JSON.stringify(windowEvents)),
          { type: "text/plain", query: "ip=0&ver=1.458.8" },
        ],
        ["window events, plain", JSON.stringify(windowEvents), { type: "application/json" }],
        [
          "window events, as a beacon",
          base64(windowEvents),
          { type: "text/plain", query: "compression=base64&beacon=1" },
        ],
        ["window replay, one", gzipSync(JSON.stringify(windowSnapshot))],
        ["window replay, several", gzipSync(JSON.stringify([windowSnapshot, windowSnapshot]))],
        [
          "window flags, plain",
          JSON.stringify(windowFlags),
          { type: "application/json", query: "v=4" },
        ],
        [
          "window flags before the remote config",
          `data=${encodeURIComponent(base64(windowFlags))}`,
          { type: form, query: "v=4&compression=base64" },
        ],
        [
          "the desktop's main process",
          JSON.stringify({ api_key: token, event: "app_opened", distinct_id: "i", properties: {} }),
        ],
        ["mobile flags", JSON.stringify(windowFlags), { query: "v=2&config=true" }],
        [
          "the native recorders",
          gzipSync(JSON.stringify([{ event: "$snapshot", api_key: token, properties: {} }])),
          { type: "application/json; charset=utf-8", encoding: "gzip" },
        ],
        [
          "the native flags",
          JSON.stringify({ distinct_id: "u", api_key: token }),
          { type: "application/json; charset=utf-8", query: "v=2" },
        ],
        [
          "a form of plain JSON",
          `data=${encodeURIComponent(JSON.stringify(windowFlags))}`,
          { type: form },
        ],
        [
          "a form of base64 without saying so",
          `data=${encodeURIComponent(base64(windowFlags))}`,
          { type: form },
        ],
      ];
      for (const [name, body, options] of forms) {
        assert.strictEqual(yield* check(body, options), "ours", name);
      }
    }),
  );

  it.effect("refuses another project's token wherever PostHog may read one", () =>
    Effect.gen(function* () {
      const event = { event: "x", properties: {} };
      const smuggled = [
        { api_key: other, batch: [event] },
        { api_key: token, token: other, batch: [event] },
        { api_key: token, $token: other },
        { api_key: token, batch: [event, { ...event, api_key: other }] },
        { api_key: token, batch: [{ event: "x", properties: { token: other } }] },
        [
          { ...event, token },
          { ...event, token: other },
        ],
        { event: "x", token, properties: { token: other } },
      ];
      for (const body of smuggled) {
        const text = JSON.stringify(body);
        assert.strictEqual(yield* check(text), "refused", text);
        assert.strictEqual(yield* check(gzipSync(text)), "refused", text);
        assert.strictEqual(yield* check(base64(body), { query: base64Query }), "refused", text);
        for (const data of [text, base64(body)]) {
          const sent = `data=${encodeURIComponent(data)}`;
          assert.strictEqual(yield* check(sent, { type: form }), "refused", sent);
        }
      }
      // The name spelled with an escape, and a second document behind the first.
      assert.strictEqual(
        yield* check(`{"api_key":"${token}","\\u0074oken":"${other}"}`),
        "refused",
      );
      assert.strictEqual(yield* check(`{"api_key":"${token}"}{"api_key":"${other}"}`), "refused");
      const own = JSON.stringify(windowEvents);
      for (const query of [
        `token=${other}`,
        `token=${token}&token=${other}`,
        `api_key=${other}`,
        `d%61ta=${base64({ api_key: other })}`,
      ]) {
        assert.strictEqual(yield* check(own, { query }), "refused", query);
      }
      const data = `data=${encodeURIComponent(base64(windowFlags))}`;
      for (const body of [
        `${data}&token=${other}`,
        `${data}&data=${encodeURIComponent(base64({ token: other }))}`,
        `${data}&compression=lz64`,
      ]) {
        assert.strictEqual(yield* check(body, { type: form }), "refused", body);
      }
    }),
  );

  it.effect("reads a form as a form, whatever its first byte", () =>
    Effect.gen(function* () {
      const theirs = encodeURIComponent(base64({ api_key: other, event: "x" }));
      // One JSON document of ours, and to PostHog a form with their events in `data`.
      const both = `{"api_key":"${token}","x":"&data=${theirs}&y="}`;
      assert.strictEqual(
        yield* check(both, { type: "text/plain" }),
        "ours",
        "never read as a form",
      );
      for (const type of [form, "Application/X-WWW-Form-Urlencoded; charset=utf-8"]) {
        for (const query of ["", base64Query, "compression=gzip-js"]) {
          for (const encoding of [undefined, "gzip"]) {
            for (const body of [both, `[${both}]`, gzipSync(both)]) {
              assert.strictEqual(
                yield* check(body, {
                  type,
                  query,
                  ...(encoding === undefined ? {} : { encoding }),
                }),
                "refused",
              );
            }
          }
        }
      }
      // And no `data=` is looked for in what is not one.
      const own = `data=${encodeURIComponent(base64(windowFlags))}`;
      for (const query of ["", base64Query]) {
        assert.strictEqual(yield* check(own, { type: "text/plain", query }), "refused");
      }
    }),
  );

  it.effect("refuses every type, compression and encoding our SDKs do not send", () =>
    Effect.gen(function* () {
      const own = JSON.stringify(windowEvents);
      const packed = gzipSync(own);
      const refused: ReadonlyArray<readonly [string | Uint8Array, Sent]> = [
        [own, { type: "multipart/form-data; boundary=x" }],
        [own, { type: "application/octet-stream" }],
        [own, { type: "text/plain, application/x-www-form-urlencoded" }],
        [own, { query: "compression=lz64" }],
        [own, { query: "compression=" }],
        [base64(windowEvents), { query: "compression=base64&compression=lz64" }],
        [base64(windowEvents), { query: "compression=BASE64" }],
        // Said to be base64, and is not; and the other way around.
        [own, { query: base64Query }],
        [packed, { query: base64Query }],
        [base64(windowEvents), {}],
        // Said to be gzip, and is not.
        [own, { encoding: "gzip" }],
        [packed, { encoding: "gzip, br" }],
        [packed, { encoding: "deflate" }],
      ];
      for (const [body, sent] of refused) {
        assert.strictEqual(yield* check(body, sent), "refused", JSON.stringify(sent));
      }
      assert.strictEqual(yield* check(packed, { encoding: "GZIP" }), "ours");
    }),
  );

  it.effect("reads long base64 broken into lines, and never skips a space", () =>
    Effect.gen(function* () {
      const long = (key: string) =>
        base64({ api_key: token, x: "y".repeat(200_000), token: key }).replace(/.{76}/g, "$&\n");
      const sent: Sent = { type: "text/plain", query: base64Query };
      assert.strictEqual(yield* check(long(token), sent), "ours");
      assert.strictEqual(yield* check(long(other), sent), "refused");
      assert.strictEqual(
        yield* check(`data=${encodeURIComponent(long(token))}`, { type: form, query: base64Query }),
        "ours",
      );
      // In a form an unescaped `+` is a space, which PostHog may read as either.
      const spaced = base64(windowFlags).replace(/^.{40}/, "$& ");
      assert.strictEqual(yield* check(spaced, sent), "refused");
      assert.strictEqual(yield* check(`data=${spaced}`, { type: form }), "refused");
    }),
  );

  it.effect("stops inflating at the cap", () =>
    Effect.gen(function* () {
      const own = `{"api_key":"${token}"}`;
      const sized = (length: number) => gzipSync(own.padEnd(length, " "));
      assert.strictEqual(yield* check(sized(maxInflatedIngestBytes)), "ours");
      assert.strictEqual(yield* check(sized(maxInflatedIngestBytes + 1)), "too-large");
    }),
  );

  it.effect("refuses a body that names no project, or that it cannot read", () =>
    Effect.gen(function* () {
      for (const body of [
        undefined,
        "",
        "{}",
        "[]",
        '{"event":"x"}',
        // Somewhere PostHog does not look.
        `{"event":"x","properties":{"nested":{"token":"${token}"}}}`,
        `{"event":"${token}"}`,
        `"${token}"`,
        `{"api_key":"${token}"`,
        "not json",
        "data=%%%",
        gzipSync(gzipSync(JSON.stringify(windowEvents))),
        gzipSync(JSON.stringify(windowEvents)).subarray(0, 40),
      ]) {
        assert.strictEqual(yield* check(body), "refused", String(body));
      }
      assert.strictEqual(yield* check("data=%%%", { type: form }), "refused");
      assert.strictEqual(yield* check("%%%", { query: base64Query }), "refused");
      assert.strictEqual(yield* check(JSON.stringify(windowEvents), { encoding: "br" }), "refused");
    }),
  );
});

describe("makeTokenScanner", () => {
  it("reads a document cut anywhere", () => {
    const bytes = bytesOf(JSON.stringify([windowSnapshot, ...windowEvents.batch], null, 2));
    for (let cut = 0; cut <= bytes.length; cut += 1) {
      const scanner = makeTokenScanner(token);
      scanner.write(bytes.subarray(0, cut));
      assert.strictEqual(scanner.isOurs(), cut === bytes.length);
      scanner.write(bytes.subarray(cut));
      assert.isTrue(scanner.isOurs(), String(cut));
    }
  });

  it("holds nothing for a document nested as deep as it is long", () => {
    const scanner = makeTokenScanner(token);
    scanner.write(bytesOf(`{"api_key":"${token}","x":`));
    const deeper = bytesOf("[".repeat(100_000));
    const back = bytesOf("]".repeat(100_000));
    for (let round = 0; round < 20; round += 1) scanner.write(deeper);
    for (let round = 0; round < 20; round += 1) scanner.write(back);
    assert.isFalse(scanner.isOurs());
    scanner.write(bytesOf("}"));
    assert.isTrue(scanner.isOurs());
  });
});
