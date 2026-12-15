import { readMessageFileUrl, readMessageMediaUrl, readSlackPictureUrl } from "@zeke/shared";
import { readCustomEmojiPictureUrl } from "@zeke/shared/customEmojiPictures";
import { readDocImageUrl } from "@zeke/shared/docImageRules";
import { readDocLinkPreviewPictureUrl } from "@zeke/shared/docLinkPreviewRules";
import { readLinkPreviewPictureUrl } from "@zeke/shared/linkPreviewPictures";
import { readStudioFileUrl } from "@zeke/shared/studioFileUrls";
import { readWorkspaceIconPictureUrl } from "@zeke/shared/workspaceIcons";
import { fileContentTypes, type FileKind, mediaContentTypes } from "@zeke/shared/messageFileRules";
import { Effect, Option } from "effect";
import { CustomEmoji } from "../customEmoji/CustomEmoji.ts";
import { DocMediaPictures } from "../docMediaPictures/DocMediaPictures.ts";
import { LinkPreviewPictures } from "../linkPreviewPictures/LinkPreviewPictures.ts";
import { SlackPictures } from "../slackPictures/SlackPictures.ts";
import type { PictureAnswer } from "../pictureMemory/pictureMemory.ts";
import { Studio } from "../studio/Studio.ts";
import { WorkspaceIconPictures } from "../workspaceIcons/WorkspaceIconPictures.ts";
import { type FileAnswer, type MediaAnswer, MessageFiles } from "./MessageFiles.ts";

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
 *
 * A video or a sound (`zeke-file://media/…`) is answered the same way,
 * with its own type (one of `mediaContentTypes`, from the kind the
 * server detected), and the player's single `range` passed through to
 * the server: 206 with `content-range`, every answer `accept-ranges`. The
 * page's policy names the scheme in `media-src` for it, never elsewhere.
 */

/** The headers of every picture the scheme answers. */
export const pictureHeaders = (kind: FileKind, size: number) => ({
  "content-type": fileContentTypes[kind],
  "content-length": String(size),
  "x-content-type-options": "nosniff",
  "cache-control": "no-store",
  "content-security-policy": "default-src 'none'; sandbox",
});

const statusOf = (
  answer:
    | Exclude<FileAnswer, { readonly status: "ok" }>
    | { readonly status: "not-found" | "unavailable" },
) => (answer.status === "not-found" ? 404 : 503);

/** The response to a video or a sound (`MessageFiles.serveMedia`). */
const mediaResponse = (answer: MediaAnswer) => {
  if (answer.status === "unsatisfiable") {
    return new Response(null, {
      status: 416,
      headers: { "content-range": `bytes */${answer.total}`, "accept-ranges": "bytes" },
    });
  }
  if (answer.status !== "ok") {
    return new Response(null, { status: statusOf(answer) });
  }
  const span = answer.span;
  const length = span === undefined ? answer.total : span.end - span.start + 1;
  return new Response(answer.body as ConstructorParameters<typeof Response>[0], {
    status: span === undefined ? 200 : 206,
    headers: {
      "content-type": mediaContentTypes[answer.kind],
      "content-length": String(length),
      "accept-ranges": "bytes",
      ...(span === undefined
        ? {}
        : { "content-range": `bytes ${span.start}-${span.end}/${answer.total}` }),
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; sandbox",
    },
  });
};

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
 * `LinkPreviewPictures`, likewise), a custom emoji's (`custom-emoji`,
 * served by `CustomEmoji`, likewise), a workspace's (`workspace-icon`,
 * served by `WorkspaceIconPictures`, likewise), or a doc's image or link
 * preview picture (`doc-image`, `doc-link-preview`, served by
 * `DocMediaPictures`, likewise; only a `?attempt=<n>` may follow their
 * path).
 */
export const answerFileRequest = (request: {
  readonly method: string;
  readonly url: string;
  /** The request's `range` header, which only a video's or a sound's answer reads. */
  readonly range?: string | null;
}) =>
  Effect.gen(function* () {
    const studioFile = readStudioFileUrl(request.url);
    if (studioFile !== undefined) {
      if (request.method !== "GET") {
        return new Response(null, { status: 404 });
      }
      const studioOption = yield* Effect.serviceOption(Studio);
      if (Option.isNone(studioOption)) {
        return new Response(null, { status: 404 });
      }
      const served = yield* studioOption.value.serveArtifact(
        studioFile.artifactId,
        studioFile.versionNumber,
      );
      if (served.status !== "ok") {
        return new Response(null, { status: 404 });
      }
      return new Response(served.stream as ConstructorParameters<typeof Response>[0], {
        status: 200,
        headers: {
          "content-type": served.contentType,
          "content-length": String(served.sizeBytes),
          "x-content-type-options": "nosniff",
          "cache-control": "no-store",
          "content-security-policy": "default-src 'none'; sandbox",
        },
      });
    }
    const media = readMessageMediaUrl(request.url);
    if (media !== undefined) {
      return request.method === "GET"
        ? mediaResponse(yield* (yield* MessageFiles).serveMedia(media, request.range ?? null))
        : new Response(null, { status: 404 });
    }
    const slackPicture = readSlackPictureUrl(request.url);
    if (slackPicture !== undefined) {
      return request.method === "GET"
        ? pictureResponse(yield* (yield* SlackPictures).serve(slackPicture))
        : new Response(null, { status: 404 });
    }
    const emojiPicture = readCustomEmojiPictureUrl(request.url);
    if (emojiPicture !== undefined) {
      return request.method === "GET"
        ? pictureResponse(yield* (yield* CustomEmoji).serve(emojiPicture))
        : new Response(null, { status: 404 });
    }
    const previewPicture = readLinkPreviewPictureUrl(request.url);
    if (previewPicture !== undefined) {
      return request.method === "GET"
        ? pictureResponse(yield* (yield* LinkPreviewPictures).serve(previewPicture))
        : new Response(null, { status: 404 });
    }
    const workspaceIcon = readWorkspaceIconPictureUrl(request.url);
    if (workspaceIcon !== undefined) {
      return request.method === "GET"
        ? pictureResponse(yield* (yield* WorkspaceIconPictures).serve(workspaceIcon))
        : new Response(null, { status: 404 });
    }
    const docImage = readDocImageUrl(request.url);
    if (docImage !== undefined) {
      return request.method === "GET"
        ? pictureResponse(yield* (yield* DocMediaPictures).serveImage(docImage))
        : new Response(null, { status: 404 });
    }
    const docPreviewPicture = readDocLinkPreviewPictureUrl(request.url);
    if (docPreviewPicture !== undefined) {
      return request.method === "GET"
        ? pictureResponse(
            yield* (yield* DocMediaPictures).serveLinkPreviewPicture(docPreviewPicture),
          )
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
