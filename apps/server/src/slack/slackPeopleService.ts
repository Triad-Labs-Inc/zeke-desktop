import {
  findSlackPersonPicture,
  listSlackPeople,
  matchJoinedSlackMember,
  matchSlackPerson,
  requestSlackChannelsRefresh,
  requestSlackPeopleRefresh,
  saveSlackPersonFromEvent,
  type SlackPeopleListing,
  type SlackPersonRow,
  type WorkspaceMember,
} from "@zeke/db";
import {
  canManageInvites,
  type MatchSlackPersonRequest,
  MemberNotFound,
  SlackMatchTaken,
  type SlackPerson,
  SlackPersonNotFound,
} from "@zeke/shared/Server";
import { Effect, Option } from "effect";
import { databaseFailures, writeFailures } from "../Workspaces.ts";
import { decodePeopleCursor, encodePeopleCursor } from "./peopleCursor.ts";
import type { PeopleReader, PeopleReadOutcome } from "./peopleRead.ts";
import type { SlackApi } from "./slackApi.ts";
import { notConnected } from "./slackRefusals.ts";
import {
  backgroundReadBudget,
  type RunDatabase,
  type SlackChange,
  type SlackSetUp,
} from "./slackTypes.ts";
import { toPersonInput } from "./slackUsers.ts";

/**
 * Slack People tab operations and user webhook handling: listing people,
 * fetching avatars, matching people to Zeke members, triggering refreshes,
 * and applying `user_change` / `team_join` events.
 */

const personNotFound = new SlackPersonNotFound({ message: "No such person from Slack." });

/** No such person, no picture, or one Zeke will not serve: one answer for all. */
const noPicture = new SlackPersonNotFound({ message: "No picture of that person from Slack." });

const matchTaken = new SlackMatchTaken({
  message: "That member is matched to another person from Slack. Undo that match first.",
});

const matchMemberNotFound = new MemberNotFound({
  message: "That person is not a member of this workspace.",
});

/** Projects a DB person row to the wire shape; invite fields stay hidden from non-admins. */
const toSlackPerson = (row: SlackPersonRow, includeInviteInfo: boolean): SlackPerson => ({
  id: row.id,
  name: row.name,
  kind: row.kind,
  company: row.company,
  external: row.external,
  match: row.match,
  pinned: row.pinned,
  invited: row.invited,
  isGuest: row.isGuest,
  ...(includeInviteInfo ? { hasEmail: row.hasEmail, emailInviteId: row.emailInviteId } : {}),
});

export interface SlackPeopleServiceDeps {
  readonly run: RunDatabase;
  readonly setUp: SlackSetUp | undefined;
  readonly slackApi: SlackApi;
  readonly peopleReader: PeopleReader;
  readonly authorsSoon: (workspaceId: string) => Effect.Effect<void>;
  readonly afterMatchChanged: (workspaceId: string) => Effect.Effect<void>;
  readonly readChannelsSoon: (workspaceId: string) => Effect.Effect<ReadonlyArray<SlackChange>>;
}

