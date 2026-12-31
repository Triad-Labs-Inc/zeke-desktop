import type { StudioScope } from "@zeke/shared";
import type { StudioLinkTarget } from "@zeke/shared/studioLinks";
import { studioMentionsIn } from "@zeke/shared/studioMentions";
import { Effect } from "effect";
import type { StudioStoreError, StudioStoreService } from "./store/StudioStore.ts";

/**
 * What the person's tags open to an agent: the direct messages it may read, which are only those
 * the person tagged with `@`, themselves, in the very thread the agent works in; and by the same
 * rules the Spaces, and the items in Personal, it may change without asking them
 * (`studioSpaceEditing.ts`).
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
 * A doc they tagged opens the Space it was in when their words began their turn
 * (`noteTaggedDoc`), and no other: whoever moves it later opens nothing to anyone. One that was
 * in Personal then opens itself alone, while it is there, and nothing else in Personal.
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

/** One message of the person's, with what it tags. */
interface TaggingMessage {
  /** The run it was typed for, before any Continue or Retry of it. */
  readonly runId: string | undefined;
  readonly targets: ReadonlyArray<StudioLinkTarget>;
}

/** The messages that open something to this run's thread, by the rules above; none for a run that gets none. */
const messagesFor = (
  lookup: DmGrantLookup,
  scope: StudioScope,
  caller: { readonly chatId: string; readonly runId: string },
): Effect.Effect<ReadonlyArray<TaggingMessage>, StudioStoreError> =>
  Effect.gen(function* () {
    if (!(yield* isPersonsOwnTurn(lookup, scope, caller))) return [];
    const typed = yield* lookup.store.listTypedMessages(scope, caller.chatId);
    return (
      typed
        // Its own words count before it begins: that is when it is told what they name.
        .filter(({ runs }) =>
          runs.some(({ runId, hasBegun }) => hasBegun || runId === caller.runId),
        )
        .map(({ text, runs }) => ({ runId: runs[0]?.runId, targets: targetsTaggedIn(text) }))
    );
  });

/** What the person tagged for this run's thread. */
const taggedFor = (...args: Parameters<typeof messagesFor>) =>
  messagesFor(...args).pipe(Effect.map((messages) => messages.flatMap(({ targets }) => targets)));

const idsOf = (
  targets: ReadonlyArray<StudioLinkTarget>,
  kind: StudioLinkTarget["kind"],
): ReadonlySet<string> =>
  new Set(targets.filter((target) => target.kind === kind).map(({ id }) => id));

/** The IDs of the direct messages opened to this run's thread. */
export const dmsOpenTo = (...args: Parameters<typeof taggedFor>) =>
  taggedFor(...args).pipe(Effect.map((targets) => idsOf(targets, "dm")));

interface SpaceGrantLookup extends DmGrantLookup {
  readonly store: DmGrantLookup["store"] & Pick<StudioStoreService, "listTaggedDocs">;
}

export interface SpaceTags {
  /** The Spaces opened to this run's thread. */
  readonly spaceIds: ReadonlySet<string>;
  /** The items opened to it that were in Personal when they were tagged, and only count there. */
  readonly personalDocIds: ReadonlySet<string>;
  /** All items the person tagged; this opens nothing by itself. */
  readonly docIds: ReadonlySet<string>;
}
export const spaceTagsFor = (
  lookup: SpaceGrantLookup,
  scope: StudioScope,
  caller: { readonly chatId: string; readonly runId: string },
): Effect.Effect<SpaceTags, StudioStoreError> =>
  Effect.gen(function* () {
    const messages = yield* messagesFor(lookup, scope, caller);
    const targets = messages.flatMap((message) => message.targets);
    const docIds = idsOf(targets, "doc");
    const openRunIds = new Set(messages.map(({ runId }) => runId));
    const taggedDocs =
      docIds.size === 0 ? [] : yield* lookup.store.listTaggedDocs(scope, caller.chatId);
    const opened = taggedDocs.filter(({ runId }) => openRunIds.has(runId));
    return {
      spaceIds: new Set([
        ...idsOf(targets, "space"),
        ...opened.flatMap(({ spaceId }) => (spaceId === null ? [] : [spaceId])),
      ]),
      personalDocIds: new Set(
        opened.flatMap(({ docId, spaceId }) => (spaceId === null ? [docId] : [])),
      ),
      docIds,
    };
  });

/**
 * Writes down which Space a doc is in, or that it is in Personal, that the words this run is about
 * to begin with tag. Words
 * that began a turn before keep what was written then: a Retry never opens where a doc went since.
 */
export const noteTaggedDoc = (
  { store }: { readonly store: Pick<StudioStoreService, "listTypedMessages" | "noteTaggedDoc"> },
  scope: StudioScope,
  { chatId, runId }: { readonly chatId: string; readonly runId: string },
  { docId, spaceId }: { readonly docId: string; readonly spaceId: string | null },
): Effect.Effect<void, StudioStoreError> =>
  Effect.gen(function* () {
    const typed = yield* store.listTypedMessages(scope, chatId);
    const message = typed.find(({ runs }) => runs.some((run) => run.runId === runId));
    const first = message?.runs[0];
    if (
      message === undefined ||
      first === undefined ||
      message.runs.some(({ hasBegun }) => hasBegun) ||
      !idsOf(targetsTaggedIn(message.text), "doc").has(docId)
    ) {
      return;
    }
    yield* store.noteTaggedDoc(scope, { runId: first.runId, docId, spaceId });
  });
