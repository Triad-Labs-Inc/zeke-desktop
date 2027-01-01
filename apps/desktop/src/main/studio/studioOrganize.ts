import type {
  StudioChat,
  StudioLibraryFile,
  StudioProject,
  StudioScope,
  StudioSettings,
} from "@zeke/shared";
import { studioThreadInsideStaysMessage } from "@zeke/shared/studioState";
import { Effect } from "effect";
import type {
  StudioAnswer,
  StudioCreateProjectRequest,
  StudioDeleteLibraryFileRequest,
  StudioLetFullAccessUseAppsRequest,
  StudioMoveChatToProjectRequest,
  StudioMoveFileToProjectRequest,
  StudioSettledChatsView,
  StudioPatch,
  StudioRenameChatRequest,
  StudioUpdateProjectRequest,
  StudioUpdateSettingsRequest,
} from "../../studioIpc.ts";
import type { StudioStoreError, StudioStoreService } from "./store/StudioStore.ts";
import type { StudioLibraryFileLock } from "./studioLibraryPromotion.ts";
import {
  buildPatchesInside,
  buildSingleChatSummary,
  type StudioProjection,
} from "./studioProjection.ts";

/**
 * Projects, chat renames, settling and reopening chats, moving chats and
 * files between projects, and this scope's Studio settings. Every change
 * emits the scope patches the window needs to stay current without a
 * snapshot reload.
 */

/** The Settled count after a chat was archived, as a scope patch (empty when it cannot be read). */
export const archivedCountPatches = (
  store: StudioStoreService,
  scope: StudioScope,
): Effect.Effect<ReadonlyArray<StudioPatch>> =>
  store.countArchivedChats(scope).pipe(
    Effect.map((archivedChatCount): ReadonlyArray<StudioPatch> => [
      { kind: "archived_count_changed", archivedChatCount },
    ]),
    Effect.orElseSucceed((): ReadonlyArray<StudioPatch> => []),
  );

const projectPatch = (project: StudioProject): Effect.Effect<ReadonlyArray<StudioPatch>> =>
  Effect.succeed([{ kind: "project_upserted", project }]);

export interface StudioOrganizeService {
  readonly createProject: (
    request: StudioCreateProjectRequest,
  ) => Effect.Effect<StudioAnswer<StudioProject>>;
  readonly updateProject: (
    request: StudioUpdateProjectRequest,
  ) => Effect.Effect<StudioAnswer<StudioProject>>;
  readonly archiveProject: (
    projectId: string,
    expectedScope?: StudioScope,
  ) => Effect.Effect<StudioAnswer<StudioProject>>;
  readonly findChat: (
    chatId: string,
    expectedScope?: StudioScope,
  ) => Effect.Effect<StudioAnswer<StudioChat | null>>;
  readonly renameChat: (
    request: StudioRenameChatRequest,
  ) => Effect.Effect<StudioAnswer<StudioChat>>;
  readonly reopenChat: (
    chatId: string,
    expectedScope?: StudioScope,
  ) => Effect.Effect<StudioAnswer<StudioChat>>;
  readonly listArchivedChats: (
    expectedScope?: StudioScope,
    view?: StudioSettledChatsView,
  ) => Effect.Effect<StudioAnswer<ReadonlyArray<StudioChat>>>;
  readonly countArchivedChats: (
    projectId: string,
    expectedScope?: StudioScope,
  ) => Effect.Effect<StudioAnswer<number>>;
  readonly moveChatToProject: (
    request: StudioMoveChatToProjectRequest,
  ) => Effect.Effect<StudioAnswer<StudioChat>>;
  readonly moveFileToProject: (
    request: StudioMoveFileToProjectRequest,
  ) => Effect.Effect<StudioAnswer<StudioLibraryFile>>;
  readonly deleteLibraryFile: (
    request: StudioDeleteLibraryFileRequest,
  ) => Effect.Effect<StudioAnswer<StudioLibraryFile>>;
  readonly getSettings: (
    expectedScope?: StudioScope,
  ) => Effect.Effect<StudioAnswer<StudioSettings>>;
  readonly updateSettings: (
    request: StudioUpdateSettingsRequest,
  ) => Effect.Effect<StudioAnswer<StudioSettings>>;
  /**
   * Apart from the other settings, so that no general save of them can carry the person's yes.
   * `onSaved` runs in the same step as the save. Answers with the scope it was saved for.
   */
  readonly saveFullAccessMayUseApps: (
    request: StudioLetFullAccessUseAppsRequest,
    onSaved: () => void,
  ) => Effect.Effect<
    StudioAnswer<{ readonly scope: StudioScope; readonly settings: StudioSettings }>
  >;
}

