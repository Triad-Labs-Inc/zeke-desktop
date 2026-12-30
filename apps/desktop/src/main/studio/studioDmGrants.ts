import type { StudioScope } from "@zeke/shared";
import type { StudioLinkTarget } from "@zeke/shared/studioLinks";
import { studioMentionsIn } from "@zeke/shared/studioMentions";
import { Effect } from "effect";
import type { StudioStoreError, StudioStoreService } from "./store/StudioStore.ts";

/**
 * What the person's tags open to an agent: the direct messages it may read, which are only those
 * the person tagged with `@`, themselves, in the very thread the agent works in; and by the same
 * rules the Spaces whose docs it may change without asking them (`studioSpaceEditing.ts`).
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

/** What `words`, the person's own, tag. */
export const targetsTaggedIn = (words: string): ReadonlyArray<StudioLinkTarget> =>
  studioMentionsIn(
    words
      .split("\n")
      .filter((line) => !isQuoted(line))
      .join("\n"),
  ).flatMap(({ target, label }) =>
    // Only a tag starts with `@`: a link an agent wrote, pasted along, does not.
    label.startsWith("@") ? [target] : [],
  );

/**
 * Whether this run is a turn of the person's own, in a thread of their own that may do more than
 * read: only such a one can be given anything by what they tag, or act as them in the workspace.
 */
export const isPersonsOwnTurn = (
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

/** What the person tagged for this run's thread, by the rules above; nothing for a run that gets none. */
export const taggedFor = (
  lookup: DmGrantLookup,
  scope: StudioScope,
  caller: { readonly chatId: string; readonly runId: string },
): Effect.Effect<ReadonlyArray<StudioLinkTarget>, StudioStoreError> =>
  Effect.gen(function* () {
    if (!(yield* isPersonsOwnTurn(lookup, scope, caller))) return [];
    const typed = yield* lookup.store.listTypedMessages(scope, caller.chatId);
    return (
      typed
        // Its own words count before it begins: that is when it is told what they name.
        .filter(({ runs }) =>
          runs.some(({ runId, hasBegun }) => hasBegun || runId === caller.runId),
        )
        .flatMap(({ text }) => targetsTaggedIn(text))
    );
  });

const idsOf = (
  targets: ReadonlyArray<StudioLinkTarget>,
  kind: StudioLinkTarget["kind"],
): ReadonlySet<string> =>
  new Set(targets.filter((target) => target.kind === kind).map(({ id }) => id));

/** The IDs of the direct messages opened to this run's thread. */
export const dmsOpenTo = (...args: Parameters<typeof taggedFor>) =>
  taggedFor(...args).pipe(Effect.map((targets) => idsOf(targets, "dm")));

/** The Spaces, and the items of Spaces, the person tagged for this run's thread. */
export interface SpaceTags {
  readonly spaceIds: ReadonlySet<string>;
  readonly docIds: ReadonlySet<string>;
}
export const spaceTagsFor = (
  ...args: Parameters<typeof taggedFor>
): Effect.Effect<SpaceTags, StudioStoreError> =>
  taggedFor(...args).pipe(
    Effect.map((targets) => ({
      spaceIds: idsOf(targets, "space"),
      docIds: idsOf(targets, "doc"),
    })),
  );
