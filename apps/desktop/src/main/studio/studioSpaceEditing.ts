import {
  type Doc,
  type DocDetails,
  type SpaceSummary,
  type StudioScope,
  type StudioThreadMessage,
  type zekeEditSpaceDocTool,
  type zekeEditSpaceSheetsTool,
  type zekeEditSpaceSlidesTool,
  type zekeEditSpaceWhiteboardTool,
  zekeMaxSpaceEditsPerRun,
  type ZekeToolResponse,
  zekeToolTimeoutMillis,
} from "@zeke/shared";
import { sameAsBefore } from "@zeke/shared/agentSpaceEditing";
import {
  docLabel,
  docsForAgents,
  personalPlace,
  spaceDocIdOf,
  spaceLabel,
  spaceNounOf,
} from "@zeke/shared/agentSpaceReading";
import { canCommentWithDocRole, canEditWithDocRole } from "@zeke/shared/docRules";
import {
  type StudioSpaceEdit,
  type StudioSpaceEditKind,
  studioSpaceEditPlace,
} from "@zeke/shared/studioSpaceEdits";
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
import type { SpaceDocView, SpaceDocViews, SpaceDocWritten } from "./studioSpaceDocViews.ts";
import {
  boardWorkOf,
  deckWorkOf,
  docWorkOf,
  isKnownFormat,
  readToolOf,
  refuse,
  sendWork,
  tryWork,
  whoFirst,
  workbookWorkOf,
  type WorkAnswer,
  type WorkRefused,
} from "./studioSpaceEditWork.ts";
import { SpaceWriteFailed, type StudioSpaceWriting } from "./StudioSpaceWriting.ts";
import type { StudioWorkspaceService, WorkspaceReadFailed } from "./StudioWorkspace.ts";
import type { ZekeToolCall } from "./studioZekeTools.ts";

/**
 * How an agent changes a doc of any kind in one of the person's Spaces or in their Personal.
 *
 * Studio lets the tools through in every permission mode, so all rules are here:
 *
 * - Only in a thread the person works in themselves, on their own word: never in a sub-thread,
 *   one that only reads, or a turn another thread started, whatever the mode.
 * - Only what is in their Personal, or in a Space they are in and may edit, as the server says at that
 *   moment, both when it is asked for and when it is done. One they cannot open is as unknown as
 *   one that never was.
 * - Only on a server that records what agents change there, so that it can be undone.
 * - Only what is still as this chat read it. Whoever changed it first keeps their words.
 * - Without asking only in a Space the person tagged in this thread (`studioDmGrants.ts`), or an
 *   item of which they tagged while it was in there, and with Full access once they agreed that it
 *   edits their Spaces (`fullAccessMayEditSpaces`): a thread may have it from before it did.
 * - Without asking in Personal only the very item they tagged while it was there, or with Full
 *   access once they agreed to that apart from Spaces (`fullAccessMayEditPersonal`).
 * - Only in the place that was looked at for this, a Space or Personal: the server is told which,
 *   and refuses the change once the doc is in another.
 * - Else the person allows each change by itself. Allowing one opens nothing for the next.
 * - It is written down before it leaves, with the id the server knows it by, so a call or a press
 *   that is tried again never changes the doc twice.
 */

type Failure = Extract<ZekeToolResponse, { readonly ok: false }>;

const notTheirs = refuse(
  "not_allowed",
  "Only a thread the person works in themselves can edit their Spaces and Personal, in a turn they started: not one another agent started, one that only reads, or a turn another thread's message started. No permission mode changes this. Put the text in your answer instead.",
);

/** What the person calls one: to them a workbook is a sheet, as everywhere in Zeke. */
const personsNounOf = { ...spaceNounOf, sheets: "sheet" } as const;

