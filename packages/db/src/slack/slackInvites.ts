import type { GrantableRole } from "@zeke/shared";
import { normalizeInviteEmail } from "@zeke/shared/inviteEmails";
import { and, eq, inArray } from "drizzle-orm";
import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  toDatabaseError,
} from "../Database.ts";
import {
  type EmailInviteLimitReached,
  type EmailWorkspaceInviteDetails,
  insertEmailInviteRows,
  loadWorkspaceEmailInviteContext,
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

/** One Slack roster person choice for {@link createWorkspaceSlackInvites}. */
export interface SlackInviteRecipient {
  readonly slackPersonId: string;
  readonly role: GrantableRole;
  readonly guestAccessEndsAt: Date | null;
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
        const uniquePeople: Array<SlackInviteRecipient> = [];
        const seenIds = new Set<string>();
        for (const item of input.people) {
          if (!seenIds.has(item.slackPersonId)) {
            seenIds.add(item.slackPersonId);
            uniquePeople.push(item);
          }
        }

        const validRequestedIds = uniquePeople
          .filter((item) => uuidShape.test(item.slackPersonId))
          .map((item) => item.slackPersonId);

        const rosterRows =
          validRequestedIds.length === 0
            ? []
            : yield* tx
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
                    eq(slackPeople.workspaceId, member.workspaceId),
                    inArray(slackPeople.id, validRequestedIds),
                    isSlackRosterMember,
                  ),
                )
                .pipe(Effect.mapError(toDatabaseError));

        const candidateEmails = [
          ...new Set(
            rosterRows.flatMap((row) =>
              row.matchedActiveUserId === null && row.email !== null
                ? [normalizeInviteEmail(row.email)]
                : [],
            ),
          ),
        ];

        const context = yield* loadWorkspaceEmailInviteContext(
          tx,
          member,
          input.people,
          candidateEmails,
        );

        const personById = new Map(rosterRows.map((row) => [row.id, row]));
        if (
          validRequestedIds.length !== uniquePeople.length ||
          personById.size !== uniquePeople.length
        ) {
          return yield* new SlackPersonMissing();
        }

        const alreadyMembers: Array<string> = [];
        const noEmail: Array<string> = [];
        const duplicateEmail: Array<string> = [];
        const toInsert: Array<{
          readonly role: GrantableRole;
          readonly guestAccessEndsAt: Date | null;
          readonly email: string;
          readonly codeHash: string;
          readonly slackPersonId: string;
          readonly name: string;
        }> = [];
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
            (normalizedEmail !== null && context.activeEmailSet.has(normalizedEmail))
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
          toInsert.push({
            role: item.role,
            guestAccessEndsAt: item.guestAccessEndsAt,
            email: normalizedEmail,
            codeHash: item.codeHash,
            slackPersonId: item.slackPersonId,
            name,
          });
        }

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
