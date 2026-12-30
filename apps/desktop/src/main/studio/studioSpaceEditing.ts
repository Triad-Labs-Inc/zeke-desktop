import { applyStudioDocOps } from "@zeke/doc-format/studioDocAgents";
import {
  type DocAgentEditAnswer,
  type DocAgentOp,
  type DocDetails,
  type SpaceSummary,
  type StudioScope,
  type StudioThreadMessage,
  type zekeEditSpaceDocTool,
  zekeMaxSpaceEditsPerRun,
  type ZekeToolResponse,
  zekeToolTimeoutMillis,
} from "@zeke/shared";
import { docEditorNames } from "@zeke/shared/docAgentRunWords";
import {
  canCommentWithDocRole,
  canEditWithDocRole,
  newestDocFormatVersionOf,
} from "@zeke/shared/docRules";
import { type StudioSpaceEdit, studioSpaceEditPlace } from "@zeke/shared/studioSpaceEdits";
import { Effect, type Scope } from "effect";
import type { StudioAnswer, StudioAnswerSpaceEditRequest } from "../../studioIpc.ts";
import { studioQuestionLimits } from "./store/studioQuestionOps.ts";
import {
  StudioNotFoundError,
  type StudioStoreError,
  type StudioStoreService,
} from "./store/StudioStore.ts";
import type {
  SavedSpaceEdit,
  SpaceEditInput,
  SpaceEditNote,
  SpaceEditOutcome,
  SpaceEditWork,
} from "./store/studioSpaceEditOps.ts";
import { cleanAgentText } from "./studioAgentText.ts";
import { callKeyOf } from "./studioCallKey.ts";
import { studioAgentNames } from "./studioContextHandoff.ts";
import { makeStudioDeliveries } from "./studioDeliveries.ts";
import { type DmGrantLookup, isPersonsOwnTurn, spaceTagsFor } from "./studioDmGrants.ts";
import type { StudioMailboxService } from "./studioMailbox.ts";
import {
  fail,
  isOver,
  keyOf,
  makePersonsPress,
  type PersonsPressDeps,
} from "./studioPersonsPress.ts";
import type { StudioQuestionFeed } from "./studioQuestionFeed.ts";
import type { StudioNotices } from "./StudioSending.ts";
import type { SpaceDocView, SpaceDocViews } from "./studioSpaceDocViews.ts";
import { SpaceWriteFailed, type StudioSpaceWriting } from "./StudioSpaceWriting.ts";
import { cleanThreadLabel } from "./studioThreadReading.ts";
import type { StudioWorkspaceService, WorkspaceReadFailed } from "./StudioWorkspace.ts";
import {
  docLabel,
  type SpaceDoc,
  spaceDocIdOf,
  spaceDocsIn,
  spaceLabel,
} from "./studioWorkspaceReading.ts";
import type { ZekeToolCall } from "./studioZekeTools.ts";

/**
 * How an agent changes a doc in one of the person's Spaces.
 *
 * Studio lets the tool through in every permission mode, so all rules are here:
 *
 * - Only in a thread the person works in themselves, on their own word: never in a sub-thread,
 *   one that only reads, or a turn another thread started, whatever the mode.
 * - Only a prose doc in a Space the person is in, which they may edit, as the server says at that
 *   moment, both when it is asked for and when it is done. A doc they cannot open is as unknown
 *   as one that never was.
 * - Only on a server that records what agents change, so that everyone there can undo it.
 * - Only what is still as this chat read it. Whoever changed it first keeps their words.
 * - Without asking only in a Space the person tagged in this thread (`studioDmGrants.ts`), or an
 *   item of which they tagged while it was in there, and with Full access once they agreed that it
 *   edits their Spaces (`fullAccessMayEditSpaces`): a thread may have it from before it did.
 * - Only in the Space that was looked at for this: the server is told which, and refuses the
 *   change once the doc is in another.
 * - Else the person allows each change by itself. Allowing one opens nothing for the next.
 * - It is written down before it leaves, with the id the server knows it by, so a call or a press
 *   that is tried again never changes the doc twice.
 */

type EditArgs = typeof zekeEditSpaceDocTool.args.Type;
type Failure = Extract<ZekeToolResponse, { readonly ok: false }>;
type Edited = Extract<DocAgentEditAnswer, { readonly _tag: "DocAgentEdited" }>;
type Refused = Pick<
  Extract<DocAgentEditAnswer, { readonly _tag: "DocAgentEditRefused" }>,
  "problems" | "blocks" | "changedBy"
>;

const refuse = (error: Failure["error"], message: string): Failure => ({
  ok: false,
  error,
  message: `Nothing was changed. ${message}`,
});

