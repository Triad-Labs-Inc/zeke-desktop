import {
  CustomEmojiAdded,
  CustomEmojiList,
  CustomEmojiRemoved,
  InvalidWorkspaceRequest,
  SlackEmojiImport,
} from "@zeke/shared/Server";
import {
  customEmojiMaxBytes,
  customEmojiNameProblem,
  maxCustomEmoji,
} from "@zeke/shared/customEmojiNames";
import { fileContentTypes } from "@zeke/shared/messageFileRules";
import { Effect, Option, Schema } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { CustomEmoji, imageRefusalOf } from "./CustomEmoji.ts";
import { declaredLength, requestBody, requireOctetStream } from "./fileRoutes.ts";
import { readAtMost } from "./files/fileBodies.ts";
import {
  answerFailures,
  decodeJsonBody,
  decodeSegment,
  privateResponse,
  requireJsonContentType,
} from "./jsonRoutes.ts";
import { signedInMember } from "./signedInRequests.ts";
import { Slack } from "./Slack.ts";
import { tellCustomEmojiChanged } from "./tellRooms.ts";

/**
 * The routes of a workspace's custom emoji, under
 * `/api/workspaces/<id>/emoji` (`workspaceRoutes.ts` hands them `emoji`);
 * `CustomEmoji.ts` in `@zeke/shared` says what each answers.
 *
 * - `GET emoji`: the list, to every member.
 * - `POST emoji?name=<name>`: the image's raw bytes, at most
 *   `customEmojiMaxBytes`, with `content-type: application/octet-stream`
 *   (a page on another site cannot send that type without a CORS
 *   preflight, which the server never grants: the CSRF rule of raw bytes,
 *   as a message file's piece).
 * - `DELETE emoji/<emojiId>`, no body, `content-type: application/json`.
 * - `GET emoji/<emojiId>/image`: the image, to every member.
 * - `GET emoji/import` and `POST emoji/import` (JSON): the import from
 *   Slack, through the Slack service.
 *
 * Every route checks sign-in, then membership (`Workspaces.memberOf`: a
 * non-member gets the one `WorkspaceNotFound`), then the content type and
 * the body, then the role, in `@zeke/db` under the member's lock. An add
 * and a removal tell the room `CustomEmojiChanged`, which notifies nobody.
 *
 * An image is served by the kind read from its bytes when it was added
 * (PNG, JPEG, GIF or WebP, never SVG), with `nosniff`, a sandboxing Content
 * Security Policy that allows nothing, `same-origin` for other sites'
 * pages, and `private, max-age=31536000, immutable`: an emoji's id names
 * one image for ever (a new image is a new emoji), so an app keeps it. A
 * person removed from the workspace may keep a copy they had already read;
 * an emoji is no secret of the kind a message file can be. A removed emoji
 * is the one 404 `CustomEmojiNotFound`.
 *
 * Nothing here logs a name, an id or a byte.
 */

const encodeList = HttpServerResponse.schemaJson(CustomEmojiList);
const encodeAdded = HttpServerResponse.schemaJson(CustomEmojiAdded);
const encodeRemoved = HttpServerResponse.schemaJson(CustomEmojiRemoved);
const encodeImport = HttpServerResponse.schemaJson(SlackEmojiImport);

const invalidName = new InvalidWorkspaceRequest({
  message:
    "Name the emoji in the query, ?name=<name>: 1 to 30 lowercase letters, digits, - and _, and not the name of a standard emoji.",
});

const bytesMissing = new InvalidWorkspaceRequest({
  message: "Send the emoji's image as the body, with content-type: application/octet-stream.",
});

const emptyBody = new InvalidWorkspaceRequest({
  message: "Send an empty JSON body, {}, with content-type: application/json.",
});

/** The body of `POST …/emoji/import`: `{}`; any key is ignored. */
const EmptyBody = Schema.Struct({});

/** `GET …/emoji`. */
const listEmoji = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const listed = yield* (yield* CustomEmoji).list(member);
    return yield* encodeList(
      { _tag: "CustomEmojiList", limit: maxCustomEmoji, ...listed },
      privateResponse,
    );
  });

