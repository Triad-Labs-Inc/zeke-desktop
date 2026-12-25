import type {
  StudioChat,
  StudioPermissionMode,
  StudioProjectCodebase,
  StudioScope,
} from "@zeke/shared";
import { Effect, Option, Schema } from "effect";
import type { StudioStoreError, StudioStoreService } from "./store/StudioStore.ts";
import type { WorktreeBase } from "./studioWorktreeBase.ts";

/**
 * What an agent's call fixed about the thread it started, kept as its brief's
 * payload. The thread may first run much later, after a restart or with its
 * parent gone, and must still start from the commit it was started for.
 */

const ThreadStart = Schema.Struct({
  workplace: Schema.Literals(["own_copy", "folder", "review", "no_repository"]),
  /** The parent's commit its own copy starts from. */
  base: Schema.NullOr(
    Schema.Struct({ codebaseId: Schema.String, commit: Schema.String, label: Schema.String }),
  ),
  /** What its parent was told besides, so a repeated call hears the same. */
  notes: Schema.Array(Schema.String),
  /**
   * An agent on another harness is above it, so below Full access it is run without what
   * the folder or the person set up for its own (`whyItMightNotAsk`).
   */
  withoutOwnSetup: Schema.optionalKey(Schema.Boolean),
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

/** Whether a run in this mode goes without its harness's own setup; yes when Zeke can't tell. */
export const runsWithoutOwnSetup = (
  store: Pick<StudioStoreService, "getThreadMessage" | "getChat">,
  scope: StudioScope,
  chatId: string,
  permissionMode: StudioPermissionMode,
): Effect.Effect<boolean> =>
  permissionMode === "full_access"
    ? Effect.succeed(false)
    : store.getChat(scope, chatId).pipe(
        Effect.flatMap((chat) =>
          chat?.createdBy === "agent"
            ? readThreadStart(store, scope, chatId).pipe(
                Effect.map((start) => start?.withoutOwnSetup === true),
              )
            : Effect.succeed(false),
        ),
        Effect.orElseSucceed(() => true),
      );

/** The commit a thread's new worktree in `codebase` was started for, if one was named. */
export const threadStartBase = (
  store: Pick<StudioStoreService, "getThreadMessage">,
  scope: StudioScope,
  chat: Pick<StudioChat, "chatId" | "createdBy">,
  codebase: Pick<StudioProjectCodebase, "codebaseId">,
): Effect.Effect<WorktreeBase | undefined, StudioStoreError> =>
  chat.createdBy !== "agent"
    ? Effect.undefined
    : readThreadStart(store, scope, chat.chatId).pipe(
        Effect.map((start) =>
          // The person may have pointed it at another repository before its first run.
          start?.base?.codebaseId === codebase.codebaseId
            ? { ref: start.base.commit, label: start.base.label }
            : undefined,
        ),
      );