const notTheirs = refuse(
  "not_allowed",
  "Only a thread the person works in themselves can edit their Spaces, in a turn they started: not one another agent started, one that only reads, or a turn another thread's message started. No permission mode changes this. Put the text in your answer instead.",
);
const serverTooOld = refuse(
  "not_allowed",
  "This workspace's server can't record what agents change in Spaces yet, so agents can't edit them. Tell the person, and give them the text instead.",
);
const docNotFound = refuse(
  "not_found",
  "There is no doc with that ID in the Spaces the person is in.",
);
const cannotRead = refuse(
  "not_allowed",
  "That doc holds something this version of Zeke can't read. Tell the person to update Zeke.",
);
const notReadYet = refuse(
  "invalid_payload",
  "You have not read this doc in this thread. Read it with zeke_read_space_doc first.",
);
const waitingNext =
  "Saved for the person's approval; the doc is as it was. End your turn now without asking again in your reply; once they allow or decline it, your next turn starts by itself.";
const tooLate = refuse("storage_error", "Zeke was too busy to do this in time.");
const unknownOutcome: Failure = {
  ok: false,
  error: "outcome_unknown",
  message:
    "Zeke got no answer from the workspace, so the change may have been made. Send the very same call again: it is never done twice.",
};
const nobodyCanSay: Failure = {
  ok: false,
  error: "outcome_unknown",
  message:
    "The change may have been made before, and Zeke can't look: the person can't edit that doc any more. Don't send it again. Tell the person to look there.",
};

const refusals = {
  run_ended: refuse("not_found", "This turn is over."),
  too_many_edits: refuse(
    "limit_exceeded",
    `This turn already made, or asked for, ${zekeMaxSpaceEditsPerRun} changes. End your turn.`,
  ),
  too_many_open: refuse(
    "limit_exceeded",
    `${studioQuestionLimits.open} questions of yours still wait for the person. End your turn.`,
  ),
  too_many_in_run: refuse(
    "limit_exceeded",
    "This turn already asked the person too much. End your turn.",
  ),
} as const;

const kindNames = { doc: "doc", whiteboard: "whiteboard", slides: "slides", sheets: "sheets" };

/** As much of what a chat saw as a request has room for beside the operations, in bytes. */
const maxSeenBytes = 480 * 1024;
const maxSeenBlocks = 20_000;
const maxStateVectorLength = 256 * 1024;
/** How many blocks an answer names. */
const maxNamedBlocks = 200;
const maxReadAgain = 20;
const maxProblems = 5;

/** Of the time an agent waits, what is left for handing it the answer. */
const answerMarginMillis = 1_000;

export interface StudioSpaceEditingDeps extends DmGrantLookup, Omit<PersonsPressDeps, "store"> {
  readonly store: StudioStoreService;
  readonly workspace: StudioWorkspaceService;
  readonly writing: StudioSpaceWriting["Service"];
  readonly views: SpaceDocViews;
  readonly notices: StudioNotices["Service"];
  readonly mailbox: Pick<StudioMailboxService, "saved">;
  readonly feed: Pick<StudioQuestionFeed, "changed">;
  /** Tells the window what became of one. */
  readonly changed: (scope: StudioScope, edit: StudioSpaceEdit) => Effect.Effect<void>;
  /** What leaves is written down there, also when its agent has stopped waiting. */
  readonly serviceScope: Scope.Scope;
}

type Delivery =
  | { readonly kind: "edited"; readonly answer: Edited }
  | { readonly kind: "refused"; readonly answer: Refused; readonly changedBy: Names | null }
  /** An earlier try did arrive, though this one was refused. */
  | { readonly kind: "arrived" }
  | {
      readonly kind: "failed";
      readonly reason: SpaceWriteFailed["reason"];
      /** An earlier try may have arrived, and the server can't say. */
      readonly isLost: boolean;
    };

/** Who changed something first, empty when nobody can say; `null` in its place when nobody did. */
type Names = ReadonlyArray<string>;

const failures: Readonly<
  Record<
    Exclude<SpaceWriteFailed["reason"], "unknown">,
    { readonly person: string; readonly agent: Failure }
  >
> = {
  not_found: { person: "It is not in your Spaces any more", agent: docNotFound },
  view_only: {
    person: "You can’t edit it any more",
    agent: refuse("not_allowed", "The person can't edit that doc any more. Tell them."),
  },
  place_changed: {
    person: "It is in another Space now",
    agent: refuse(
      "not_allowed",
      "The doc was moved to another Space, so nothing was changed. If your change still makes sense there, send the same call again: the person may be asked first.",
    ),
  },
  invalid: { person: "Zeke could not read this doc", agent: cannotRead },
  too_large: {
    person: "It has no room for this",
    agent: refuse("limit_exceeded", "The doc has no room for this."),
  },
  signed_out: {
    person: "Sign in to this account again",
    agent: refuse("storage_error", "The person has to sign in to this account again. Tell them."),
  },
};

const outcomeOfFailure = (reason: keyof typeof failures): SpaceEditOutcome => ({
  status: reason === "view_only" ? "view_only" : "failed",
  failure: failures[reason].person,
});

const viewOnly = (doc: SpaceDoc) =>
  canCommentWithDocRole(doc.role)
    ? {
        failure: "You can only comment in this Space",
        agent: "The person can only comment in that Space, not edit it.",
      }
    : {
        failure: "You can only view this Space",
        agent: "The person can only view that Space, not edit it.",
      };