export const makeSlackPeopleService = (deps: SlackPeopleServiceDeps) => {
  const { run, setUp, slackApi, peopleReader, authorsSoon, afterMatchChanged, readChannelsSoon } =
    deps;

  /** A read of the workspace's people after a request, within the background's time. */
  const readPeopleSoon = (workspaceId: string) =>
    setUp === undefined
      ? Effect.succeed<PeopleReadOutcome>({ ended: false })
      : peopleReader
          .read(workspaceId, backgroundReadBudget)
          .pipe(
            Effect.tap((outcome) => (outcome.ended ? afterMatchChanged(workspaceId) : Effect.void)),
          );

  const people = (
    member: WorkspaceMember,
    input: {
      readonly query: string;
      readonly cursor: string | null;
      readonly limit: number;
      readonly listing: SlackPeopleListing;
    },
  ) =>
    Effect.gen(function* () {
      const after = yield* decodePeopleCursor(input.cursor);
      const page = yield* run(
        listSlackPeople(member, {
          listing: input.listing,
          query: input.query,
          after,
          limit: input.limit,
        }),
      ).pipe(
        Effect.catchTags({
          ...databaseFailures,
          WorkspaceRoleNotAllowed: writeFailures.WorkspaceRoleNotAllowed,
        }),
      );
      if (page.rematched) {
        yield* afterMatchChanged(member.workspaceId);
      }
      const includeInviteInfo = canManageInvites(member.role);
      return {
        _tag: "SlackPeoplePage" as const,
        people: page.people.map((row) => toSlackPerson(row, includeInviteInfo)),
        nextCursor: page.next === null ? null : encodePeopleCursor(page.next),
        matchedUserIds: page.matchedUserIds,
        // Only for a request that named a tab: an answer to an app before
        // tabs stays as it was.
        ...(input.listing.kind === "everyone" ? {} : { tab: input.listing.kind }),
        ...(page.counts === null ? {} : { counts: page.counts }),
      };
    });

  const picture = (member: WorkspaceMember, personId: string) =>
    Effect.gen(function* () {
      const address = yield* run(findSlackPersonPicture(member, personId)).pipe(
        Effect.catchTags(databaseFailures),
      );
      if (address === undefined) {
        return yield* noPicture;
      }
      return yield* slackApi.picture(address).pipe(Effect.mapError(() => noPicture));
    });

  const matchPerson = (
    member: WorkspaceMember,
    input: { readonly personId: string; readonly choice: MatchSlackPersonRequest },
  ) =>
    run(matchSlackPerson(member, input)).pipe(
      Effect.tap(() => afterMatchChanged(member.workspaceId)),
      Effect.map((result) => ({
        ...result,
        person: toSlackPerson(result.person, canManageInvites(member.role)),
      })),
      Effect.catchTags({
        ...writeFailures,
        SlackPersonMissing: () => Effect.fail(personNotFound),
        SlackMatchMemberMissing: () => Effect.fail(matchMemberNotFound),
        SlackMemberMatched: () => Effect.fail(matchTaken),
      }),
    );

  const refreshPeople = (member: WorkspaceMember) =>
    Effect.gen(function* () {
      yield* run(requestSlackPeopleRefresh(member)).pipe(
        Effect.catchTags({
          ...writeFailures,
          SlackPeopleNotConnected: () => Effect.fail(notConnected),
        }),
      );
      yield* run(requestSlackChannelsRefresh(member)).pipe(
        Effect.catchTags({
          ...writeFailures,
          SlackChannelsNotConnected: () => Effect.fail(notConnected),
        }),
      );
      return {
        readPeople: readPeopleSoon(member.workspaceId),
        readChannels: readChannelsSoon(member.workspaceId),
      };
    });

  const personChanged = (teamId: string, user: unknown) =>
    Effect.gen(function* () {
      // An event's object says the email by having the field.
      const person = toPersonInput(user, teamId, true);
      if (Option.isNone(person)) {
        return [];
      }
      const saved = yield* run(saveSlackPersonFromEvent({ teamId, person: person.value }));
      // A match or a name changed: their messages are rewritten or stamped.
      if (saved?.authorsDue === true) {
        yield* authorsSoon(saved.workspaceId);
      }
      return saved?.shownChanged === true ? [saved.workspaceId] : [];
    }).pipe(Effect.catchTags(databaseFailures));

  /** See `Slack.matchJoinedMember`; the caller runs it in the background. */
  const matchJoinedMember = (workspaceId: string, userId: string) =>
    run(matchJoinedSlackMember({ workspaceId, userId })).pipe(
      Effect.flatMap((matched) => (matched ? afterMatchChanged(workspaceId) : Effect.void)),
      Effect.catch(() =>
        Effect.logWarning(
          "Matching a new member to Slack failed; the next read of the people will.",
        ),
      ),
    );

  return {
    matchJoinedMember,
    readPeopleSoon,
    people,
    picture,
    matchPerson,
    refreshPeople,
    personChanged,
  };
};
