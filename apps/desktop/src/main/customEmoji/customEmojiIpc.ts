import { AccountId, CustomEmojiView, type CustomEmojiViewEncoded, WorkspaceId } from "@zeke/shared";
import { customEmojiNameMaxLength } from "@zeke/shared/customEmojiNames";
import { maxFileSize } from "@zeke/shared/messageFileRules";
import { Effect, Option, Schema } from "effect";
import { type CustomEmojiChannel, IpcChannel } from "../../ipc.ts";
import { CustomEmoji } from "./CustomEmoji.ts";

/**
 * The main process's answers to the window's custom emoji requests,
 * without Electron: `index.ts` registers each with `ipcMain.handle`, and
 * tests call them directly. The window is not trusted: every argument is
 * decoded before use, and a bad one changes nothing. Every answer is the
 * encoded `CustomEmojiView`.
 */

export const encodeCustomEmojiView = Schema.encodeSync(CustomEmojiView);

const onWorkspace = { accountId: AccountId, workspaceId: WorkspaceId };

/**
 * The image as the preload hands it (`handedFilesOf`, as an attachment's):
 * a path (checked as untrusted by `checkPath`), or a pasted image's name,
 * size and bytes, `null` past what the preload reads. Bytes past
 * `maxFileSize` are refused here; past `customEmojiMaxBytes`, the main
 * process says the image is too large.
 */
const HandedImage = Schema.Union([
  Schema.Struct({ path: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)) }),
  Schema.Struct({
    name: Schema.String.check(Schema.isMaxLength(1024)),
    size: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    bytes: Schema.NullOr(
      Schema.Uint8Array.check(
        Schema.makeFilter((bytes: Uint8Array) =>
          bytes.byteLength <= maxFileSize ? undefined : "Too many bytes.",
        ),
      ),
    ),
  }),
]);

const decodeWorkspace = Schema.decodeUnknownOption(Schema.Struct(onWorkspace));
const decodeShown = Schema.decodeUnknownOption(Schema.Struct({ shown: Schema.Boolean }));
const decodeAdd = Schema.decodeUnknownOption(
  Schema.Struct({
    ...onWorkspace,
    // Its rule is the main process's to say (`customEmojiNameProblem`), in words.
    name: Schema.String.check(Schema.isMaxLength(customEmojiNameMaxLength * 4)),
    image: HandedImage,
  }),
);
const decodeRemove = Schema.decodeUnknownOption(
  Schema.Struct({ ...onWorkspace, emojiId: Schema.String.check(Schema.isUUID()) }),
);
const decodeDismiss = Schema.decodeUnknownOption(
  Schema.Struct({ which: Schema.Literals(["add", "remove", "import"]) }),
);

const refused = (what: string) =>
  Effect.logWarning(`The window sent ${what} that is not valid; nothing was done.`);

export type CustomEmojiIpcHandlers = Record<
  CustomEmojiChannel,
  (input: unknown) => Effect.Effect<CustomEmojiViewEncoded>
>;

export const makeCustomEmojiIpcHandlers = Effect.gen(function* () {
  const customEmoji = yield* CustomEmoji;

  const answer = (action: Effect.Effect<void>) =>
    action.pipe(Effect.andThen(customEmoji.view), Effect.map(encodeCustomEmojiView));

  const withRequest =
    <A>(
      decode: (input: unknown) => Option.Option<A>,
      what: string,
      act: (request: A) => Effect.Effect<void>,
    ) =>
    (input: unknown) => {
      const request = decode(input);
      return answer(Option.isSome(request) ? act(request.value) : refused(what));
    };

  const handlers: CustomEmojiIpcHandlers = {
    [IpcChannel.getCustomEmoji]: () => answer(Effect.void),
    [IpcChannel.refreshCustomEmoji]: () => answer(customEmoji.refresh),
    [IpcChannel.showCustomEmojiSettings]: withRequest(decodeShown, "a page report", (request) =>
      customEmoji.showSettings(request.shown),
    ),
    [IpcChannel.addCustomEmoji]: withRequest(decodeAdd, "an emoji to add", (request) =>
      customEmoji.add(request.accountId, request.workspaceId, request.name, request.image),
    ),
    [IpcChannel.removeCustomEmoji]: withRequest(decodeRemove, "an emoji to remove", (request) =>
      customEmoji.remove(request.accountId, request.workspaceId, request.emojiId),
    ),
    [IpcChannel.importSlackEmoji]: withRequest(decodeWorkspace, "an import request", (request) =>
      customEmoji.startImport(request.accountId, request.workspaceId),
    ),
    [IpcChannel.dismissCustomEmojiFailure]: withRequest(decodeDismiss, "a dismissal", (request) =>
      customEmoji.dismissFailure(request.which),
    ),
  };
  return handlers;
});