/** What an agent is told about one kind, in its own words for it. */
const wordsFor = (kind: StudioSpaceEditKind) => {
  const noun = spaceNounOf[kind];
  return {
    serverTooOld: refuse(
      "not_allowed",
      `This workspace's server can't record what agents change in Spaces' ${noun}s yet, so agents can't edit them. Tell the person, and put what you would change in your answer instead.`,
    ),
    serverTooOldForPersonal: refuse(
      "not_allowed",
      `This workspace's server can't record what agents change in Personal yet, so agents can't edit this ${noun}. Tell the person, and put what you would change in your answer instead.`,
    ),
    notFound: refuse(
      "not_found",
      `There is no ${noun} with that ID in the person's Personal or the Spaces they are in.`,
    ),
    cannotRead: refuse(
      "not_allowed",
      `That ${noun} holds something this version of Zeke can't read. Tell the person to update Zeke.`,
    ),
    notReadYet: refuse(
      "invalid_payload",
      `You have not read this ${noun} in this thread. Read it with ${readToolOf[kind]} first.`,
    ),
    viewOnly: refuse("not_allowed", `The person can't edit that ${noun} any more. Tell them.`),
    moved: refuse(
      "not_allowed",
      `The ${noun} was moved to another place, so nothing was changed. If your change still makes sense there, send the same call again: the person may be asked first.`,
    ),
    noRoom: refuse("limit_exceeded", `The ${noun} has no room for this.`),
    unreadableToPerson: `Zeke could not read this ${personsNounOf[kind]}`,
  } as const;
};
const words = {
  doc: wordsFor("doc"),
  slides: wordsFor("slides"),
  sheets: wordsFor("sheets"),
  whiteboard: wordsFor("whiteboard"),
} as const;

const nothingToDo = refuse("invalid_payload", "Give at least one operation, or a `title`.");

const waitingNext =
  "Saved for the person's approval; nothing is changed yet. End your turn now without asking again in your reply; once they allow or decline it, your next turn starts by itself.";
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
    "The change may have been made before, and Zeke can't look: the person can't edit it any more. Don't send it again. Tell the person to look there.",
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

const otherTools: Readonly<Record<DocDetails["kind"], string>> = {
  doc: "zeke_edit_space_doc changes a doc",
  whiteboard: "zeke_edit_space_whiteboard changes a whiteboard",
  slides: "zeke_edit_space_slides changes a deck",
  sheets: "zeke_edit_space_sheets changes a workbook",
};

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

type Edited = Extract<WorkAnswer, { readonly kind: "edited" }>;
type Delivery =
  | WorkAnswer
  /** An earlier try did arrive, though this one was refused. */
  | { readonly kind: "arrived" }
  | {
      readonly kind: "failed";
      readonly reason: SpaceWriteFailed["reason"];
      /** An earlier try may have arrived, and the server can't say. */
      readonly isLost: boolean;
    };

/** Why the server did not do it, for the person and for the agent. */
const failureOf = (
  kind: StudioSpaceEditKind,
  reason: Exclude<SpaceWriteFailed["reason"], "unknown">,
): { readonly person: string; readonly agent: Failure } => {
  const { notFound, viewOnly, moved, cannotRead, unreadableToPerson, noRoom } = words[kind];
  return {
    not_found: { person: "It is not in your Spaces or Personal any more", agent: notFound },
    view_only: { person: "You can’t edit it any more", agent: viewOnly },
    place_changed: { person: "It is in another place now", agent: moved },
    invalid: { person: unreadableToPerson, agent: cannotRead },
    too_large: { person: "It has no room for this", agent: noRoom },
    signed_out: { person: "Sign in to this account again", agent: signInAgain },
  }[reason];
};
const signInAgain = refuse(
  "storage_error",
  "The person has to sign in to this account again. Tell them.",
);

const outcomeOfFailure = (
  kind: StudioSpaceEditKind,
  reason: Exclude<SpaceWriteFailed["reason"], "unknown">,
): SpaceEditOutcome => ({
  status: reason === "view_only" ? "view_only" : "failed",
  failure: failureOf(kind, reason).person,
});

/** Only of one in a Space: what is in Personal is the person's own. */
const viewOnly = (doc: Doc) =>
  canCommentWithDocRole(doc.role)
    ? {
        failure: "You can only comment in this Space",
        agent: "The person can only comment in that Space, not edit it.",
      }
    : {
        failure: "You can only view this Space",
        agent: "The person can only view that Space, not edit it.",
      };

type Named = Pick<StudioSpaceEdit, "docId" | "docKind" | "title">;

const docOf = ({ docId, docKind, title }: Named) => ({
  [spaceNounOf[docKind]]: { id: docId, title },
});

const tellEdited = (edit: SavedSpaceEdit, { title, told }: Edited): ZekeToolResponse => ({
  ok: true,
  data: { state: "edited", ...docOf({ ...edit, title: docLabel({ title }) }), ...told },
});

