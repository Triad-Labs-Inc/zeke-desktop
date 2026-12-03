import {
  CustomEmojiImageRefused,
  CustomEmojiLimitReached,
  CustomEmojiNameTaken,
  CustomEmojiNotFound,
  type CustomEmojiList,
  type CustomEmojiPicturePlace,
  customEmojiSentences,
  type CustomEmojiView,
  InvalidWorkspaceRequest,
  NotSignedIn,
  type SlackEmojiImport,
  SlackEmojiScopeMissing,
  SlackEmojiTryLater,
  SlackNotConnected,
  SlackNotSetUp,
  WorkspaceActionNotAllowed,
} from "@zeke/shared";
import { customEmojiImageOf, type CustomEmojiImageProblem } from "@zeke/shared/customEmojiImages";
import {
  customEmojiMaxBytes,
  customEmojiMaxSide,
  customEmojiNameMaxLength,
  customEmojiNameProblem,
} from "@zeke/shared/customEmojiNames";
import { Context, Effect, Layer, Predicate, Ref, Result, Semaphore } from "effect";
import { Accounts } from "../accounts/Accounts.ts";
import { describeFailure, findSession, sessionNotices } from "../accounts/accountSessions.ts";
import {
  type FetchedPicture,
  makePictureMemory,
  type PictureAnswer,
  pictureOfBody,
} from "../pictureMemory/pictureMemory.ts";
import { type CustomEmojiCallFailure, ServerApi } from "../ServerApi.ts";
import { Workspaces } from "../workspaces/Workspaces.ts";
import {
  type CustomEmojiState,
  customEmojiForView,
  finishImportLoad,
  finishListLoad,
  followSelection,
  holdsEmoji,
  isImportRunning,
  isOnScreen,
  isTarget,
  noCustomEmoji,
  type StartedEmojiLoad,
  startLoad,
  withEmojiAdded,
  withEmojiRemoved,
} from "./customEmojiLists.ts";
import { checkPasted, checkPath, readWhole } from "../attachments/attachmentSources.ts";

/**
 * The selected workspace's custom emoji, as the window may know them: the
 * list (for Settings › Emoji, and for every `:name:` the window draws in
 * messages, reactions and the picker), adding and removing one, and the
 * one-time import of Slack's (`CustomEmoji.ts` in `@zeke/shared` says the
 * routes). It follows the selection (`Workspaces.follow`) with the rules
 * of `customEmojiLists.ts`.
 *
 * - Every action names the workspace on screen and needs the server, as an
 *   edit or a reaction does: nothing is queued, and a failure shows where
 *   it was taken (the dialog, the confirmation, the import's row).
 * - `Live` reloads the list on `CustomEmojiChanged` and after every live
 *   open and passed check (`refreshQuietly`). The import is read only
 *   while Settings › Emoji is shown (`showSettings`), and while one runs
 *   it is read again every {@link importPollMillis}: an import that only
 *   leaves emoji out tells the room nothing.
 * - An emoji's image reaches the window through the app's scheme
 *   (`customEmojiPictures.ts`, answered here by `serve`): only for an emoji
 *   of the workspace on screen, fetched with the account's `signed-in`
 *   token, at most `customEmojiMaxBytes` and `customEmojiMaxSide` a side by
 *   its own header, kept in a picture memory (`pictureMemory.ts`). An id
 *   names one image for ever, so the id is the memory's key.
 * - A `WorkspaceNotFound` only marks the list unreachable: `Members` and
 *   `Channels`, which load beside it, take the workspace out of the rail.
 *
 * Never log a name, an id or bytes: every log line is a fixed sentence.
 */

/**
 * The image to add as the preload hands it (`handedFilesOf`, the same as
 * an attachment's): the path of the `File` chosen or dropped, or a pasted
 * image's bytes (`null` past what the preload reads).
 */
export type HandedEmojiImage =
  | { readonly path: string }
  | { readonly name: string; readonly size: number; readonly bytes: Uint8Array | null };