const namedIn = (op: DocAgentOp): ReadonlyArray<string> =>
  "blocks" in op ? op.blocks : op.op === "insert_blocks" && op.after !== null ? [op.after] : [];

/** What the room compares: the blocks `ops` name first, then the latest read, while there is room. */
const seenFor = (view: SpaceDocView, ops: ReadonlyArray<DocAgentOp>): SpaceEditWork["seen"] => {
  const ids = new Set([...ops.flatMap(namedIn), ...[...view.blocks.keys()].toReversed()]);
  const blocks: Array<{ readonly id: string; readonly mark: string }> = [];
  let left = maxSeenBytes;
  for (const id of ids) {
    const mark = view.blocks.get(id);
    if (mark === undefined) continue;
    // Both are plain letters and digits; the rest is what JSON writes around them.
    left -= id.length + mark.length + 20;
    if (left < 0 || blocks.length >= maxSeenBlocks) break;
    blocks.push({ id, mark });
  }
  return {
    title: view.title,
    blocks,
    ...(view.stateVector.length > maxStateVectorLength ? {} : { stateVector: view.stateVector }),
  };
};

/**
 * Who changed what the agent had read, `null` when that is not why it was refused. The person is
 * named only when nobody else is, as `"you"`.
 */
const changedFirstBy = (
  { problems, blocks, changedBy }: Refused,
  { ops, seen }: SpaceEditWork,
  viewerId: string,
): Names | null => {
  const marks = new Map(seen.blocks.map(({ id, mark }) => [id, mark]));
  const isChanged = blocks.some(({ id, mark }) => {
    const before = marks.get(id);
    return before !== undefined && before !== mark;
  });
  const isFirst = problems.some(({ index, code }) => {
    const op = index === null ? undefined : ops[index];
    if (op === undefined) return false;
    if (code === "not_found") {
      const ids = namedIn(op);
      return ids.length > 0 && ids.every((id) => marks.has(id));
    }
    return code === "version_conflict" && (op.op === "set_title" || isChanged);
  });
  if (!isFirst) return null;
  const others = changedBy.filter(({ userId }) => userId !== viewerId);
  return others.length > 0
    ? others.map(({ name }) => cleanThreadLabel(name, "Someone"))
    : changedBy.length > 0
      ? ["you"]
      : [];
};

const whoFirst = (names: Names): string =>
  names[0] === "you"
    ? "The person changed it first."
    : `${names.length === 0 ? "Someone" : docEditorNames(names)} changed it first.`;

const whyRefused = ({ problems, blocks }: Refused, changedBy: Names | null): Failure => {
  const again = blocks.map(({ id }) => cleanAgentText(id));
  return refuse(
    problems[0]?.code === "version_conflict"
      ? "invalid_payload"
      : (problems[0]?.code ?? "invalid_payload"),
    [
      ...(changedBy === null ? [] : [whoFirst(changedBy)]),
      ...problems.slice(0, maxProblems).map(({ index, op, message }) => {
        const where = index === null ? "" : `ops[${index}]${op === null ? "" : ` (${op})`}: `;
        // What the server shows with it is left out here: reading it is what counts.
        return cleanAgentText(`${where}${message.replace(/ It is shown here.*$/su, "")}`);
      }),
      ...(problems.length > maxProblems ? [`${problems.length - maxProblems} more.`] : []),
      ...(changedBy === null && problems.every(({ code }) => code !== "version_conflict")
        ? []
        : [
            again.length === 0
              ? "Read the doc again with zeke_read_space_doc."
              : `Read again with zeke_read_space_doc and \`blocks\`: ${again.slice(0, maxReadAgain).join(", ")}${again.length > maxReadAgain ? ", and all pages of the doc" : ""}.`,
            "If your change still makes sense then, send it anew, and keep what others wrote.",
          ]),
    ].join(" "),
  );
};

const notesOf = ({ leftOut, lostComments, written, runId }: Edited): ReadonlyArray<string> => [
  ...(runId === null ? ["The doc read like this already, so nothing was changed."] : []),
  ...(leftOut.pictures > 0
    ? ["Pictures in the markdown were left out, but for their words: agents can't add pictures."]
    : []),
  ...(leftOut.links
    ? ["Links that are not to a web page or an email address were left out, but for their words."]
    : []),
  ...(leftOut.tables ? ["A table too large for a doc went in as plain text."] : []),
  ...(lostComments === 0 ? [] : [`${lostComments} comments went with the words they were on.`]),
  ...(written.length > maxNamedBlocks
    ? [`${written.length} blocks changed; these are the first ${maxNamedBlocks}.`]
    : []),
];

const docOf = ({ docId, title }: Pick<StudioSpaceEdit, "docId" | "title">) => ({
  doc: { id: docId, title },
});