/** `POST …/emoji?name=`. */
const addEmoji = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    yield* requireOctetStream;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const name = new URL(request.originalUrl).searchParams.get("name") ?? "";
    if (customEmojiNameProblem(name) !== undefined) {
      return yield* invalidName;
    }
    const declared = yield* declaredLength;
    if (declared !== undefined && declared > customEmojiMaxBytes) {
      return yield* imageRefusalOf("too-large");
    }
    const body = yield* requestBody;
    if (Option.isNone(body)) {
      return yield* bytesMissing;
    }
    const bytes = yield* readAtMost(body.value, customEmojiMaxBytes);
    if (Option.isNone(bytes)) {
      return yield* imageRefusalOf("too-large");
    }
    const emoji = yield* (yield* CustomEmoji).add(member, name, bytes.value);
    yield* tellCustomEmojiChanged(member.workspaceId);
    return yield* encodeAdded({ _tag: "CustomEmojiAdded", emoji }, privateResponse);
  });

/** `DELETE …/emoji/<emojiId>`. */
const removeEmoji = (rawWorkspaceId: string, emojiId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    yield* requireJsonContentType;
    const removed = yield* (yield* CustomEmoji).remove(member, emojiId);
    yield* tellCustomEmojiChanged(member.workspaceId);
    return yield* encodeRemoved({ _tag: "CustomEmojiRemoved", emojiId: removed }, privateResponse);
  });

/** `GET …/emoji/<emojiId>/image`. */
const readImage = (rawWorkspaceId: string, emojiId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const image = yield* (yield* CustomEmoji).image(member, emojiId);
    return HttpServerResponse.raw(image.body, {
      status: 200,
      headers: {
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; sandbox; frame-ancestors 'none'",
        "cross-origin-resource-policy": "same-origin",
        "cache-control": "private, max-age=31536000, immutable, no-transform",
        "content-type": fileContentTypes[image.kind],
        "content-disposition": `inline; filename="emoji.${image.kind}"`,
        "content-length": String(image.size),
      },
    });
  });

/** `GET …/emoji/import`. */
const importStatus = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    const status = yield* (yield* Slack).emojiImport(member);
    return yield* encodeImport(status, privateResponse);
  });

/** `POST …/emoji/import`. */
const startImport = (rawWorkspaceId: string) =>
  Effect.gen(function* () {
    const member = yield* signedInMember(rawWorkspaceId);
    // An empty JSON object, read through the usual body cap: a larger body
    // is refused before it is parsed.
    yield* decodeJsonBody(EmptyBody, emptyBody);
    const status = yield* (yield* Slack).startEmojiImport(member);
    return yield* encodeImport(status, privateResponse);
  });

/**
 * The route for `method` on `…/emoji` and the paths under it (`itemPath`,
 * the segments after `emoji`, not yet decoded), with its failures
 * answered, or `undefined` when there is none.
 */
export const routeEmoji = (
  method: string,
  rawWorkspaceId: string,
  itemPath: ReadonlyArray<string>,
) => {
  const [item, part, ...rest] = itemPath;
  if (rest.length > 0) {
    return undefined;
  }
  if (item === undefined) {
    if (method === "GET") return answerFailures(listEmoji(rawWorkspaceId));
    if (method === "POST") return answerFailures(addEmoji(rawWorkspaceId));
    return undefined;
  }
  if (item === "import" && part === undefined) {
    if (method === "GET") return answerFailures(importStatus(rawWorkspaceId));
    if (method === "POST") return answerFailures(startImport(rawWorkspaceId));
    return undefined;
  }
  const emojiId = decodeSegment(item);
  if (part === undefined) {
    return method === "DELETE" ? answerFailures(removeEmoji(rawWorkspaceId, emojiId)) : undefined;
  }
  if (part === "image" && method === "GET") {
    return answerFailures(readImage(rawWorkspaceId, emojiId));
  }
  return undefined;
};