/**
 * The image's bytes, or why there are none to send: read as an
 * attachment's file is (`checkPath`, `checkPasted`: an absolute path to a
 * regular file this user can read, links followed, never a folder), and
 * never past `customEmojiMaxBytes` (`readWhole`).
 */
const readHandedEmojiImage = (
  image: HandedEmojiImage,
): Effect.Effect<Uint8Array | "too-large" | "unreadable"> =>
  Effect.gen(function* () {
    if (!("path" in image) && image.size > customEmojiMaxBytes) {
      return "too-large";
    }
    const checked =
      "path" in image
        ? yield* checkPath(image.path)
        : checkPasted(image.name, image.size, image.bytes);
    if (checked.kind !== "file") {
      return "unreadable";
    }
    if (checked.size > customEmojiMaxBytes || checked.source === null) {
      return "too-large";
    }
    return (yield* readWhole(checked.source, customEmojiMaxBytes)) ?? "unreadable";
  });

/** Hears about every change, to pass it on to the window. */
export class CustomEmojiListener extends Context.Service<
  CustomEmojiListener,
  { changed(view: CustomEmojiView): Effect.Effect<void> }
>()("@zeke/desktop/CustomEmojiListener") {}

/** How often a running import is read again while Settings › Emoji is shown. */
export const importPollMillis = 4000;

/**
 * The most bytes of emoji images kept in memory: 32 MiB, the least
 * recently used out. Most emoji are a few KB, so a whole picker's worth
 * fits; a workspace of large GIFs reads some again.
 */
export const cacheMaxBytes = 32 * 1024 * 1024;

/** How long an image the server has not, or refused, is remembered as none. */
export const noneLifetimeMillis = 10 * 60 * 1000;

/** What people read when an emoji action goes wrong. */
export const customEmojiNotices = {
  ...sessionNotices,
  notAllowed: "Your role in this workspace does not allow that.",
  notDone: "Zeke could not do that. Try again.",
  nameShape: `Use 1 to ${customEmojiNameMaxLength} lowercase letters, numbers, - and _.`,
  nameStandard: "That is the name of a standard emoji. Pick another name.",
  unreadable: "Zeke could not read that file. Choose it again.",
  slackNotSetUp: "Slack is not set up on this server.",
  slackNotConnected: "Connect this workspace to Slack first, in Settings › Slack.",
} as const;

/** The sentence for an image `customEmojiImageOf` refused, or the server did. */
export const imageProblemSentence = (problem: CustomEmojiImageProblem) =>
  problem === "too-large"
    ? customEmojiSentences.tooLarge
    : problem === "too-many-pixels"
      ? customEmojiSentences.tooManyPixels
      : customEmojiSentences.notAnImage;

/** The sentence for a refused action, apart from the import's own. */
const sentenceFor = (failure: CustomEmojiCallFailure) => {
  if (failure instanceof NotSignedIn) return customEmojiNotices.signInAgain;
  if (failure instanceof CustomEmojiNameTaken) return customEmojiSentences.nameTaken;
  if (failure instanceof CustomEmojiLimitReached) return customEmojiSentences.limitReached;
  if (failure instanceof CustomEmojiImageRefused) return imageProblemSentence(failure.reason);
  if (failure instanceof CustomEmojiNotFound) return customEmojiSentences.notFound;
  if (failure instanceof WorkspaceActionNotAllowed) return customEmojiNotices.notAllowed;
  if (failure instanceof InvalidWorkspaceRequest) return customEmojiNotices.notDone;
  if (failure instanceof SlackNotSetUp) return customEmojiNotices.slackNotSetUp;
  if (failure instanceof SlackNotConnected) return customEmojiNotices.slackNotConnected;
  if (failure instanceof SlackEmojiTryLater) return customEmojiSentences.tryLater;
  return customEmojiNotices.unreachable;
};

const isShownSize = (width: number, height: number) =>
  width <= customEmojiMaxSide && height <= customEmojiMaxSide;