const tellEdited = (edit: SavedSpaceEdit, answer: Edited): ZekeToolResponse => {
  const notes = notesOf(answer);
  return {
    ok: true,
    data: {
      state: "edited",
      ...docOf({ docId: edit.docId, title: docLabel(answer) }),
      changed: answer.written.slice(0, maxNamedBlocks).map(({ id, wasId, start }) => ({
        id: cleanAgentText(id),
        ...(wasId === undefined ? {} : { wasId: cleanAgentText(wasId) }),
        start: cleanAgentText(start),
      })),
      ...(notes.length === 0 ? {} : { notes }),
    },
  };
};

/** What a call that was settled, or asked, before is told. */
const answerOf = (edit: SavedSpaceEdit): ZekeToolResponse => {
  if (edit.status === "edited") {
    return {
      ok: true,
      data: {
        state: "edited",
        ...docOf(edit),
        notes: [
          "This same call was done before, so nothing was done again. Read the doc before you go on. To do it once more, change something in the call.",
        ],
      },
    };
  }
  if (edit.status === "waiting" && edit.isOpen) {
    return { ok: true, data: { state: "waiting", ...docOf(edit), next: waitingNext } };
  }
  if (edit.status === "changed_first") {
    return refuse("not_allowed", `${whoFirst(edit.changedBy)} Read the doc again.`);
  }
  return edit.status === "failed" || edit.status === "view_only"
    ? refuse("not_allowed", `${edit.failure ?? "The person can't edit that doc"}.`)
    : refuse("not_allowed", "The person did not allow this. Do not ask again.");
};

/** One the person allowed is a run of its own, so that they can tell, and undo, it by itself. */
const runKeyOf = ({ id, runId, isAsked }: SavedSpaceEdit) => (isAsked ? `${runId}:${id}` : runId);

const wasEdited = ({ title }: Pick<StudioSpaceEdit, "title">) =>
  `The person allowed your change to the doc “${title}”, and it is live. Read the doc again before you change more there.`;

/** A doc as it is now, with the Spaces the person is in; `doc` is `null` when it is in none of them. */
interface FoundDoc {
  readonly isSupported: boolean;
  readonly spaces: ReadonlyArray<SpaceSummary>;
  readonly doc: SpaceDoc | null;
  readonly spaceName: string;
}

