import type { RunTarget, StudioChat, StudioProjectCodebase, StudioScope } from "@zeke/shared";
import { Effect, Option, Schema } from "effect";
import type { StudioStoreError, StudioStoreService } from "./store/StudioStore.ts";
import type { WorktreeBase } from "./studioWorktreeBase.ts";

/**
 * What an agent's call fixed about the thread it started, kept as its brief's
 * payload. The thread may first run much later, after a restart or with its
 * parent gone, and must still start from the commit it was started for.
 */

const ThreadStart = Schema.Struct({
  workplace: Schema.Literals([
    "own_copy",
    "other_copy",
    "folder",
    "other_folder",
    "review",
    "no_repository",
  ]),
  /** The parent's commit its own copy starts from; `null` in another repository, which it starts from the latest of. */
  base: Schema.NullOr(
    Schema.Struct({
      codebaseId: Schema.String,
      commit: Schema.String,
      label: Schema.String,
      /** It is the commit the parent's copy was made from, which was clean (`WorktreeBase`). */
      isClean: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  /** What its parent was told besides, so a repeated call hears the same. */
  notes: Schema.Array(Schema.String),
  /**
   * An agent on another harness, or in another repository, was above it, so below Full access
   * it is run without what the folder or the person set up for its own (`whyItMightNotAsk`).
   */
  withoutOwnSetup: Schema.optionalKey(Schema.Boolean),
  /** The run that started it had Full access, so it could run anything itself. */
  byFullAccess: Schema.optionalKey(Schema.Boolean),
});
export type ThreadStart = typeof ThreadStart.Type;

const decodePayload = Schema.decodeUnknownOption(Schema.Struct({ start: ThreadStart }));

export const threadBriefId = (chatId: string): string => `brief-${chatId}`;

/** `undefined` for a thread no agent started, or whose start says nothing Zeke can read. */
export const readThreadStart = (
  store: Pick<StudioStoreService, "getThreadMessage">,
  scope: StudioScope,
  chatId: string,
): Effect.Effect<ThreadStart | undefined, StudioStoreError> =>
  store.getThreadMessage(scope, threadBriefId(chatId)).pipe(
    Effect.map((brief) =>
      brief === undefined || brief.kind !== "brief" || brief.toChatId !== chatId
        ? undefined
        : Option.match(decodePayload(brief.payload), {
            onNone: () => undefined,
            onSome: ({ start }) => start,
          }),
    ),
  );

/**
 * Whether a run goes without its harness's own setup; yes when Zeke can't tell. Asked again for
 * each one: the person may have moved it, or have put it or a thread above on another provider or
 * in another repository since it started.
 */
export const runsWithoutOwnSetup = (
  store: Pick<
    StudioStoreService,
    "getThreadMessage" | "getChat" | "getRun" | "listProvidersAbove" | "listChatAncestors"
  >,
  scope: StudioScope,
  chatId: string,
  target: RunTarget,
): Effect.Effect<boolean> =>
  target.options.permissionMode === "full_access"
    ? Effect.succeed(false)
    : Effect.gen(function* () {
        const chat = yield* store.getChat(scope, chatId);
        if (chat?.createdBy !== "agent") return false;
        const threadsAbove = yield* store.listChatAncestors(scope, chatId);
        const starts = yield* Effect.forEach([chat, ...threadsAbove], (each) =>
          readThreadStart(store, scope, each.chatId),
        );
        if (starts.some((start) => start?.withoutOwnSetup === true)) return true;
        // Nothing is above the main thread, but an agent in another one may have given it its task.
        const { spawnedByRunId } = threadsAbove.at(-1) ?? chat;
        const startedBy =
          spawnedByRunId === null ? undefined : yield* store.getRun(scope, spawnedByRunId);
        const providers = [
          ...(yield* store.listProvidersAbove(scope, chatId)),
          ...(startedBy === undefined ? [] : [startedBy.target.provider]),
        ];
        if (providers.some((provider) => provider !== target.provider)) return true;
        // What another repository sets up is none that those above it work under.
        if (chat.codebaseId === null) return false;
        const starter =
          startedBy === undefined ? undefined : yield* store.getChat(scope, startedBy.chatId);
        return [...threadsAbove, ...(starter === undefined ? [] : [starter])].some(
          ({ codebaseId }) => codebaseId !== chat.codebaseId,
        );
      }).pipe(Effect.orElseSucceed(() => true));

/** What a thread's new worktree in `codebase` starts from, and whether Git's hooks may run for it. */
export const readWorktreeStart = (
  store: Pick<StudioStoreService, "getThreadMessage">,
  scope: StudioScope,
  chat: Pick<StudioChat, "chatId" | "createdBy">,
  codebase: Pick<StudioProjectCodebase, "codebaseId">,
): Effect.Effect<
  {
    /** The commit it was started for, if one was named. */
    readonly base: WorktreeBase | undefined;
    readonly withoutHooks: boolean;
  },
  StudioStoreError
> =>
  chat.createdBy !== "agent"
    ? Effect.succeed({ base: undefined, withoutHooks: false })
    : readThreadStart(store, scope, chat.chatId).pipe(
        Effect.map((start) => ({
          // The person may have pointed it at another repository before its first run.
          base:
            start?.base?.codebaseId === codebase.codebaseId
              ? {
                  ref: start.base.commit,
                  label: start.base.label,
                  isClean: start.base.isClean === true,
                }
              : undefined,
          withoutHooks: start?.byFullAccess !== true,
        })),
      );

/**
 * Whether an agent that must ask started a thread. The person approved the words of a codebase's
 * setup command, not the scripts it reads, and such an agent could commit its own and start a
 * thread to have them run. So there Zeke runs the command only in a copy it made just now from a
 * clean commit (`WorktreeBase`): one it finds may have been changed, by a setup that failed too.
 */
export const isFromAskingAgent = (
  store: Pick<StudioStoreService, "getThreadMessage">,
  scope: StudioScope,
  chat: Pick<StudioChat, "chatId" | "createdBy">,
): Effect.Effect<boolean> =>
  chat.createdBy !== "agent"
    ? Effect.succeed(false)
    : readThreadStart(store, scope, chat.chatId).pipe(
        Effect.map((start) => start?.byFullAccess !== true),
        Effect.orElseSucceed(() => true),
      );

/** Whether Zeke left a codebase's setup command to the thread's own agent; also when it can't tell. */
export const leftSetupToAgent = (
  store: Pick<StudioStoreService, "getThreadMessage" | "getCleanStart">,
  scope: StudioScope,
  chat: Pick<StudioChat, "chatId" | "createdBy">,
  codebase: Pick<StudioProjectCodebase, "codebaseId" | "setupCommand" | "setupApprovedAt">,
): Effect.Effect<boolean> =>
  codebase.setupCommand === null || codebase.setupApprovedAt === null
    ? Effect.succeed(false)
    : Effect.gen(function* () {
        if (!(yield* isFromAskingAgent(store, scope, chat))) return false;
        const { chatId } = chat;
        const { codebaseId } = codebase;
        return (yield* store.getCleanStart(scope, { chatId, codebaseId })) === undefined;
      }).pipe(Effect.orElseSucceed(() => true));

/** Tells that agent so. The command is the person's own words, given whole. */
export const setupLeftNote = (command: string): string =>
  [
    "<workspace_setup>",
    "Zeke did not run this repository's setup command in this folder, because the folder may start from an agent's work, which could have changed what the command runs. So installed packages and the like may be missing. If your task needs them, run it yourself in this folder. It is:",
    command,
    "</workspace_setup>",
  ].join("\n");