const makeCustomEmoji = Effect.gen(function* () {
  const accounts = yield* Accounts;
  const workspaces = yield* Workspaces;
  const server = yield* ServerApi;
  const listener = yield* CustomEmojiListener;
  const scope = yield* Effect.scope;

  const state = yield* Ref.make<CustomEmojiState>(noCustomEmoji);
  const followLock = yield* Semaphore.make(1);
  /** Whether a read of a running import waits for its turn already. */
  const polling = yield* Ref.make(false);
  const memory = yield* makePictureMemory({
    maxBytes: cacheMaxBytes,
    maxEntries: 4_000,
    noneLifetimeMillis,
  });

  const view: Effect.Effect<CustomEmojiView> = Effect.gen(function* () {
    const current = yield* Ref.get(state);
    return {
      _tag: "CustomEmojiView",
      workspace: customEmojiForView(current),
      notice: current.notice,
    };
  });

  const publish = view.pipe(Effect.flatMap((current) => listener.changed(current)));

  const modifyState = <A>(modify: (current: CustomEmojiState) => readonly [A, CustomEmojiState]) =>
    Ref.modify(state, modify).pipe(Effect.tap(() => publish));
  const updateState = (update: (current: CustomEmojiState) => CustomEmojiState) =>
    modifyState((current) => [undefined, update(current)] as const);

  const checkAccountsLater = Effect.forkIn(accounts.checkAccounts, scope).pipe(Effect.asVoid);

  /** Reads a running import again in a while, once, while Settings › Emoji shows it. */
  const pollImportLater: Effect.Effect<void> = Effect.gen(function* () {
    if (yield* Ref.getAndSet(polling, true)) {
      return;
    }
    yield* Effect.forkIn(
      Effect.sleep(importPollMillis).pipe(
        Effect.andThen(Ref.set(polling, false)),
        Effect.andThen(
          Effect.gen(function* () {
            const current = yield* Ref.get(state);
            if (current.settingsShown && isImportRunning(current)) {
              yield* reload("import");
            }
          }),
        ),
      ),
      scope,
    );
  });

  const runLoad = (load: StartedEmojiLoad): Effect.Effect<void> =>
    Effect.gen(function* () {
      const call: Effect.Effect<CustomEmojiList | SlackEmojiImport, CustomEmojiCallFailure> =
        load.kind === "list"
          ? server.listCustomEmoji(load.token, load.workspaceId)
          : server.getSlackEmojiImport(load.token, load.workspaceId);
      const answer = yield* call.pipe(Effect.result);
      if (Result.isFailure(answer)) {
        yield* Effect.logWarning(`Loading custom emoji failed: ${describeFailure(answer.failure)}`);
        if (answer.failure instanceof NotSignedIn) {
          yield* checkAccountsLater;
        }
      }
      const success = Result.isSuccess(answer) ? answer.success : undefined;
      const next = yield* modifyState((current) => {
        const finished =
          load.kind === "list"
            ? finishListLoad(
                current,
                load.load,
                success !== undefined && Predicate.isTagged(success, "CustomEmojiList")
                  ? success
                  : undefined,
              )
            : finishImportLoad(
                current,
                load.load,
                success !== undefined && Predicate.isTagged(success, "SlackEmojiImport")
                  ? success
                  : undefined,
              );
        return [finished, finished] as const;
      });
      if (next.settingsShown && isImportRunning(next)) {
        yield* pollImportLater;
      }
    });

  /** Loads the target's list, or its import, again, and waits for the answer. */
  const reload = (kind: "list" | "import"): Effect.Effect<void> =>
    Effect.gen(function* () {
      const started = yield* modifyState((current) => startLoad(current, kind));
      if (started !== undefined) {
        yield* runLoad(started);
      }
    });

  const selectionChanged = Effect.gen(function* () {
    const workspacesView = yield* workspaces.view;
    const sessions = yield* accounts.signedInSessions;
    const selected = workspacesView.selected;
    const started = yield* modifyState((current) =>
      followSelection(
        current,
        selected === null
          ? null
          : {
              ...selected,
              token: sessions.find((session) => session.accountId === selected.accountId)?.token,
            },
      ),
    );
    if (started !== undefined) {
      yield* Effect.forkIn(
        Effect.all([runLoad(started), reload("import")], {
          concurrency: "unbounded",
          discard: true,
        }),
        scope,
      );
    }
  }).pipe(Semaphore.withPermit(followLock));

  /** The account's session for an action on the workspace on screen, or `undefined`. */
  const sessionFor = (accountId: string, workspaceId: string) =>
    Effect.gen(function* () {
      if (!isOnScreen(yield* Ref.get(state), accountId, workspaceId)) {
        yield* Effect.logWarning(
          "The window acted on a workspace that is not on screen; nothing was done.",
        );
        return undefined;
      }
      const lookup = yield* findSession(accounts, accountId);
      if (lookup.found) {
        return lookup.session;
      }
      return lookup.notice;
    });

  /** After a refusal: the token checked again, or the list read again when it was out of date. */
  const afterRefusal = (failure: CustomEmojiCallFailure) =>
    Effect.gen(function* () {
      if (failure instanceof NotSignedIn) {
        yield* checkAccountsLater;
      }
      if (
        failure instanceof CustomEmojiNotFound ||
        failure instanceof CustomEmojiNameTaken ||
        failure instanceof CustomEmojiLimitReached ||
        failure instanceof WorkspaceActionNotAllowed
      ) {
        yield* reload("list");
      }
    });

  const add = (accountId: string, workspaceId: string, name: string, image: HandedEmojiImage) =>
    Effect.gen(function* () {
      // Taken at once, before any read: a second press while this one reads
      // its file or waits for the server does nothing.
      const claimed = yield* modifyState((current) =>
        current.adding || !isOnScreen(current, accountId, workspaceId)
          ? ([false, current] as const)
          : ([true, { ...current, adding: true, addFailure: null }] as const),
      );
      if (!claimed) {
        return;
      }
      const fail = (sentence: string) =>
        updateState((latest) => ({
          ...latest,
          adding: false,
          addFailure: isOnScreen(latest, accountId, workspaceId) ? sentence : latest.addFailure,
        }));
      const session = yield* sessionFor(accountId, workspaceId);
      if (session === undefined || typeof session === "string") {
        yield* fail(session ?? customEmojiNotices.notDone);
        return;
      }
      const nameProblem = customEmojiNameProblem(name);
      if (nameProblem !== undefined) {
        yield* fail(
          nameProblem === "shape" ? customEmojiNotices.nameShape : customEmojiNotices.nameStandard,
        );
        return;
      }
      const read = yield* readHandedEmojiImage(image);
      if (read === "unreadable") {
        yield* fail(customEmojiNotices.unreadable);
        return;
      }
      if (read === "too-large") {
        yield* fail(imageProblemSentence("too-large"));
        return;
      }
      // Checked here too, so a file the server would refuse is never sent.
      const checked = customEmojiImageOf(read);
      if ("problem" in checked) {
        yield* fail(imageProblemSentence(checked.problem));
        return;
      }
      const answer = yield* server
        .addCustomEmoji(session.token, workspaceId, name, read)
        .pipe(Effect.result);
      yield* updateState((latest) => {
        if (!isTarget(latest, workspaceId, session.token)) {
          return { ...latest, adding: false };
        }
        return Result.isSuccess(answer)
          ? { ...withEmojiAdded(latest, answer.success.emoji), adding: false, addFailure: null }
          : { ...latest, adding: false, addFailure: sentenceFor(answer.failure) };
      });
      if (Result.isFailure(answer)) {
        yield* Effect.logWarning(
          `Adding a custom emoji failed: ${describeFailure(answer.failure)}`,
        );
        yield* afterRefusal(answer.failure);
      }
    });

  const remove = (accountId: string, workspaceId: string, emojiId: string) =>
    Effect.gen(function* () {
      const current = yield* Ref.get(state);
      if (current.removing.has(emojiId) || !holdsEmoji(current, accountId, workspaceId, emojiId)) {
        return;
      }
      const session = yield* sessionFor(accountId, workspaceId);
      if (session === undefined) {
        return;
      }
      if (typeof session === "string") {
        yield* updateState((latest) => ({
          ...latest,
          removeFailure: { emojiId, sentence: session },
        }));
        return;
      }
      yield* updateState((latest) => ({
        ...latest,
        removing: new Set(latest.removing).add(emojiId),
        removeFailure: latest.removeFailure?.emojiId === emojiId ? null : latest.removeFailure,
      }));
      const answer = yield* server
        .removeCustomEmoji(session.token, workspaceId, emojiId)
        .pipe(Effect.result);
      // One already gone is gone: what the person wanted.
      const gone =
        Result.isSuccess(answer) ||
        (Result.isFailure(answer) && answer.failure instanceof CustomEmojiNotFound);
      yield* updateState((latest) => {
        const removing = new Set(latest.removing);
        removing.delete(emojiId);
        if (!isTarget(latest, workspaceId, session.token)) {
          return { ...latest, removing };
        }
        if (gone) {
          return { ...withEmojiRemoved(latest, emojiId), removing };
        }
        return {
          ...latest,
          removing,
          removeFailure: Result.isFailure(answer)
            ? { emojiId, sentence: sentenceFor(answer.failure) }
            : null,
        };
      });
      if (Result.isFailure(answer)) {
        yield* Effect.logWarning(
          `Removing a custom emoji failed: ${describeFailure(answer.failure)}`,
        );
        yield* afterRefusal(answer.failure);
      }
    });

  const startImport = (accountId: string, workspaceId: string) =>
    Effect.gen(function* () {
      const current = yield* Ref.get(state);
      if (current.startingImport) {
        return;
      }
      const session = yield* sessionFor(accountId, workspaceId);
      if (session === undefined) {
        return;
      }
      if (typeof session === "string") {
        yield* updateState((latest) => ({
          ...latest,
          importFailure: { sentence: session, kind: "other" },
        }));
        return;
      }
      yield* updateState((latest) => ({ ...latest, startingImport: true, importFailure: null }));
      const answer = yield* server
        .startSlackEmojiImport(session.token, workspaceId)
        .pipe(Effect.result);
      const next = yield* modifyState((latest) => {
        const ended = { ...latest, startingImport: false };
        if (!isTarget(latest, workspaceId, session.token)) {
          return [ended, ended] as const;
        }
        if (Result.isSuccess(answer)) {
          const done = { ...ended, slackImport: answer.success, importFailure: null };
          return [done, done] as const;
        }
        const failure = answer.failure;
        const failed: CustomEmojiState = {
          ...ended,
          importFailure:
            failure instanceof SlackEmojiScopeMissing
              ? failure.reason === "scope"
                ? { sentence: customEmojiSentences.scope, kind: "scope" }
                : { sentence: customEmojiSentences.noAccount, kind: "account" }
              : { sentence: sentenceFor(failure), kind: "other" },
        };
        return [failed, failed] as const;
      });
      if (Result.isFailure(answer)) {
        yield* Effect.logWarning(
          `Starting an import of Slack's emoji failed: ${describeFailure(answer.failure)}`,
        );
        yield* afterRefusal(answer.failure);
        return;
      }
      // What it added so far is in the list.
      yield* reload("list");
      if (next.settingsShown && isImportRunning(next)) {
        yield* pollImportLater;
      }
    });

  const dismissFailure = (which: "add" | "remove" | "import") =>
    updateState((current) =>
      which === "add"
        ? { ...current, addFailure: null }
        : which === "remove"
          ? { ...current, removeFailure: null }
          : { ...current, importFailure: null },
    );

  const showSettings = (shown: boolean) =>
    Effect.gen(function* () {
      const before = yield* Ref.get(state);
      yield* updateState((current) => ({ ...current, settingsShown: shown }));
      if (shown && !before.settingsShown) {
        yield* Effect.all([reload("list"), reload("import")], {
          concurrency: "unbounded",
          discard: true,
        });
      }
    });

  const refreshQuietly = Effect.gen(function* () {
    const current = yield* Ref.get(state);
    if (current.target?.token === undefined) {
      return;
    }
    yield* Effect.all([reload("list"), reload("import")], {
      concurrency: "unbounded",
      discard: true,
    });
  });

  // Only the import's state follows the person's Slack account, and only
  // while Settings › Emoji reads it (`startLoad` asks).
  const refreshImportQuietly = reload("import");

  const refresh = Effect.gen(function* () {
    yield* updateState((current) => ({ ...current, notice: null }));
    yield* refreshQuietly;
  });

  const fetchImage = (place: CustomEmojiPicturePlace, token: string) =>
    server.readCustomEmojiImage(token, place.workspaceId, place.emojiId).pipe(
      Effect.flatMap((body) => pictureOfBody(body, customEmojiMaxBytes, isShownSize)),
      Effect.catchTags({
        CustomEmojiNotFound: () => Effect.succeed<FetchedPicture>("none"),
        WorkspaceNotFound: () => Effect.succeed<FetchedPicture>("none"),
        WorkspaceActionNotAllowed: () => Effect.succeed<FetchedPicture>("none"),
        InvalidWorkspaceRequest: () => Effect.succeed<FetchedPicture>("none"),
        NotSignedIn: () => Effect.succeed<FetchedPicture>(undefined),
        ServerUnreachable: () => Effect.succeed<FetchedPicture>(undefined),
      }),
    );

  const serve = (place: CustomEmojiPicturePlace): Effect.Effect<PictureAnswer> =>
    Effect.gen(function* () {
      const held = holdsEmoji(
        yield* Ref.get(state),
        place.accountId,
        place.workspaceId,
        place.emojiId,
      );
      return yield* memory.serve(place, held ? place.emojiId : undefined, (token) =>
        fetchImage(place, token),
      );
    });

  yield* workspaces.follow(selectionChanged);
  yield* selectionChanged;

  return CustomEmoji.of({
    view,
    refresh,
    refreshQuietly,
    refreshImportQuietly,
    showSettings,
    add,
    remove,
    startImport,
    dismissFailure,
    serve,
  });
});