export const makeStudioSpaceEditing = (deps: StudioSpaceEditingDeps) => {
  const { store, workspace, writing, views } = deps;
  const { whileOpen, findWaiting, press, gone, closed } = makePersonsPress(
    deps,
    store.getSpaceEdit,
    {
      gone: "This change is no longer in Studio.",
      closed: "This was closed before. Nothing was changed.",
      beingDone: "This is being changed already.",
    },
  );

  const findDoc = (
    scope: StudioScope,
    docId: string,
  ): Effect.Effect<FoundDoc, WorkspaceReadFailed> =>
    Effect.gen(function* () {
      const read: Effect.Effect<DocDetails | null, WorkspaceReadFailed> = workspace
        .doc(scope, docId)
        .pipe(
          Effect.catchTag("WorkspaceReadFailed", (error) =>
            error.reason === "not_found" ? Effect.succeed(null) : Effect.fail(error),
          ),
        );
      const [details, list] = yield* Effect.all([read, workspace.spaces(scope)], {
        concurrency: 2,
      });
      const { spaces } = list;
      const doc =
        details === null ? undefined : spaceDocsIn([{ ...details, _tag: "Doc" }], spaces)[0];
      return {
        isSupported: list.agentDocEditsSupported === true,
        spaces,
        doc: doc ?? null,
        spaceName: spaceLabel(spaces.find(({ id }) => id === doc?.spaceId) ?? { name: "" }),
      };
    });

  /** Whether the person opened the Space `doc` is in now; that they tagged the doc is not enough. */
  const isTagged = (call: ZekeToolCall, doc: SpaceDoc) =>
    spaceTagsFor(deps, call.scope, call).pipe(
      Effect.map(({ spaceIds }) => spaceIds.has(doc.spaceId)),
    );

  const agentNameOf = (scope: StudioScope, runId: string) =>
    store
      .getRun(scope, runId)
      .pipe(
        Effect.map((run) => (run === undefined ? "Agent" : studioAgentNames[run.target.provider])),
      );

  const note = (scope: StudioScope, input: SpaceEditInput, why: SpaceEditNote) =>
    store
      .noteSpaceEdit(scope, input, why)
      .pipe(Effect.flatMap((saved) => deps.changed(scope, saved)));

  /**
   * An agent came upon a Space the person can't open any more. They are told once a turn, if they
   * tagged it, or the doc it was about, themselves: what an agent names tells them nothing.
   */
  const spaceLost = (
    call: Pick<ZekeToolCall, "scope" | "chatId" | "runId">,
    { spaceId, docId = "" }: { readonly spaceId: string; readonly docId?: string },
  ): Effect.Effect<void, StudioStoreError> =>
    Effect.gen(function* () {
      const { scope, chatId, runId } = call;
      const { spaceIds, docIds } = yield* spaceTagsFor(deps, scope, call);
      if (!spaceIds.has(spaceId) && !docIds.has(docId)) return;
      const id = callKeyOf(runId, "space_lost", { spaceId });
      if (!deps.isScopeOpen(scope) || (yield* store.getSpaceEdit(scope, id)) !== undefined) return;
      const agent = yield* agentNameOf(scope, runId);
      yield* note(
        scope,
        { id, chatId, runId, agent, docId: null, title: "", spaceId, spaceName: "" },
        { status: "no_access" },
      ).pipe(Effect.uninterruptible);
    });

  const notify = (scope: StudioScope, edit: SavedSpaceEdit) =>
    deps.notices
      .show(scope, {
        id: `agent-edit:${edit.id}`,
        title: `${edit.agent} wants to edit a doc`,
        subtitle: edit.title,
        text: studioSpaceEditPlace(edit),
        target: { kind: "thread", chatId: edit.chatId },
      })
      .pipe(Effect.forkIn(deps.serviceScope), Effect.asVoid);

  /** Records what became of one, if its thread is still there to say it in. Holds the scope's lock. */
  const settle = (
    scope: StudioScope,
    id: string,
    outcome: SpaceEditOutcome,
    answer?: string,
  ): Effect.Effect<
    { readonly edit: SavedSpaceEdit; readonly answer: StudioThreadMessage | null } | undefined,
    StudioStoreError
  > =>
    whileOpen(
      scope,
      Effect.gen(function* () {
        const settled = yield* store.settleSpaceEdit(scope, {
          id,
          outcome,
          ...(answer === undefined ? {} : { answer }),
        });
        yield* deps.changed(scope, settled.edit);
        if (settled.answer !== null) yield* deps.mailbox.saved(scope, [settled.answer]);
        if (settled.edit.isAsked) yield* deps.feed.changed(scope);
        return settled;
      }),
    );

  /** Hands the change to the server; the same id each time, so it is never done twice. */
  const send = (
    scope: StudioScope,
    edit: SavedSpaceEdit,
    work: SpaceEditWork,
  ): Effect.Effect<Extract<Delivery, { kind: "edited" | "refused" }>, SpaceWriteFailed> =>
    writing
      .edit(scope, edit.docId ?? "", {
        callId: edit.callId,
        runKey: runKeyOf(edit),
        agent: edit.agent,
        spaceId: edit.spaceId,
        ...work,
      })
      .pipe(
        Effect.map((answer) =>
          "problems" in answer
            ? {
                kind: "refused",
                answer,
                changedBy: changedFirstBy(answer, work, scope.accountId),
              }
            : { kind: "edited", answer },
        ),
      );

  /** What became of an earlier try the server never answered. */
  const earlierTry = (scope: StudioScope, edit: SavedSpaceEdit) =>
    writing
      .callState(scope, edit.docId ?? "", edit.callId)
      .pipe(Effect.orElseSucceed(() => "unknown" as const));

  /** What the agent wrote itself, it has seen. */
  const rememberOwn = (
    scope: StudioScope,
    { chatId, docId }: SavedSpaceEdit,
    answer: Edited,
    ops: ReadonlyArray<DocAgentOp>,
  ) =>
    Effect.sync(() =>
      views.wrote({ scope, chatId }, docId ?? "", {
        title: ops.some(({ op }) => op === "set_title") ? answer.title : null,
        written: answer.written,
        goneIds: ops.flatMap((op) => ("blocks" in op ? op.blocks : [])),
      }),
    );

  const deliverOnce = makeStudioDeliveries<Delivery, StudioStoreError>(deps.serviceScope);

  /** Makes one that needs nobody's word, and goes on when its agent has stopped waiting. */
  const deliver = (
    scope: StudioScope,
    edit: SavedSpaceEdit,
    work: SpaceEditWork,
    /** Whether an earlier try may have arrived. */
    isAgain: boolean,
  ): Effect.Effect<Delivery, StudioStoreError> =>
    deliverOnce(
      keyOf(scope, edit.id),
      send(scope, edit, work).pipe(
        Effect.tap((told) =>
          told.kind === "edited" ? rememberOwn(scope, edit, told.answer, work.ops) : Effect.void,
        ),
        Effect.catchTag("SpaceWriteFailed", ({ reason }) =>
          // Refused now, which says nothing of the earlier try.
          (isAgain && reason !== "unknown"
            ? earlierTry(scope, edit)
            : Effect.succeed("never" as const)
          ).pipe(
            Effect.map((earlier): Delivery =>
              earlier === "applied"
                ? { kind: "arrived" }
                : { kind: "failed", reason, isLost: earlier === "unknown" },
            ),
          ),
        ),
        Effect.map(
          (told): { readonly told: Delivery; readonly outcome: SpaceEditOutcome | null } => {
            if (told.kind === "edited") {
              const { runId, title } = told.answer;
              return {
                told,
                // Of one that changed nothing the person has nothing to see.
                outcome:
                  runId === null
                    ? { status: "refused" }
                    : { status: "edited", title: docLabel({ title }) },
              };
            }
            if (told.kind === "refused") {
              const { changedBy } = told;
              return {
                told,
                outcome:
                  changedBy === null
                    ? { status: "refused" }
                    : { status: "changed_first", changedBy },
              };
            }
            if (told.kind === "arrived") {
              return { told, outcome: { status: "edited", title: edit.title } };
            }
            const { reason } = told;
            // The server may have it, so it stays on its way until the same call is made again.
            return {
              told,
              outcome: told.isLost || reason === "unknown" ? null : outcomeOfFailure(reason),
            };
          },
        ),
      ),
      ({ outcome }) =>
        outcome === null
          ? Effect.void
          : settle(scope, edit.id, outcome).pipe(
              Effect.asVoid,
              Effect.catchIf(isOver, () => Effect.void),
            ),
    );

  const deliverFor = (
    call: ZekeToolCall,
    edit: SavedSpaceEdit,
    work: SpaceEditWork,
    isAgain: boolean,
  ): Effect.Effect<ZekeToolResponse, StudioStoreError> =>
    deliver(call.scope, edit, work, isAgain).pipe(
      Effect.map((delivery): ZekeToolResponse => {
        if (delivery.kind === "edited") return tellEdited(edit, delivery.answer);
        if (delivery.kind === "refused") return whyRefused(delivery.answer, delivery.changedBy);
        if (delivery.kind === "arrived") return answerOf({ ...edit, status: "edited" });
        const { reason, isLost } = delivery;
        if (reason === "unknown") return unknownOutcome;
        if (!isLost) return failures[reason].agent;
        return reason === "not_found" || reason === "view_only" ? nobodyCanSay : unknownOutcome;
      }),
      Effect.timeoutOrElse({
        duration: Math.min(
          zekeToolTimeoutMillis,
          Math.max(0, call.deadlineAt - Date.now() - answerMarginMillis),
        ),
        orElse: () => Effect.succeed(unknownOutcome),
      }),
    );

  /** What the doc's room would say now, so that nobody is asked for a change that can't be made. */
  const tryHere = (
    scope: StudioScope,
    doc: SpaceDoc,
    { ops, seen }: SpaceEditWork,
  ): Effect.Effect<Failure | Refused | "same" | null, WorkspaceReadFailed> =>
    Effect.gen(function* () {
      if (doc.formatVersion > newestDocFormatVersionOf("doc")) return cannotRead;
      const update = yield* workspace.docState(scope, doc.id);
      return yield* Effect.try({
        try: () => {
          const answer = applyStudioDocOps({ title: doc.title, update }, ops, {
            title: seen.title,
            blocks: new Map(seen.blocks.map(({ id, mark }) => [id, mark])),
          });
          if (!answer.ok) {
            return { problems: answer.problems, blocks: answer.blocks, changedBy: [] };
          }
          const { blocks, title } = answer.changes;
          return blocks.length === 0 && title === null ? "same" : null;
        },
        catch: () => null,
      }).pipe(Effect.orElseSucceed(() => cannotRead));
    });

  const editSpaceDoc = (
    call: ZekeToolCall,
    { doc: reference, ops }: EditArgs,
  ): Effect.Effect<ZekeToolResponse, StudioStoreError> =>
    Effect.suspend(() => {
      // As the call arrived: an agent sends several at once, and what another reads meanwhile
      // did not go into this one.
      const seenThen = views.now();
      return Effect.gen(function* () {
        const { scope, chatId, runId, callKey } = call;
        const run = yield* store.getRun(scope, runId);
        if (run === undefined || !(yield* isPersonsOwnTurn(deps, scope, call))) return notTheirs;
        const before = yield* store.getSpaceEdit(scope, callKey);
        if (before !== undefined && before.status === "editing") {
          const work = yield* store.getSpaceEditWork(scope, callKey);
          if (work === null || !call.canStillAct()) return tooLate;
          return yield* deliverFor(call, before, work, true);
        }
        if (before !== undefined && (before.isAsked || before.status === "edited")) {
          return answerOf(before);
        }
        const docId = spaceDocIdOf(workspace.origin, scope, reference);
        if (docId === undefined) return docNotFound;
        const view = seenThen({ scope, chatId }, docId);
        const { isSupported, doc, spaces, spaceName } = yield* findDoc(scope, docId);
        if (!isSupported) return serverTooOld;
        if (doc === null) {
          if (view !== undefined && spaces.every(({ id }) => id !== view.spaceId)) {
            yield* spaceLost(call, { spaceId: view.spaceId, docId });
          }
          return docNotFound;
        }
        if (doc.kind !== "doc") {
          return refuse(
            "not_allowed",
            `That is of kind \`${kindNames[doc.kind]}\`, and agents can't change that kind in a Space: only docs of kind \`doc\`.`,
          );
        }
        const input: SpaceEditInput = {
          id: callKey,
          chatId,
          runId,
          agent: studioAgentNames[run.target.provider],
          docId,
          title: docLabel(doc),
          spaceId: doc.spaceId,
          spaceName,
        };
        const canStillSave = () => call.canStillAct() && deps.isScopeOpen(scope);
        const noteFor = (why: SpaceEditNote) =>
          Effect.suspend(() => (canStillSave() ? note(scope, input, why) : Effect.void)).pipe(
            Effect.uninterruptible,
          );
        if (!canEditWithDocRole(doc.role)) {
          const { failure, agent } = viewOnly(doc);
          yield* noteFor({ status: "view_only", failure });
          return refuse("not_allowed", agent);
        }
        if (view === undefined) return notReadYet;
        const work: SpaceEditWork = { ops, seen: seenFor(view, ops) };
        const isFull = run.target.options.permissionMode === "full_access";
        const isUnasked =
          (isFull && (yield* store.getSettings(scope)).fullAccessMayEditSpaces === true) ||
          (yield* isTagged(call, doc));
        if (!isUnasked) {
          const problem = yield* tryHere(scope, doc, work);
          if (problem === "same") {
            return {
              ok: true,
              data: {
                state: "edited",
                ...docOf(input),
                notes: ["The doc read like this already, so nothing was changed."],
              },
            } satisfies ZekeToolResponse;
          }
          if (problem !== null && "ok" in problem) return problem;
          if (problem !== null) {
            const changedBy = changedFirstBy(problem, work, scope.accountId);
            if (changedBy !== null) yield* noteFor({ status: "changed_first", changedBy });
            return whyRefused(problem, changedBy);
          }
        }
        // Never under the scope's lock, which deleting or settling the thread holds until this
        // call is over. For the same reason nothing here outlives the thread or the scope.
        const saved = yield* Effect.uninterruptible(
          // Whole, or a call that ran out of time would leave a question no window heard about.
          Effect.gen(function* () {
            if (!canStillSave()) return tooLate;
            if (isUnasked) {
              const begun = yield* store.beginSpaceEdit(scope, input, work);
              if (begun.kind !== "begun" && begun.kind !== "before") return refusals[begun.kind];
              yield* deps.changed(scope, begun.edit);
              return { toDeliver: begun.edit, isAgain: begun.kind === "before" };
            }
            const asked = yield* store.askToEdit(scope, input, work);
            if (asked.kind !== "asked" && asked.kind !== "asked_before") {
              return refusals[asked.kind];
            }
            if (asked.question !== null) {
              // First, so that the question is never on screen without what it is about.
              yield* deps.changed(scope, asked.edit);
              yield* deps.mailbox.saved(scope, [asked.question]);
              yield* deps.feed.changed(scope);
              yield* notify(scope, asked.edit);
            }
            return answerOf(asked.edit);
          }),
        );
        if (!("toDeliver" in saved)) return saved;
        const { toDeliver, isAgain } = saved;
        return isAgain && toDeliver.status !== "editing"
          ? answerOf(toDeliver)
          : yield* deliverFor(call, toDeliver, work, isAgain);
      }).pipe(
        // Only before anything is made: that has its own answer.
        Effect.catchTag("WorkspaceReadFailed", ({ reason }) =>
          Effect.succeed(
            reason === "not_found"
              ? docNotFound
              : reason === "signed_out"
                ? failures.signed_out.agent
                : reason === "invalid"
                  ? refuse("invalid_payload", "The workspace did not take this request.")
                  : refuse("storage_error", "Zeke could not reach the workspace. Try again."),
          ),
        ),
        Effect.timeoutOrElse({
          duration: Math.max(0, call.deadlineAt - Date.now()),
          orElse: () => Effect.succeed(unknownOutcome),
        }),
      );
    });

  type Answer = StudioAnswer<{ readonly edit: StudioSpaceEdit }>;

  /** Records the person's word on one, and wakes its thread with it. */
  const record = (
    scope: StudioScope,
    id: string,
    outcome: SpaceEditOutcome,
    answer: string,
  ): Effect.Effect<Answer, StudioStoreError> =>
    settle(scope, id, outcome, answer).pipe(
      Effect.map((settled): Answer =>
        settled === undefined ? gone : { ok: true, data: { edit: settled.edit } },
      ),
      Effect.catchIf(isOver, (error) =>
        Effect.succeed(
          outcome.status === "edited"
            ? fail("invalid_state", "It was changed, but its thread is no longer waiting for it.")
            : error instanceof StudioNotFoundError
              ? gone
              : closed,
        ),
      ),
    );

  const cannotTell = fail(
    "invalid_state",
    "Zeke can’t tell yet whether your earlier try changed the doc. Try again in a moment.",
  );
  const unreachable = fail("invalid_state", "Zeke could not reach the workspace. Try again.");
  const beingMoved = fail("invalid_state", "This doc is being moved. Try again in a moment.");
  const signedOut = fail("not_signed_in", "Sign in to this account again.");

  /** Records `outcome`, unless a press before this one, which got no answer, did arrive. */
  const recordUnlessArrived = (
    scope: StudioScope,
    edit: SavedSpaceEdit,
    outcome: SpaceEditOutcome,
    answer: string,
  ): Effect.Effect<Answer, StudioStoreError> =>
    Effect.gen(function* () {
      const earlier = edit.isUnsure ? yield* earlierTry(scope, edit) : "never";
      if (earlier === "unknown") return cannotTell;
      return earlier === "applied"
        ? yield* record(scope, edit.id, { status: "edited", title: edit.title }, wasEdited(edit))
        : yield* record(scope, edit.id, outcome, answer);
    });

  const decline = (scope: StudioScope, edit: SavedSpaceEdit) =>
    recordUnlessArrived(
      scope,
      edit,
      { status: "declined" },
      `The person declined your change to the doc “${edit.title}”. Do not ask for it again.`,
    );

  const allow = (
    scope: StudioScope,
    edit: SavedSpaceEdit,
    /** The server just said that the doc is in another Space. */
    wasMoved = false,
  ): Effect.Effect<Answer, StudioStoreError> =>
    Effect.gen(function* () {
      const cannot = (before: SavedSpaceEdit, failure: string, status: "view_only" | "failed") =>
        recordUnlessArrived(
          scope,
          before,
          { status, failure },
          `The person allowed your change to the doc “${edit.title}”, but nothing was changed: ${failure}.`,
        );
      const work = yield* store.getSpaceEditWork(scope, edit.id);
      if (work === null) return closed;
      // As of now: what was true when it was asked may not be any more.
      const { doc, spaceName, isSupported } = yield* findDoc(scope, edit.docId ?? "");
      if (doc === null || doc.kind !== "doc") {
        return yield* cannot(edit, failures.not_found.person, "failed");
      }
      if (!isSupported) return fail("invalid_state", "This workspace’s server can’t do this now.");
      if (!canEditWithDocRole(doc.role)) {
        return yield* cannot(edit, viewOnly(doc).failure, "view_only");
      }
      // What they were shown is who reads it: another Space is another question.
      const isMoved = doc.spaceId !== edit.spaceId;
      const updated = yield* whileOpen(
        scope,
        Effect.gen(function* () {
          // Stopped, gone on from, settled or deleted while the server was asked: it stays here.
          const waiting = yield* findWaiting(scope, edit.id);
          if (!waiting.ok) return waiting;
          const data = yield* store.updateSpaceEdit(scope, {
            id: edit.id,
            title: docLabel(doc),
            spaceId: doc.spaceId,
            spaceName,
            // Before it leaves, so that nobody can call it declined while it may have arrived.
            isUnsure: isMoved ? waiting.data.isUnsure : true,
          });
          if (isMoved) yield* deps.changed(scope, data);
          return { ok: true as const, data, before: waiting.data };
        }),
      );
      if (updated === undefined) return gone;
      if (!updated.ok) return updated;
      if (isMoved) {
        return fail(
          "invalid_state",
          `This doc is in ${spaceName} now. Look again, then press Allow.`,
        );
      }
      const { before, data: sent } = updated;
      const answer = yield* send(scope, sent, work).pipe(Effect.result);
      if (answer["_tag"] === "Success") {
        const { success: told } = answer;
        if (told.kind === "edited") {
          const title = docLabel(told.answer);
          return yield* record(scope, edit.id, { status: "edited", title }, wasEdited({ title }));
        }
        if (told.changedBy === null) {
          return yield* cannot(before, "The change does not fit the doc any more", "failed");
        }
        const { changedBy } = told;
        return yield* record(
          scope,
          edit.id,
          { status: "changed_first", changedBy },
          `The person allowed your change to the doc “${sent.title}”, but nothing was changed: ${whoFirst(changedBy)} Read the doc again. If your change still makes sense, send it anew, and keep what others wrote.`,
        );
      }
      const { reason } = answer.failure;
      if (reason !== "unknown" && reason !== "signed_out" && reason !== "place_changed") {
        return yield* cannot(
          before,
          failures[reason].person,
          reason === "view_only" ? "view_only" : "failed",
        );
      }
      yield* whileOpen(
        scope,
        store
          .updateSpaceEdit(scope, { ...sent, isUnsure: reason === "unknown" || before.isUnsure })
          .pipe(Effect.flatMap((kept) => deps.changed(scope, kept))),
      ).pipe(Effect.catchIf(isOver, () => Effect.void));
      if (reason === "place_changed") {
        // Moved since it was looked for above: looked for anew, it asks for the Space it is in.
        return wasMoved ? beingMoved : yield* allow(scope, edit, true);
      }
      return reason === "signed_out" ? signedOut : unreachable;
    }).pipe(
      Effect.catchTag("WorkspaceReadFailed", ({ reason }) =>
        Effect.succeed(reason === "signed_out" ? signedOut : unreachable),
      ),
    );

  /** What the person pressed. */
  const answerAsPerson = (
    scope: StudioScope,
    { editId, action }: Pick<StudioAnswerSpaceEditRequest, "editId" | "action">,
  ): Effect.Effect<Answer, StudioStoreError> =>
    press(scope, editId, (waiting) =>
      action === "decline" ? decline(scope, waiting) : allow(scope, waiting),
    );

  return { editSpaceDoc, answerAsPerson, spaceLost };
};

export type StudioSpaceEditingService = ReturnType<typeof makeStudioSpaceEditing>;
