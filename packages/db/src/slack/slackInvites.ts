import type { GrantableRole } from "@zeke/shared/Server";
import { emailInvitesPerUserWindow, normalizeInviteEmail } from "@zeke/shared/inviteEmails";
import { and, eq, inArray } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "../Database.ts";
import {
  countRecentUserEmailInvites,
  EmailInviteLimitReached,
  type EmailWorkspaceInviteDetails,
  insertEmailInviteRows,
  loadActiveMemberEmails,
  loadWorkspaceEmailInviteContext,
  validateInviteRoleSpecs,
} from "../invites.ts";
import { isSlackRosterMember, slackPeople, workspaceMembers } from "../schema.ts";
import {
  type InvalidGuestAccessEnd,
  type NotAWorkspaceMember,
  uuidShape,
  type WorkspaceMember,
  type WorkspaceRoleNotAllowed,
} from "../workspaces.ts";
import { SlackPersonMissing } from "./slackPeople.ts";
import { matchedMemberOn, shownName } from "./slackPeopleRows.ts";

/** One Slack roster person choice before a one-time code hash is minted. */
export interface SlackInviteSelection {
  readonly slackPersonId: string;
  readonly role: GrantableRole;
  readonly guestAccessEndsAt: Date | null;
}

/** One Slack roster person choice for {@link createWorkspaceSlackInvites}. */
export interface SlackInviteRecipient extends SlackInviteSelection {
  readonly codeHash: string;
}

/** One created Slack email invite row paired with the Slack person's display name. */
export interface CreatedSlackInvite {
  readonly invite: EmailWorkspaceInviteDetails;
  readonly slackPersonId: string;
  readonly name: string;
}

/** Result of {@link createWorkspaceSlackInvites}. */
export interface CreatedWorkspaceSlackInvites {
  readonly workspaceName: string;
  readonly inviterName: string | null;
  readonly alreadyMembers: ReadonlyArray<string>;
  readonly noEmail: ReadonlyArray<string>;
  readonly duplicateEmail: ReadonlyArray<string>;
  readonly created: ReadonlyArray<CreatedSlackInvite>;
}

/** Read-only plan returned by {@link planWorkspaceSlackInvites} before charging workspace quota. */
export interface PlannedWorkspaceSlackInvites {
  readonly alreadyMembers: ReadonlyArray<string>;
  readonly noEmail: ReadonlyArray<string>;
  readonly duplicateEmail: ReadonlyArray<string>;
  readonly toSend: ReadonlyArray<SlackInviteSelection>;
}

interface RosterRow {
  readonly id: string;
  readonly name: string;
  readonly displayName: string | null;
  readonly email: string | null;
  readonly matchedActiveUserId: string | null;
}

const dedupeBySlackPersonId = <T extends { readonly slackPersonId: string }>(
  items: ReadonlyArray<T>,
): ReadonlyArray<T> => {
  const unique: Array<T> = [];
  const seen = new Set<string>();
  for (const item of items) {
    const slackPersonId = item.slackPersonId.toLowerCase();
    if (!seen.has(slackPersonId)) {
      seen.add(slackPersonId);
      unique.push({ ...item, slackPersonId });
    }
  }
  return unique;
};

const loadRosterRows = (
  db: EffectPgDatabase | Transaction,
  workspaceId: string,
  validRequestedIds: ReadonlyArray<string>,
) =>
  validRequestedIds.length === 0
    ? Effect.succeed<ReadonlyArray<RosterRow>>([])
    : db
        .select({
          id: slackPeople.id,
          name: slackPeople.name,
          displayName: slackPeople.displayName,
          email: slackPeople.email,
          matchedActiveUserId: workspaceMembers.userId,
        })
        .from(slackPeople)
        .leftJoin(workspaceMembers, matchedMemberOn)
        .where(
          and(
            eq(slackPeople.workspaceId, workspaceId),
            inArray(slackPeople.id, [...validRequestedIds]),
            isSlackRosterMember,
          ),
        )
        .pipe(Effect.mapError(toDatabaseError));

const candidateEmailsOf = (rosterRows: ReadonlyArray<RosterRow>) => [
  ...new Set(
    rosterRows.flatMap((row) =>
      row.matchedActiveUserId === null && row.email !== null
        ? [normalizeInviteEmail(row.email)]
        : [],
    ),
  ),
];

const partitionSlackInviteCandidates = <T extends SlackInviteSelection>(
  uniquePeople: ReadonlyArray<T>,
  validRequestedCount: number,
  rosterRows: ReadonlyArray<RosterRow>,
  activeEmailSet: ReadonlySet<string>,
) =>
  Effect.gen(function* () {
    const personById = new Map(rosterRows.map((row) => [row.id, row]));
    if (validRequestedCount !== uniquePeople.length || personById.size !== uniquePeople.length) {
      return yield* new SlackPersonMissing();
    }

    const alreadyMembers: Array<string> = [];
    const noEmail: Array<string> = [];
    const duplicateEmail: Array<string> = [];
    const toInsert: Array<T & { readonly email: string; readonly name: string }> = [];
    const seenEmails = new Set<string>();

    for (const item of uniquePeople) {
      const person = personById.get(item.slackPersonId);
      if (person === undefined) {
        return yield* new SlackPersonMissing();
      }
      const name = shownName(person);
      const normalizedEmail = person.email === null ? null : normalizeInviteEmail(person.email);
      if (
        person.matchedActiveUserId !== null ||
        (normalizedEmail !== null && activeEmailSet.has(normalizedEmail))
      ) {
        alreadyMembers.push(name);
        continue;
      }
      if (normalizedEmail === null) {
        noEmail.push(name);
        continue;
      }
      if (seenEmails.has(normalizedEmail)) {
        duplicateEmail.push(name);
        continue;
      }
      seenEmails.add(normalizedEmail);
      toInsert.push({ ...item, email: normalizedEmail, name });
    }

    return { alreadyMembers, noEmail, duplicateEmail, toInsert };
  });