export class CustomEmoji extends Context.Service<
  CustomEmoji,
  {
    readonly view: Effect.Effect<CustomEmojiView>;
    /** Loads the selected workspace's emoji again, clearing the notice. */
    readonly refresh: Effect.Effect<void>;
    /** The same without touching the notice: for `Live`. */
    readonly refreshQuietly: Effect.Effect<void>;
    /**
     * Reads the import's state again, only while Settings › Emoji is
     * shown: for `Live` on `SlackChanged`, since whether Slack's emoji can
     * be imported follows the person's own Slack account.
     */
    readonly refreshImportQuietly: Effect.Effect<void>;
    /** Whether Settings › Emoji is on screen: the import is read only then. */
    showSettings(shown: boolean): Effect.Effect<void>;
    /** Adds an emoji named `name` with the image the window handed over. */
    add(
      accountId: string,
      workspaceId: string,
      name: string,
      image: HandedEmojiImage,
    ): Effect.Effect<void>;
    remove(accountId: string, workspaceId: string, emojiId: string): Effect.Effect<void>;
    /** Starts an import of Slack's emoji, or reads the one running. */
    startImport(accountId: string, workspaceId: string): Effect.Effect<void>;
    dismissFailure(which: "add" | "remove" | "import"): Effect.Effect<void>;
    /** The image at `place` for the window's `<img>` (see the top of this file). */
    serve(place: CustomEmojiPicturePlace): Effect.Effect<PictureAnswer>;
  }
>()("@zeke/desktop/CustomEmoji") {
  static readonly layer = Layer.effect(CustomEmoji, makeCustomEmoji);
}