/** What a call that was settled, or asked, before is told. */
const answerOf = (edit: SavedSpaceEdit): ZekeToolResponse => {
  if (edit.status === "edited") {
    return {
      ok: true,
      data: {
        state: "edited",
        ...docOf(edit),
        notes: [
          "This same call was done before, so nothing was done again. Read it before you go on. To do it once more, change something in the call.",
        ],
      },
    };
  }
  if (edit.status === "waiting" && edit.isOpen) {
    return { ok: true, data: { state: "waiting", ...docOf(edit), next: waitingNext } };
  }
  if (edit.status === "changed_first") {
    return refuse("not_allowed", `${whoFirst(edit.changedBy)} Read it again.`);
  }
  return edit.status === "failed" || edit.status === "view_only"
    ? refuse("not_allowed", `${edit.failure ?? "The person can't edit it"}.`)
    : refuse("not_allowed", "The person did not allow this. Do not ask again.");
};

/** One the person allowed is a run of its own, so that they can tell, and undo, it by itself. */
const runKeyOf = ({ id, runId, isAsked }: SavedSpaceEdit) => (isAsked ? `${runId}:${id}` : runId);

const wasEdited = ({ docKind, title }: Pick<StudioSpaceEdit, "docKind" | "title">) =>
  `The person allowed your change to the ${spaceNounOf[docKind]} “${title}”, and it is live. Read it again before you change more there.`;

/**
 * One as it is now, with the Spaces the person is in; `doc` is `null` when it is in none of them,
 * nor in Personal.
 */
interface FoundDoc {
  /** Whether the server records what agents change in each kind, so that it can be undone. */
  readonly isSupported: Readonly<Record<StudioSpaceEditKind, boolean>>;
  /** Whether it does so in Personal too. */
  readonly isPersonalSupported: boolean;
  readonly spaces: ReadonlyArray<SpaceSummary>;
  readonly doc: Doc | null;
  /** `null` in Personal. */
  readonly spaceName: string | null;
}

const isTooOldFor = (doc: Doc, { isPersonalSupported }: FoundDoc) =>
  doc.spaceId === null && !isPersonalSupported;

