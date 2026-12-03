import { readMessageFileUrl, readSlackPictureUrl } from "@zeke/shared";
import { readCustomEmojiPictureUrl } from "@zeke/shared/customEmojiPictures";
import { readLinkPreviewPictureUrl } from "@zeke/shared/linkPreviewPictures";
import { fileContentTypes, type FileKind } from "@zeke/shared/messageFileRules";
import { Effect, Option } from "effect";
import { CustomEmoji } from "../customEmoji/CustomEmoji.ts";
import { LinkPreviewPictures } from "../linkPreviewPictures/LinkPreviewPictures.ts";
import { SlackPictures } from "../slackPictures/SlackPictures.ts";
import type { PictureAnswer } from "../pictureMemory/pictureMemory.ts";
import { type FileAnswer, MessageFiles } from "./MessageFiles.ts";

/**
 * The answers of the app's own scheme for message images
 * (`messageFileScheme`, the addresses in `@zeke/shared`'s
 * `messageFileUrls.ts`), without Electron: `electronServices.ts` hands
 * each request of the scheme here, and tests call it directly.
 *
 * The scheme is registered on the window's session only, which loads
 * nothing but the app's own page (no other page, no pop-up, no
 * navigation: see `index.ts`), so only that page can ask; anything but a
 * `GET` of an address read back strictly is refused. The answer carries
 * the picture's bytes and nothing else: never a token, a server address
 * or a name. Its `content-type` is only ever one of the four image types,
 * from the kind the server detected; `nosniff` keeps the page from
 * reading it as anything else, and nothing is cached by the browser.
 *
 * No referrer is checked. `protocol.handle` hands the referrer as
 * `Request.referrer`, not a `referer` header (Electron 45's
 * `electron.d.ts`), so a check of the header passed everything; and the
 * referrer is the requesting page's to set (its referrer policy), so a
 * check of it would hold nothing back that the rules above do not: the
 * only page in the session is ours, its Content Security Policy allows
 * the scheme only in `img-src` (never `fetch`: the scheme is not
 * `supportFetchAPI` nor `corsEnabled`), the ids in an address are
 * unguessable UUIDs, the server authorises every read with the account's
 * token, and only a file of a message on screen (`Messages.heldFile`) is
 * served. Electron's `initiatorOrigin`, which a page cannot set, could be
 * checked once a real window shows what it holds for a `file:` page.
 */

/** The headers of every picture the scheme answers. */
export const pictureHeaders = (kind: FileKind, size: number) => ({
  "content-type": fileContentTypes[kind],
  "content-length": String(size),
  "x-content-type-options": "nosniff",
  "cache-control": "no-store",
  "content-security-policy": "default-src 'none'; sandbox",
});

const statusOf = (answer: Exclude<FileAnswer, { readonly status: "ok" }>) =>
  answer.status === "not-found" ? 404 : 503;

/** The response to a picture a picture memory answered (`pictureMemory.ts`). */
const pictureResponse = (answer: PictureAnswer) =>
  answer.status === "ok"
    ? new Response(answer.bytes as ConstructorParameters<typeof Response>[0], {
        status: 200,
        headers: pictureHeaders(answer.kind, answer.bytes.length),
      })
    : new Response(null, { status: answer.status === "not-found" ? 404 : 503 });

/**
 * The response to one request of the scheme from the window: a message's
 * picture, a Slack author's (`slack-picture`, served by `SlackPictures`
 * under the same rules), or a link preview's (`link-preview`, served by
 * `LinkPreviewPictures`, likewise), or a custom emoji's (`custom-emoji`,
 * served by `CustomEmoji`, likewise).
 */
export const answerFileRequest = (request: { readonly method: string; readonly url: string }) =>
  Effect.gen(function* () {
    const slackPicture = readSlackPictureUrl(request.url);
    if (slackPicture !== undefined) {
      return request.method === "GET"
        ? pictureResponse(yield* (yield* SlackPictures).serve(slackPicture))
        : new Response(null, { status: 404 });
    }
    const emojiPicture = readCustomEmojiPictureUrl(request.url);
    if (emojiPicture !== undefined) {
      // Optional, so a scheme built without it (tests of message files) answers not found.
      const customEmoji = yield* Effect.serviceOption(CustomEmoji);
      return request.method === "GET" && Option.isSome(customEmoji)
        ? pictureResponse(yield* customEmoji.value.serve(emojiPicture))
        : new Response(null, { status: 404 });
    }
    const previewPicture = readLinkPreviewPictureUrl(request.url);
    if (previewPicture !== undefined) {
      return request.method === "GET"
        ? pictureResponse(yield* (yield* LinkPreviewPictures).serve(previewPicture))
        : new Response(null, { status: 404 });
    }
    const read = readMessageFileUrl(request.url);
    if (request.method !== "GET" || read === undefined) {
      return new Response(null, { status: 404 });
    }
    const answer = yield* (yield* MessageFiles).serve(read.rendition, read.place);
    if (answer.status !== "ok") {
      return new Response(null, { status: statusOf(answer) });
    }
    return new Response(answer.body as ConstructorParameters<typeof Response>[0], {
      status: 200,
      headers: pictureHeaders(answer.kind, answer.size),
    });
  }).pipe(
    // Nothing here may fail the request with an error page.
    Effect.catchCause(() => Effect.succeed(new Response(null, { status: 404 }))),
  );
