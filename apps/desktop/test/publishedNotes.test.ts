import { assert, describe, it } from "@effect/vitest";
import { macReleaseNotesMaxBytes, macUpdateFeedUrl } from "@zeke/shared/desktopDownloads";
import { Effect, Result } from "effect";
import { fetchPublishedNotes, publishedNotesUrl } from "../src/main/updates/publishedNotes.ts";

/** A fetch that answers `response` and records what it was asked. */
const fakeFetch = (response: () => Response) => {
  const asked: Array<{ url: string; init: RequestInit | undefined }> = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    asked.push({ url: url instanceof Request ? url.url : url.toString(), init });
    return response();
  }) as typeof globalThis.fetch;
  return { fetch, asked };
};

/** A body that sends `chunks` chunks of `size` bytes, with no declared length. */
const streamOf = (chunks: number, size: number) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (let index = 0; index < chunks; index++) {
        controller.enqueue(new Uint8Array(size).fill(0x61));
      }
      controller.close();
    },
  });

describe("fetchPublishedNotes", () => {
  it.effect(
    "asks the fixed address beside the feed, sending nothing and following no redirect",
    () =>
      Effect.gen(function* () {
        const { fetch, asked } = fakeFetch(() => new Response('{"version":1}', { status: 200 }));
        assert.strictEqual(yield* fetchPublishedNotes(fetch), '{"version":1}');
        assert.strictEqual(publishedNotesUrl, `${macUpdateFeedUrl}/release-notes.json`);
        assert.strictEqual(asked[0]?.url, publishedNotesUrl);
        assert.strictEqual(asked[0]?.init?.redirect, "error");
        assert.strictEqual(asked[0]?.init?.credentials, "omit");
        assert.strictEqual(asked[0]?.init?.cache, "no-store");
      }),
  );

  it.effect("fails on anything but a 200", () =>
    Effect.gen(function* () {
      for (const status of [204, 301, 404, 503]) {
        const { fetch } = fakeFetch(() => new Response(status === 204 ? null : "x", { status }));
        assert.isTrue(
          Result.isFailure(yield* Effect.result(fetchPublishedNotes(fetch))),
          String(status),
        );
      }
      const { fetch: throwing } = fakeFetch(() => {
        throw new TypeError("redirect");
      });
      assert.isTrue(Result.isFailure(yield* Effect.result(fetchPublishedNotes(throwing))));
    }),
  );

  it.effect("fails on a body larger than the limit, declared or not", () =>
    Effect.gen(function* () {
      const { fetch: declared } = fakeFetch(
        () =>
          new Response("{}", {
            status: 200,
            headers: { "content-length": String(macReleaseNotesMaxBytes + 1) },
          }),
      );
      assert.isTrue(Result.isFailure(yield* Effect.result(fetchPublishedNotes(declared))));

      const { fetch: endless } = fakeFetch(
        () => new Response(streamOf(5, macReleaseNotesMaxBytes / 4), { status: 200 }),
      );
      assert.isTrue(Result.isFailure(yield* Effect.result(fetchPublishedNotes(endless))));

      const { fetch: atLimit } = fakeFetch(
        () => new Response(streamOf(4, macReleaseNotesMaxBytes / 4), { status: 200 }),
      );
      assert.strictEqual((yield* fetchPublishedNotes(atLimit)).length, macReleaseNotesMaxBytes);
    }),
  );

  it.effect("fails on a body that is not UTF-8", () =>
    Effect.gen(function* () {
      const { fetch } = fakeFetch(() => new Response(Uint8Array.of(0xff, 0xfe), { status: 200 }));
      assert.isTrue(Result.isFailure(yield* Effect.result(fetchPublishedNotes(fetch))));
    }),
  );
});