const beingMoved = ({ docKind }: SavedSpaceEdit) =>
  fail("invalid_state", `This ${personsNounOf[docKind]} is being moved. Try again in a moment.`);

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
        details === null ? undefined : docsForAgents([{ ...details, _tag: "Doc" }], spaces)[0];
      return {
        isSupported: {
          doc: list.agentDocEditsSupported === true,
          slides: list.agentSlidesEditsSupported === true,
          sheets: list.agentSheetsEditsSupported === true,
          whiteboard: list.agentBoardEditsSupported === true,
        },
        isPersonalSupported: list.agentPersonalEditsSupported === true,
        spaces,
        doc: doc ?? null,
        spaceName:
          doc?.spaceId === null
            ? null
            : spaceLabel(spaces.find(({ id }) => id === doc?.spaceId) ?? { name: "" }),
      };
    });

  /**
   * Whether the person opened the Space `doc` is in now, or the doc itself in Personal. That they
   * tagged the doc is not enough: it may have been in another place then.
   */
  const isTagged = (call: ZekeToolCall, { id, spaceId }: Doc) =>
    spaceTagsFor(deps, call.scope, call).pipe(
      Effect.map(({ spaceIds, personalDocIds }) =>
        spaceId === null ? personalDocIds.has(id) : spaceIds.has(spaceId),
      ),
    );

  /** Whether the person agreed that Full access changes what is where `doc` is now. */
  const isAgreedTo = (scope: StudioScope, { spaceId }: Doc) =>
    store
      .getSettings(scope)
      .pipe(
        Effect.map(
          ({ fullAccessMayEditPersonal, fullAccessMayEditSpaces }) =>
            (spaceId === null ? fullAccessMayEditPersonal : fullAccessMayEditSpaces) === true,
        ),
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
        {
          id,
          chatId,
          runId,
          agent,
          docId: null,
          docKind: "doc",
          title: "",
          spaceId,
          spaceName: "",
        },
        { status: "no_access" },
      ).pipe(Effect.uninterruptible);
    });

  const notify = (scope: StudioScope, edit: SavedSpaceEdit) =>
    deps.notices
      .show(scope, {
        id: `agent-edit:${edit.id}`,
        title: `${edit.agent} wants to edit a ${personsNounOf[edit.docKind]}`,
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
  ): Effect.Effect<WorkAnswer, SpaceWriteFailed> =>
    sendWork(
      writing,
      scope,
      edit.docId ?? "",
      {
        callId: edit.callId,
        runKey: runKeyOf(edit),
        agent: edit.agent,
        spaceId: edit.spaceId,
      },
      work,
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
    learnt: SpaceDocWritten,
  ) => Effect.sync(() => views.wrote({ scope, chatId }, docId ?? "", learnt));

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
          told.kind === "edited" ? rememberOwn(scope, edit, told.learnt) : Effect.void,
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
              const { isSame, title } = told;
              return {
                told,
                // Of one that changed nothing the person has nothing to see.
                outcome: isSame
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
              outcome:
                told.isLost || reason === "unknown" ? null : outcomeOfFailure(edit.docKind, reason),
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
        if (delivery.kind === "edited") return tellEdited(edit, delivery);
        if (delivery.kind === "refused") return delivery.agent;
        if (delivery.kind === "arrived") return answerOf({ ...edit, status: "edited" });
        const { reason, isLost } = delivery;
        if (reason === "unknown") return unknownOutcome;
        if (!isLost) return failureOf(edit.docKind, reason).agent;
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

  /** What the server would say now, so that nobody is asked for a change that can't be made. */
  const tryHere = (
    scope: StudioScope,
    kind: StudioSpaceEditKind,
    doc: Doc,
    work: SpaceEditWork,
  ): Effect.Effect<Failure | WorkRefused | "same" | null, WorkspaceReadFailed> =>
    Effect.gen(function* () {
      if (!isKnownFormat(kind, doc.formatVersion)) return words[kind].cannotRead;
      const update = yield* workspace.docState(scope, doc.id);
      return yield* Effect.try({
        try: () => tryWork({ title: doc.title, update }, work, scope.accountId),
        catch: () => null,
      }).pipe(Effect.orElseSucceed(() => words[kind].cannotRead));
    });

  const editSpaceItem = (
    call: ZekeToolCall,
    kind: StudioSpaceEditKind,
    reference: string,
    workOf: (view: SpaceDocView) => SpaceEditWork,
  ): Effect.Effect<ZekeToolResponse, StudioStoreError> =>
    Effect.suspend(() => {
      const { notFound, notReadYet, serverTooOld, serverTooOldForPersonal } = words[kind];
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
        if (docId === undefined) return notFound;
        const view = seenThen({ scope, chatId }, docId);
        const found = yield* findDoc(scope, docId);
        const { isSupported, doc, spaces, spaceName } = found;
        if (!isSupported[kind]) return serverTooOld;
        if (doc === null) {
          const lostSpaceId = view?.spaceId ?? null;
          if (lostSpaceId !== null && spaces.every(({ id }) => id !== lostSpaceId)) {
            yield* spaceLost(call, { spaceId: lostSpaceId, docId });
          }
          return notFound;
        }
        if (doc.kind !== kind) {
          return refuse(
            "not_allowed",
            `That is of kind \`${doc.kind}\`, not \`${kind}\`: ${otherTools[doc.kind]}.`,
          );
        }
        if (isTooOldFor(doc, found)) return serverTooOldForPersonal;
        const input: SpaceEditInput = {
          id: callKey,
          chatId,
          runId,
          agent: studioAgentNames[run.target.provider],
          docId,
          docKind: kind,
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
        const work = workOf(view);
        const isFull = run.target.options.permissionMode === "full_access";
        const isUnasked =
          (isFull && (yield* isAgreedTo(scope, doc))) || (yield* isTagged(call, doc));
        if (!isUnasked) {
          const problem = yield* tryHere(scope, kind, doc, work);
          if (problem === "same") {
            return {
              ok: true,
              data: {
                state: "edited",
                ...docOf(input),
                notes: [sameAsBefore[kind]],
              },
            } satisfies ZekeToolResponse;
          }
          if (problem !== null && "ok" in problem) return problem;
          if (problem !== null) {
            const { changedBy, agent } = problem;
            if (changedBy !== null) yield* noteFor({ status: "changed_first", changedBy });
            return agent;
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
              ? notFound
              : reason === "signed_out"
                ? signInAgain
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

  const editSpaceDoc = (call: ZekeToolCall, { doc, ops }: typeof zekeEditSpaceDocTool.args.Type) =>
    editSpaceItem(call, "doc", doc, (view) => docWorkOf(view, ops));

  const editSpaceWhiteboard = (
    call: ZekeToolCall,
    { whiteboard, boardOps, title }: typeof zekeEditSpaceWhiteboardTool.args.Type,
  ) =>
    boardOps.length === 0 && title === undefined
      ? Effect.succeed(nothingToDo)
      : editSpaceItem(call, "whiteboard", whiteboard, (view) =>
          boardWorkOf(view, { boardOps, ...(title === undefined ? {} : { title }) }),
        );

  const editSpaceSlides = (
    call: ZekeToolCall,
    { deck, slideOps, title }: typeof zekeEditSpaceSlidesTool.args.Type,
  ) =>
    slideOps.length === 0 && title === undefined
      ? Effect.succeed(nothingToDo)
      : editSpaceItem(call, "slides", deck, (view) =>
          deckWorkOf(view, { slideOps, ...(title === undefined ? {} : { title }) }),
        );

  const editSpaceSheets = (
    call: ZekeToolCall,
    { workbook, sheetOps, title }: typeof zekeEditSpaceSheetsTool.args.Type,
  ) =>
    sheetOps.length === 0 && title === undefined
      ? Effect.succeed(nothingToDo)
      : editSpaceItem(call, "sheets", workbook, (view) =>
          workbookWorkOf(view, { sheetOps, ...(title === undefined ? {} : { title }) }),
        );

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
    "Zeke can’t tell yet whether your earlier try changed it. Try again in a moment.",
  );
  const unreachable = fail("invalid_state", "Zeke could not reach the workspace. Try again.");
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
      `The person declined your change to the ${spaceNounOf[edit.docKind]} “${edit.title}”. Do not ask for it again.`,
    );

  const allow = (
    scope: StudioScope,
    edit: SavedSpaceEdit,
    /** The server just said that the doc is in another place. */
    wasMoved = false,
  ): Effect.Effect<Answer, StudioStoreError> =>
    Effect.gen(function* () {
      const cannot = (before: SavedSpaceEdit, failure: string, status: "view_only" | "failed") =>
        recordUnlessArrived(
          scope,
          before,
          { status, failure },
          `The person allowed your change to the ${spaceNounOf[edit.docKind]} “${edit.title}”, but nothing was changed: ${failure}.`,
        );
      const work = yield* store.getSpaceEditWork(scope, edit.id);
      if (work === null) return closed;
      // As of now: what was true when it was asked may not be any more.
      const found = yield* findDoc(scope, edit.docId ?? "");
      const { doc, spaceName, isSupported } = found;
      if (doc === null || doc.kind !== edit.docKind) {
        return yield* cannot(edit, failureOf(edit.docKind, "not_found").person, "failed");
      }
      if (!isSupported[edit.docKind] || isTooOldFor(doc, found)) {
        return fail("invalid_state", "This workspace’s server can’t do this now.");
      }
      if (!canEditWithDocRole(doc.role)) {
        return yield* cannot(edit, viewOnly(doc).failure, "view_only");
      }
      // What they were shown is who reads it: another place is another question.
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
          `This ${personsNounOf[edit.docKind]} is in ${spaceName ?? personalPlace.name} now. Look again, then press Allow.`,
        );
      }
      const { before, data: sent } = updated;
      const answer = yield* send(scope, sent, work).pipe(Effect.result);
      if (answer["_tag"] === "Success") {
        const { success: told } = answer;
        if (told.kind === "edited") {
          const title = docLabel(told);
          return yield* record(
            scope,
            edit.id,
            { status: "edited", title },
            wasEdited({ ...edit, title }),
          );
        }
        if (told.changedBy === null) {
          return yield* cannot(
            before,
            `The change does not fit the ${personsNounOf[edit.docKind]} any more`,
            "failed",
          );
        }
        const { changedBy } = told;
        return yield* record(
          scope,
          edit.id,
          { status: "changed_first", changedBy },
          `The person allowed your change to the ${spaceNounOf[edit.docKind]} “${sent.title}”, but nothing was changed: ${whoFirst(changedBy)} Read it again. If your change still makes sense, send it anew, and keep what others did.`,
        );
      }
      const { reason } = answer.failure;
      if (reason !== "unknown" && reason !== "signed_out" && reason !== "place_changed") {
        return yield* cannot(
          before,
          failureOf(edit.docKind, reason).person,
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
        // Moved since it was looked for above: looked for anew, it asks for the place it is in.
        return wasMoved ? beingMoved(edit) : yield* allow(scope, edit, true);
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

  return {
    editSpaceDoc,
    editSpaceSlides,
    editSpaceSheets,
    editSpaceWhiteboard,
    answerAsPerson,
    spaceLost,
  };
};

export type StudioSpaceEditingService = ReturnType<typeof makeStudioSpaceEditing>;
