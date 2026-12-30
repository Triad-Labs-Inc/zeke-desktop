import type { StudioScope } from "@zeke/shared";
import { studioMentionsIn } from "@zeke/shared/studioMentions";
import { Effect } from "effect";
import type { StudioStoreError, StudioStoreService } from "./store/StudioStore.ts";

/**
 * Which direct messages an agent may read: only those the person tagged with `@`,
 * themselves, in the very thread the agent works in.
 *
 * - Only what the person typed in that thread counts (`listTypedMessages`): no
 *   answer, tool result, report, title or another thread's message, whatever link
 *   it holds. Nor do lines the message box quotes for them (`> `), which are somebody
 *   else's words, such as a review comment's.
 * - Nor does a message still waiting for its turn, or one whose agent never got it: it opens
 *   nothing to the turn at work, which it was not written for, and can still be taken back.
 * - A thread another thread started, and one that only reads, get none. Neither has
 *   the person's own words in it when it starts, and what was opened to the thread
 *   above was opened to that thread alone.
 * - Nor does a run something else than the person started, such as another thread's report. Their
 *   answer to a question of the thread is them going on in it, when nothing else came along.
 * - Tagging a person names them, and opens nothing.
 *
 * It says what was opened, not that the person is still in the conversation:
 * whoever reads one checks that with the server first.
 */

export interface DmGrantLookup {
  readonly store: Pick<StudioStoreService, "getChat" | "getRun" | "listTypedMessages">;
  /** `StudioMailboxRunHooks`; without it, no run counts as woken so. */
  readonly isWokenByAnswerAlone?: ((runId: string) => boolean) | undefined;
}

const isQuoted = (line: string): boolean => /^\s*>/u.test(line);

/** The direct messages that `words`, the person's own, tag. */
export const dmsTaggedIn = (words: string): ReadonlySet<string> =>
  new Set(
    studioMentionsIn(
      words
        .split("\n")
        .filter((line) => !isQuoted(line))
        .join("\n"),
    ).flatMap(({ target, label }) =>
      // Only a tag starts with `@`: a link an agent wrote, pasted along, does not.
      target.kind === "dm" && label.startsWith("@") ? [target.id] : [],
    ),
  );

/** Whether a direct message can be opened to this run at all. */
export const canBeGivenDms = (
  { store, isWokenByAnswerAlone }: DmGrantLookup,
  scope: StudioScope,
  { chatId, runId }: { readonly chatId: string; readonly runId: string },
): Effect.Effect<boolean, StudioStoreError> =>
  Effect.gen(function* () {
    const chat = yield* store.getChat(scope, chatId);
    const run = yield* store.getRun(scope, runId);
    return (
      chat !== undefined &&
      run !== undefined &&
      run.chatId === chatId &&
      chat.parentChatId === null &&
      chat.access !== "read_only" &&
      (run.origin !== "delegation" || isWokenByAnswerAlone?.(runId) === true)
    );
  });

const none: ReadonlySet<string> = new Set();

/** The IDs of the direct messages opened to this run's thread. */
export const dmsOpenTo = (
  lookup: DmGrantLookup,
  scope: StudioScope,
  caller: { readonly chatId: string; readonly runId: string },
): Effect.Effect<ReadonlySet<string>, StudioStoreError> =>
  Effect.gen(function* () {
    if (!(yield* canBeGivenDms(lookup, scope, caller))) return none;
    const typed = yield* lookup.store.listTypedMessages(scope, caller.chatId);
    return new Set(
      typed
        // Its own words count before it begins: that is when it is told what they name.
        .filter(({ runs }) =>
          runs.some(({ runId, hasBegun }) => hasBegun || runId === caller.runId),
        )
        .flatMap(({ text }) => [...dmsTaggedIn(text)]),
    );
  });