export const makeStudioOrganizeOps = (deps: {
  readonly store: StudioStoreService;
  readonly projection: StudioProjection;
  readonly withActiveScope: <A>(
    expectedScope: StudioScope | undefined,
    work: (scope: StudioScope) => Effect.Effect<StudioAnswer<A>>,
  ) => Effect.Effect<StudioAnswer<A>>;
  readonly readActiveScope: <A>(
    expectedScope: StudioScope | undefined,
    work: (scope: StudioScope) => Effect.Effect<StudioAnswer<A>>,
  ) => Effect.Effect<StudioAnswer<A>>;
  readonly runStoreAnswer: <A>(
    scope: StudioScope,
    effect: Effect.Effect<A, StudioStoreError>,
  ) => Effect.Effect<StudioAnswer<A>>;
  readonly fileLock?: StudioLibraryFileLock;
  readonly hasActiveRunForChat?: (scope: StudioScope, chatId: string) => boolean;
  /** A settled chat came back, so what waited for it may be delivered. */
  readonly onChatReopened?: (scope: StudioScope, chatId: string) => Effect.Effect<void>;
  /** Puts settings that were just saved to work, before the caller hears they were. */
  readonly onSettingsSaved?: (scope: StudioScope, settings: StudioSettings) => Effect.Effect<void>;
  /** The project is gone from where connected apps are used, too. */
  readonly onProjectArchived?: (scope: StudioScope, projectId: string) => Effect.Effect<void>;
  readonly validatePickedStorageFolder?: (
    scope: StudioScope,
    rawPath: string,
    currentCustomRootPath?: string | null,
  ) =>
    | { readonly ok: true; readonly rootPath: string }
    | { readonly ok: false; readonly message: string };
}): StudioOrganizeService => {
  const {
    store,
    projection,
    withActiveScope,
    readActiveScope,
    runStoreAnswer,
    fileLock,
    hasActiveRunForChat,
  } = deps;

  /** Runs a store change, then emits the scope patches its result calls for. */
  const changeAndEmit = <A>(
    expectedScope: StudioScope | undefined,
    change: (scope: StudioScope) => Effect.Effect<A, StudioStoreError>,
    patchesOf: (scope: StudioScope, result: A) => Effect.Effect<ReadonlyArray<StudioPatch>>,
  ): Effect.Effect<StudioAnswer<A>> =>
    withActiveScope(expectedScope, (scope) =>
      Effect.gen(function* () {
        const answer = yield* runStoreAnswer(scope, change(scope));
        if (answer.ok) {
          yield* projection.emitScopePatches(scope, yield* patchesOf(scope, answer.data));
        }
        return answer;
      }),
    );

  /** The chat's summary for the scope list, and its page if it is open. */
  const emitChatChanged = (
    scope: StudioScope,
    chat: StudioChat,
  ): Effect.Effect<StudioPatch | null> =>
    Effect.gen(function* () {
      const summary = yield* buildSingleChatSummary(store, scope, chat.chatId).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (summary === null) {
        return null;
      }
      const patch: StudioPatch = { kind: "chat_upserted", summary };
      yield* projection.emitChatPatchesOrInvalidate(scope, chat.chatId, [patch]);
      return patch;
    });

  return {
    createProject: (request) =>
      changeAndEmit(
        request.expectedScope,
        (scope) =>
          store.createProject(scope, {
            name: request.name,
            ...(request.tintIndex !== undefined ? { tintIndex: request.tintIndex } : {}),
            ...(request.instructions !== undefined ? { instructions: request.instructions } : {}),
          }),
        (_scope, project) => projectPatch(project),
      ),

    updateProject: (request) =>
      changeAndEmit(
        request.expectedScope,
        (scope) =>
          store.updateProject(scope, {
            projectId: request.projectId,
            ...(request.name !== undefined ? { name: request.name } : {}),
            ...(request.tintIndex !== undefined ? { tintIndex: request.tintIndex } : {}),
            ...(request.instructions !== undefined ? { instructions: request.instructions } : {}),
          }),
        (_scope, project) => projectPatch(project),
      ),

    archiveProject: (projectId, expectedScope) =>
      withActiveScope(expectedScope, (scope) =>
        Effect.gen(function* () {
          const chatsAnswer = yield* runStoreAnswer(scope, store.listChats(scope));
          if (!chatsAnswer.ok) {
            return chatsAnswer;
          }
          const boundChats = chatsAnswer.data.filter(
            (chat) =>
              chat.projectId === projectId &&
              (chat.codebaseId !== null || chat.executionMode !== "project_only"),
          );
          if (
            hasActiveRunForChat !== undefined &&
            boundChats.some((chat) => hasActiveRunForChat(scope, chat.chatId))
          ) {
            return {
              ok: false as const,
              error: "invalid_state" as const,
              message: "A thread in this project is still running in a folder. Stop it first.",
            };
          }
          const archived = yield* runStoreAnswer(scope, store.archiveProject(scope, projectId));
          if (!archived.ok) {
            return archived;
          }
          yield* deps.onProjectArchived?.(scope, projectId) ?? Effect.void;
          const chatPatches: Array<StudioPatch> = [];
          for (const chat of boundChats) {
            const patch = yield* emitChatChanged(scope, chat);
            if (patch !== null) {
              chatPatches.push(patch);
            }
          }
          yield* projection.emitScopePatches(scope, [
            { kind: "project_upserted", project: archived.data },
            ...chatPatches,
          ]);
          return archived;
        }),
      ),

    findChat: (chatId, expectedScope) =>
      readActiveScope(expectedScope, (scope) =>
        runStoreAnswer(
          scope,
          store
            .getChat(scope, chatId)
            .pipe(
              Effect.map((chat) => (chat === undefined || chat.deletedAt !== null ? null : chat)),
            ),
        ),
      ),

    renameChat: (request) =>
      changeAndEmit(
        request.expectedScope,
        (scope) => store.renameChat(scope, request.chatId, request.title),
        (scope, chat) =>
          emitChatChanged(scope, chat).pipe(Effect.map((patch) => (patch === null ? [] : [patch]))),
      ),

    reopenChat: (chatId, expectedScope) =>
      changeAndEmit(
        expectedScope,
        (scope) => store.reopenChat(scope, chatId),
        (scope, chat) =>
          Effect.gen(function* () {
            const patch = yield* emitChatChanged(scope, chat);
            const countPatches = yield* archivedCountPatches(store, scope);
            yield* deps.onChatReopened?.(scope, chatId) ?? Effect.void;
            const inside = yield* buildPatchesInside(store, scope, chatId);
            return [...(patch === null ? [] : [patch]), ...inside, ...countPatches];
          }),
      ),

    listArchivedChats: (expectedScope, view) =>
      readActiveScope(expectedScope, (scope) =>
        runStoreAnswer(scope, store.listArchivedChats(scope, view)),
      ),

    countArchivedChats: (projectId, expectedScope) =>
      readActiveScope(expectedScope, (scope) =>
        runStoreAnswer(scope, store.countArchivedChats(scope, projectId)),
      ),

    moveChatToProject: (request) =>
      withActiveScope(request.expectedScope, (scope) =>
        Effect.gen(function* () {
          if (hasActiveRunForChat?.(scope, request.chatId) === true) {
            return {
              ok: false as const,
              error: "invalid_state" as const,
              message: "Wait for this thread's task to finish, then move it.",
            };
          }
          const existing = yield* runStoreAnswer(scope, store.getChat(scope, request.chatId));
          if (existing.ok && (existing.data?.parentChatId ?? null) !== null) {
            return {
              ok: false as const,
              error: "invalid_state" as const,
              message: studioThreadInsideStaysMessage,
            };
          }
          const answer = yield* runStoreAnswer(
            scope,
            store.moveChatToProject(scope, request.chatId, request.projectId),
          );
          if (!answer.ok) {
            return answer;
          }
          const moved = answer.data;
          const filePatches: Array<StudioPatch> = moved.files.map((file) => ({
            kind: "library_file_upserted",
            file,
          }));
          if (filePatches.length > 0) {
            yield* projection.emitChatPatchesOrInvalidate(scope, moved.chat.chatId, filePatches);
          }
          const patch = yield* emitChatChanged(scope, moved.chat);
          const patches = patch === null ? filePatches : [patch, ...filePatches];
          if (patches.length > 0) {
            yield* projection.emitScopePatches(scope, patches);
          }
          return { ok: true as const, data: moved.chat };
        }),
      ),

    moveFileToProject: (request) =>
      changeAndEmit(
        request.expectedScope,
        (scope) => store.moveLibraryFileToProject(scope, request.fileId, request.projectId),
        (_scope, file) => Effect.succeed([{ kind: "library_file_upserted", file }]),
      ),

    // A soft delete: the row and its versions stay, so a chat that used the
    // file keeps its messages; the file leaves the library, search and pages.
    // Takes the shared per-file lock so an in-flight agent or editor save cannot
    // race and resurrect the deleted file after deletion commits.
    deleteLibraryFile: (request) =>
      changeAndEmit(
        request.expectedScope,
        (scope) => {
          const remove = store.deleteLibraryFile(scope, request.fileId);
          return fileLock !== undefined ? fileLock(scope, request.fileId, remove) : remove;
        },
        (scope, file) =>
          Effect.gen(function* () {
            const patches: ReadonlyArray<StudioPatch> = [{ kind: "library_file_upserted", file }];
            if (file.sourceChatId !== null) {
              yield* projection.emitChatPatchesOrInvalidate(scope, file.sourceChatId, patches);
            }
            return patches;
          }),
      ),

    getSettings: (expectedScope) =>
      readActiveScope(expectedScope, (scope) => runStoreAnswer(scope, store.getSettings(scope))),

    updateSettings: (request) =>
      withActiveScope(request.expectedScope, (scope) =>
        Effect.gen(function* () {
          let validatedStorage = request.codebaseStorage;
          if (validatedStorage !== undefined && validatedStorage.kind === "custom") {
            if (deps.validatePickedStorageFolder !== undefined) {
              const current = yield* store
                .getSettings(scope)
                .pipe(Effect.orElseSucceed(() => undefined));
              const currentCustom =
                current?.codebaseStorage?.kind === "custom"
                  ? current.codebaseStorage.rootPath
                  : null;
              const check = deps.validatePickedStorageFolder(
                scope,
                validatedStorage.rootPath,
                currentCustom,
              );
              if (!check.ok) {
                return {
                  ok: false as const,
                  error: "invalid_request" as const,
                  message: check.message,
                };
              }
              validatedStorage = { kind: "custom", rootPath: check.rootPath };
            }
          }
          const updated = yield* runStoreAnswer(
            scope,
            store.updateSettings(scope, {
              ...(request.titleModel !== undefined ? { titleModel: request.titleModel } : {}),
              ...(validatedStorage !== undefined ? { codebaseStorage: validatedStorage } : {}),
              ...(request.autoManageClonedRepos !== undefined
                ? { autoManageClonedRepos: request.autoManageClonedRepos }
                : {}),
              ...(request.autoManageCreatedProjects !== undefined
                ? { autoManageCreatedProjects: request.autoManageCreatedProjects }
                : {}),
              ...(request.copyPrivateFiles !== undefined
                ? { copyPrivateFiles: request.copyPrivateFiles }
                : {}),
              ...(request.maxRunningThreads !== undefined
                ? { maxRunningThreads: request.maxRunningThreads }
                : {}),
              ...(request.fullAccessMaySend !== undefined
                ? { fullAccessMaySend: request.fullAccessMaySend }
                : {}),
              ...(request.fullAccessMayEditSpaces !== undefined
                ? { fullAccessMayEditSpaces: request.fullAccessMayEditSpaces }
                : {}),
              ...(request.fullAccessMayEditPersonal !== undefined
                ? { fullAccessMayEditPersonal: request.fullAccessMayEditPersonal }
                : {}),
            }),
          );
          if (updated.ok) {
            // First: telling the window can wait, and meanwhile a run that ends lets others start.
            yield* deps.onSettingsSaved?.(scope, updated.data) ?? Effect.void;
            yield* projection.emitScopePatches(scope, [
              { kind: "settings_changed", settings: updated.data },
            ]);
          }
          return updated;
        }),
      ),

    saveFullAccessMayUseApps: ({ mayUseApps, expectedScope }, onSaved) =>
      withActiveScope(expectedScope, (scope) =>
        Effect.gen(function* () {
          const saved = yield* runStoreAnswer(
            scope,
            store.updateSettings(scope, { fullAccessMayUseApps: mayUseApps }, onSaved),
          );
          if (!saved.ok) return saved;
          const settings = saved.data;
          yield* projection.emitScopePatches(scope, [{ kind: "settings_changed", settings }]);
          return { ok: true as const, data: { scope, settings } };
        }),
      ),
  };
};
