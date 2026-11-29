import {
  macFileUrlOf,
  macReleaseNotesFile,
  macReleaseNotesMaxBytes,
} from "@zeke/shared/desktopDownloads";
import { Effect, Schema } from "effect";

/**
 * Fetching the release notes a release publishes beside the feed
 * (`release-notes.json`), from the fixed address in `desktopDownloads.ts`.
 * Only a copy that updates itself asks (`electronServices.ts`), so a
 * development run never asks production. The request sends no cookie,
 * follows no redirect, stores nothing, and its body is read only up to
 * `macReleaseNotesMaxBytes`: the bucket is not trusted. What it read is
 * decoded by `ReleaseNotes.ts`. Nothing about why it failed is kept.
 */

/** Fetching the published notes failed. */
export class PublishedNotesFailed extends Schema.TaggedError<
  PublishedNotesFailed,
  { readonly brand: unique symbol }
>()("PublishedNotesFailed", {}) {}

/** The address of the published notes. */
export const publishedNotesUrl = macFileUrlOf(macReleaseNotesFile);

/**
 * Reads `body` whole as text, failing as soon as it has brought more than
 * `maxBytes`: a declared length is not trusted to bound it.
 */
const readCapped = async (body: ReadableStream<Uint8Array>, maxBytes: number) => {
  const reader = body.getReader();
  const parts: Array<Uint8Array> = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    received += value.byteLength;
    if (received > maxBytes) {
      await reader.cancel();
      throw new Error("The release notes are larger than allowed.");
    }
    parts.push(value);
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts));
};

/**
 * The published notes' text, fetched with `fetch` (the global one in the
 * app; tests pass their own). It fails on anything but a 200 within the
 * size limit. Interrupting it aborts the request.
 */
export const fetchPublishedNotes = (fetch: typeof globalThis.fetch) =>
  Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch(publishedNotesUrl, {
        method: "GET",
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
        headers: { accept: "application/json" },
        signal,
      });
      const declared = Number(response.headers.get("content-length") ?? "0");
      if (response.status !== 200 || response.body === null || declared > macReleaseNotesMaxBytes) {
        await response.body?.cancel();
        throw new Error("The release notes were not served.");
      }
      return await readCapped(response.body, macReleaseNotesMaxBytes);
    },
    catch: () => new PublishedNotesFailed(),
  });