/**
 * Read-only preflight for {@link createWorkspaceSlackInvites}: deduplicates
 * requested Slack ids, validates roles, guest end dates, workspace roster
 * membership, and the sender's cross-workspace hourly cap, and returns the
 * exact sendable selections without inserting any invite rows. Used before
 * charging the workspace rate-limit window so neither a workspace denial nor
 * a sender-cap denial burns the other quota.
 */
export const planWorkspaceSlackInvites = (
  member: WorkspaceMember,
  input: {
    readonly people: ReadonlyArray<SlackInviteSelection>;
  },
): Effect.Effect<
  PlannedWorkspaceSlackInvites,
  | WorkspaceRoleNotAllowed
  | InvalidGuestAccessEnd
  | SlackPersonMissing
  | EmailInviteLimitReached
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const uniquePeople = dedupeBySlackPersonId(input.people);
    const drizzle = drizzleOf(yield* Database);
    yield* validateInviteRoleSpecs(drizzle, member.role, uniquePeople);

    const validRequestedIds = uniquePeople
      .filter((item) => uuidShape.test(item.slackPersonId))
      .map((item) => item.slackPersonId);

    const rosterRows = yield* loadRosterRows(drizzle, member.workspaceId, validRequestedIds);
    const candidateEmails = candidateEmailsOf(rosterRows);
    const activeEmailSet = yield* loadActiveMemberEmails(
      drizzle,
      member.workspaceId,
      candidateEmails,
    );

    const { alreadyMembers, noEmail, duplicateEmail, toInsert } =
      yield* partitionSlackInviteCandidates(
        uniquePeople,
        validRequestedIds.length,
        rosterRows,
        activeEmailSet,
      );

    if (toInsert.length > 0) {
      const sentRecently = yield* countRecentUserEmailInvites(drizzle, member.userId);
      if (sentRecently + toInsert.length > emailInvitesPerUserWindow) {
        return yield* new EmailInviteLimitReached();
      }
    }

    return {
      alreadyMembers,
      noEmail,
      duplicateEmail,
      toSend: toInsert.map(({ slackPersonId, role, guestAccessEndsAt }) => ({
        slackPersonId,
        role,
        guestAccessEndsAt,
      })),
    };
  }).pipe(Effect.withSpan("planWorkspaceSlackInvites"));

/**
 * Creates single-use email invites in one transaction for requested Slack
 * roster people (`isSlackRosterMember`) in this workspace who are not already
 * active members and have a confirmed Slack email on file. Each created row
 * carries both `email` and `slack_person_id`. Fails with
 * {@link SlackPersonMissing} if any requested id is missing or off the roster,
 * skips a second selected person who shares an already-included email
 * (`duplicateEmail`), and enforces the cross-workspace per-user hourly cap
 * ({@link EmailInviteLimitReached}).
 */
export const createWorkspaceSlackInvites = (
  member: WorkspaceMember,
  input: {
    readonly people: ReadonlyArray<SlackInviteRecipient>;
  },
): Effect.Effect<
  CreatedWorkspaceSlackInvites,
  | NotAWorkspaceMember
  | WorkspaceRoleNotAllowed
  | InvalidGuestAccessEnd
  | SlackPersonMissing
  | EmailInviteLimitReached
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const uniquePeople = dedupeBySlackPersonId(input.people);
        const validRequestedIds = uniquePeople
          .filter((item) => uuidShape.test(item.slackPersonId))
          .map((item) => item.slackPersonId);

        const rosterRows = yield* loadRosterRows(tx, member.workspaceId, validRequestedIds);
        const candidateEmails = candidateEmailsOf(rosterRows);

        const context = yield* loadWorkspaceEmailInviteContext(
          tx,
          member,
          uniquePeople,
          candidateEmails,
        );

        const { alreadyMembers, noEmail, duplicateEmail, toInsert } =
          yield* partitionSlackInviteCandidates(
            uniquePeople,
            validRequestedIds.length,
            rosterRows,
            context.activeEmailSet,
          );

        const inserted = yield* insertEmailInviteRows(tx, {
          workspaceId: member.workspaceId,
          actorUserId: context.actor.userId,
          inviterName: context.inviterName,
          rows: toInsert,
        });

        const nameBySlackPersonId = new Map(
          toInsert.map((entry) => [entry.slackPersonId, entry.name]),
        );
        const created: Array<CreatedSlackInvite> = [];
        for (const invite of inserted) {
          if (invite.slackPersonId === null) {
            return yield* Effect.die(
              new Error("Created a Slack email invite without a Slack person."),
            );
          }
          const name = nameBySlackPersonId.get(invite.slackPersonId);
          if (name === undefined) {
            return yield* Effect.die(
              new Error("Created a Slack email invite for an unexpected Slack person."),
            );
          }
          created.push({ invite, slackPersonId: invite.slackPersonId, name });
        }

        return {
          workspaceName: context.workspaceName,
          inviterName: context.inviterName,
          alreadyMembers,
          noEmail,
          duplicateEmail,
          created,
        };
      }),
    );
  }).pipe(Effect.withSpan("createWorkspaceSlackInvites"));
