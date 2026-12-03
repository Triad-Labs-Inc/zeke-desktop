import { assert, describe, it } from "@effect/vitest";
import { isMemberPictureAddress } from "@zeke/shared/slackIcons";
import { Duration, Effect, Exit } from "effect";
import { allowedBy, fetchPicture, type PictureRules } from "../src/otherSiteFetch.ts";

/**
 * The one picture fetch (`otherSiteFetch.ts`) with a stand-in `fetch`: the
 * host check on every hop, the redirects' limit, the bound before and
 * while reading, the kinds by bytes and the time limit.
 */

const allowed = "https://lh3.googleusercontent.com/a/test-picture=s96-c";
const alsoAllowed = "https://lh4.googleusercontent.com/a/test-picture=s96-c";

/** Four allowed addresses, each redirecting to the next. */
const hops = [
  "https://lh3.googleusercontent.com/a/test-hop-1",
  "https://lh3.googleusercontent.com/a/test-hop-2",
  "https://lh3.googleusercontent.com/a/test-hop-3",
  "https://lh3.googleusercontent.com/a/test-hop-4",
] as const;

const rules: PictureRules = {
  isAllowed: allowedBy(isMemberPictureAddress),
  kinds: ["png", "jpeg", "gif"],
  maxBytes: 1024,
  redirects: 2,
  timeout: Duration.seconds(5),
};

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1, 2]);

/** A stand-in `fetch` answering each address with `answers`' response; records every call. */
const standIn = (answers: Record<string, () => Response>) => {
  const asked: Array<{ readonly url: string; readonly init: RequestInit | undefined }> = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    asked.push({ url, init });
    const answer = answers[url];
    return Promise.resolve(answer === undefined ? new Response("", { status: 404 }) : answer());
  };
  return { fetch, asked };
};

const redirectTo = (location: string) => () =>
  new Response("", { status: 302, headers: { location } });

const refused = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) && JSON.stringify(exit.cause).includes("PictureRefused");

describe("the picture fetch", () => {
  it.effect("fetches an allowed picture with no credentials and redirects by hand", () =>
    Effect.gen(function* () {
      const { fetch, asked } = standIn({
        [allowed]: redirectTo(alsoAllowed),
        [alsoAllowed]: () =>
          new Response(png, { status: 200, headers: { "content-type": "text/html" } }),
      });
      const picture = yield* fetchPicture(fetch, allowed, rules);
      assert.strictEqual(picture.kind, "png");
      assert.deepStrictEqual(picture.bytes, png);
      assert.deepStrictEqual(
        asked.map((call) => call.url),
        [allowed, alsoAllowed],
      );
      for (const call of asked) {
        assert.strictEqual(call.init?.redirect, "manual");
        assert.strictEqual(call.init?.credentials, "omit");
        assert.strictEqual(call.init?.method, "GET");
      }
    }),
  );

  it.effect("never asks an address that is not allowed, first or redirected", () =>
    Effect.gen(function* () {
      for (const [start, answers] of [
        ["http://lh3.googleusercontent.com/a/test", {}],
        ["https://pictures.example.com/test.png", {}],
        ["https://127.0.0.1/test.png", {}],
        [allowed, { [allowed]: redirectTo("https://pictures.example.com/test.png") }],
        [allowed, { [allowed]: redirectTo("http://lh3.googleusercontent.com/a/test") }],
        [allowed, { [allowed]: redirectTo("https://169.254.169.254/latest/meta-data") }],
        [allowed, { [allowed]: redirectTo("//pictures.example.com/test.png") }],
        [allowed, { [allowed]: () => new Response("", { status: 302 }) }],
      ] as const) {
        const { fetch, asked } = standIn(answers);
        assert.isTrue(refused(yield* Effect.exit(fetchPicture(fetch, start, rules))));
        assert.isTrue(asked.every((call) => isMemberPictureAddress(call.url)));
      }
    }),
  );

  it.effect("follows at most the redirects allowed", () =>
    Effect.gen(function* () {
      const [first, second, third, fourth] = hops;
      const loop = standIn({
        [first]: redirectTo(second),
        [second]: redirectTo(third),
        [third]: redirectTo(fourth),
        [fourth]: () => new Response(png, { status: 200 }),
      });
      assert.isTrue(refused(yield* Effect.exit(fetchPicture(loop.fetch, first, rules))));
      assert.lengthOf(loop.asked, 3);
    }),
  );

  it.effect("refuses a picture too large, said or streamed, without reading it whole", () =>
    Effect.gen(function* () {
      const said = standIn({
        [allowed]: () =>
          new Response(png, { status: 200, headers: { "content-length": String(1025) } }),
      });
      assert.isTrue(refused(yield* Effect.exit(fetchPicture(said.fetch, allowed, rules))));

      let pulled = 0;
      let cancelled = false;
      const endless = new ReadableStream<Uint8Array>({
        pull: (controller) => {
          pulled += 1;
          controller.enqueue(pulled === 1 ? png : new Uint8Array(512));
        },
        cancel: () => {
          cancelled = true;
        },
      });
      const streamed = standIn({ [allowed]: () => new Response(endless, { status: 200 }) });
      assert.isTrue(refused(yield* Effect.exit(fetchPicture(streamed.fetch, allowed, rules))));
      assert.isTrue(cancelled);
      assert.isAtMost(pulled, 4);
    }),
  );

  it.effect("takes the kind from the bytes alone, of the caller's kinds only", () =>
    Effect.gen(function* () {
      const webp = new TextEncoder().encode("RIFF\u0000\u0000\u0000\u0000WEBPVP8 ");
      const svg = new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>");
      for (const bytes of [webp, svg, new Uint8Array()]) {
        const { fetch } = standIn({
          [allowed]: () =>
            new Response(bytes, { status: 200, headers: { "content-type": "image/png" } }),
        });
        assert.isTrue(refused(yield* Effect.exit(fetchPicture(fetch, allowed, rules))));
      }
    }),
  );

  it.effect("refuses an answer other than 200 or a redirect", () =>
    Effect.gen(function* () {
      for (const status of [204, 404, 500]) {
        const { fetch } = standIn({
          [allowed]: () => new Response(status === 204 ? null : png, { status }),
        });
        assert.isTrue(refused(yield* Effect.exit(fetchPicture(fetch, allowed, rules))));
      }
    }),
  );

  it.live("gives up after the time limit, redirects included", () =>
    Effect.gen(function* () {
      let aborted = false;
      const hanging: typeof globalThis.fetch = (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          });
        });
      const started = Date.now();
      const exit = yield* Effect.exit(
        fetchPicture(hanging, allowed, { ...rules, timeout: Duration.millis(50) }),
      );
      assert.isTrue(refused(exit));
      assert.isBelow(Date.now() - started, 2000);
      assert.isTrue(aborted);
    }),
  );
});
