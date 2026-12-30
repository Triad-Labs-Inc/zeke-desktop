import {
  type ChannelAccess,
  type Database,
  deleteMessageDraft,
  listMessageDrafts,
  type MessageDraftDetails,
  type MessageDraftSweepScope,
  type MessageDraftToSave,
  saveMessageDraft,
  sweepMessageDrafts,
  type WorkspaceMember,
} from "@zeke/db";
import {
  InvalidWorkspaceRequest,
  MessageDraftLimitReached,
  messageDraftLimitRefusal,
  messageDraftPlaceRefusal,
  WorkspaceActionNotAllowed,
  type WorkspaceNotFound,
  type WorkspacesUnavailable,
} from "@zeke/shared/Server";
import { Context, Effect } from "effect";
import { databaseFailures, memberFailures, runOn, workspacesUnavailable } from "./Workspaces.ts";

/**
 * A person's drafts, for the routes in `draftRoutes.ts` after sign-in and
 * `Workspaces.memberOf` or `Channels.accessForUser`. A send ends its draft
 * itself (`Messages.send`). `Server.ts` picks the implementation, and tests
 * provide their own. A failed query is logged only by its category, never
 * with an id or any text.
 */

const inOtherBox = new InvalidWorkspaceRequest({
  message: "This draft belongs to another message box. Give a new draft a new uuid.",
});
const placeNotWritable = new WorkspaceActionNotAllowed({ message: messageDraftPlaceRefusal });
/** The most batches one run takes: 200,000 ended drafts an hour, far more than are made. */
const maxSweepBatches = 100;

const limitReached = new MessageDraftLimitReached({ message: messageDraftLimitRefusal });

export class MessageDrafts extends Context.Service<
  MessageDrafts,
  {
    /** Every draft of the person in a place they may write now, last saved first. */
    readonly list: (
      member: WorkspaceMember,
    ) => Effect.Effect<ReadonlyArray<MessageDraftDetails>, WorkspacesUnavailable>;
    /**
     * Keeps the draft in its box, in place of any other, and answers when;
     * `null`, keeping nothing, for one sent or deleted before and for a
     * text with nothing in it, which deletes the draft.
     */
    readonly save: (
      access: ChannelAccess,
      draft: MessageDraftToSave,
    ) => Effect.Effect<
      Date | null,
      | InvalidWorkspaceRequest
      | WorkspaceNotFound
      | WorkspaceActionNotAllowed
      | MessageDraftLimitReached
      | WorkspacesUnavailable
    >;
    /** Deletes the draft for good, one never saved too. */
    readonly remove: (
      member: WorkspaceMember,
      draftId: string,
    ) => Effect.Effect<void, WorkspaceNotFound | WorkspacesUnavailable>;
    /** The hourly sweep: batches of `sweepMessageDrafts` until none is full. */
    readonly sweep: Effect.Effect<void, WorkspacesUnavailable>;
  }
>()("@zeke/server/MessageDrafts") {
  /** For a server without a database: every call answers 503, and there is nothing to sweep. */
  static readonly unavailable = MessageDrafts.of({
    list: () => Effect.fail(workspacesUnavailable),
    save: () => Effect.fail(workspacesUnavailable),
    remove: () => Effect.fail(workspacesUnavailable),
    sweep: Effect.void,
  });

  /** For a server with a database. `sweepScope` keeps the sweep to a test's own rows. */
  static readonly fromDatabase = (
    database: Database["Service"],
    sweepScope: MessageDraftSweepScope = {},
  ) => {
    const run = runOn(database);
    return MessageDrafts.of({
      list: (member) => run(listMessageDrafts(member)).pipe(Effect.catchTags(databaseFailures)),
      save: (access, draft) =>
        run(saveMessageDraft(access, draft)).pipe(
          Effect.catchTags({
            ...memberFailures,
            MessageDraftInOtherBox: () => Effect.fail(inOtherBox),
            MessageDraftPlaceNotWritable: () => Effect.fail(placeNotWritable),
            MessageDraftLimitExceeded: () => Effect.fail(limitReached),
          }),
        ),
      remove: (member, draftId) =>
        run(deleteMessageDraft(member, draftId)).pipe(Effect.catchTags(memberFailures)),
      // Each batch has the query timeout to itself.
      sweep: Effect.gen(function* () {
        for (let batch = 0; batch < maxSweepBatches; batch += 1) {
          if (!(yield* run(sweepMessageDrafts(sweepScope)))) {
            return;
          }
        }
      }).pipe(Effect.catchTags(databaseFailures)),
    });
  };
}
