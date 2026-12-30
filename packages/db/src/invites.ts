import { emailInvitesPerUserWindow, emailInviteWindowSeconds } from "@zeke/shared/inviteEmails";
import { retentionForever } from "@zeke/shared/messageRetention";
import type { GrantableRole } from "@zeke/shared/Server";
import {
  canCreateInvite,
  canManageInvites,
  isAlwaysInGeneral,
  isSingleUseInvite,
} from "@zeke/shared/workspacePermissions";
import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect, Schema } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import {
  channelMembers,
  isLiveInvite,
  isSlackRosterMember,
  slackPeople,
  type WorkspaceRole,
  users,
  workspaceInvites,
  workspaceMembers,
  workspaces,
} from "./schema.ts";
import { SlackPersonMissing } from "./slack/slackPeople.ts";
import { endSlackMatchesOf } from "./slack/slackPeopleMatches.ts";
import {
  activeMember,
  addToGeneralChannel,
  iconVersionOf,
  InvalidGuestAccessEnd,
  isInTheFuture,
  lockActor,
  lockMemberRows,
  NotAWorkspaceMember,
  restoreConversations,
  uuidShape,
  type WorkspaceMember,
  type WorkspaceOfMember,
  WorkspaceRoleNotAllowed,
} from "./workspaces.ts";

/**
 * Invite links: creating, listing and revoking them, which take the
 * `WorkspaceMember` of the person doing it like every other operation, and
 * previewing and accepting one, which start from the code instead.
 *
 * Those two are the deliberate exception to "every operation takes a
 * `WorkspaceMember`": the person accepting is not a member yet, and the
 * person previewing may not be signed in. The code itself is the
 * capability. It is 32 random bytes, only its hash is stored, and these
 * operations reach only the one workspace its invite names.
 *
 * Revoking and accepting lock the invite row before any member row: see the
 * lock order next to `lockMemberRows` in `workspaces.ts`.
 */

/** An invite link as the owner and admins see it. Its code is never stored. */
export interface WorkspaceInviteDetails {
  readonly id: string;
  readonly role: GrantableRole;
  readonly createdAt: Date;
  readonly expiresAt: Date;
  readonly guestAccessEndsAt: Date | null;
  /** The name of who created it, or `null` once that user is deleted. */
  readonly createdByName: string | null;
  /**
   * The Slack person it was made for, from their row in Settings › Slack ›
   * Members, or `null`. Kept only for one of this workspace's roster.
   */
  readonly slackPersonId: string | null;
  /** Normalized recipient email address for an email invite, or `null` for a copyable link. */
  readonly email: string | null;
}

/** An email invite row, whose recipient address is always non-null. */
export interface EmailWorkspaceInviteDetails extends WorkspaceInviteDetails {
  readonly email: string;
}

/** The acting user reached the cross-workspace hourly email invite cap. */
export class EmailInviteLimitReached extends Schema.TaggedError<
  EmailInviteLimitReached,
  { readonly brand: unique symbol }
>()("EmailInviteLimitReached", {}) {}

/**
 * The code is unknown, expired, revoked or used up, or it is a guest link
 * whose end date has passed. One error for all of them, holding only its
 * tag, so nothing tells the cases apart. (`acceptInvite` answers an active
 * member of the invite's workspace before it looks at whether the link is
 * live, so they never get this error for a code that names their workspace.)
 */
export class InviteNotValid extends Schema.TaggedError<
  InviteNotValid,
  { readonly brand: unique symbol }
>()("InviteNotValid", {}) {}

/**
 * The link to revoke is not a live link of this workspace: it does not
 * exist, belongs to another workspace, or is already revoked, expired or used
 * up. One error for all of them.
 */
export class WorkspaceInviteNotFound extends Schema.TaggedError<
  WorkspaceInviteNotFound,
  { readonly brand: unique symbol }
>()("WorkspaceInviteNotFound", {}) {}

const inviteRowColumns = {
  id: workspaceInvites.id,
  role: workspaceInvites.role,
  createdAt: workspaceInvites.createdAt,
  expiresAt: workspaceInvites.expiresAt,
  guestAccessEndsAt: workspaceInvites.guestAccessEndsAt,
  slackPersonId: workspaceInvites.slackPersonId,
  email: workspaceInvites.email,
};

const inviteDetailsColumns = {
  ...inviteRowColumns,
  createdByName: users.name,
};

/** Invites with their creator's name, on the database or inside a transaction. */
const selectInviteDetails = (db: EffectPgDatabase | Transaction) =>
  db
    .select(inviteDetailsColumns)
    .from(workspaceInvites)
    .leftJoin(users, eq(users.id, workspaceInvites.createdBy))
    .$dynamic();

interface InviteRoleSpec {
  readonly role: GrantableRole;
  readonly guestAccessEndsAt: Date | null;
}

interface EmailInviteInsertRow extends InviteRoleSpec {
  readonly email: string;
  readonly codeHash: string;
  readonly slackPersonId?: string | null;
}

/** Verifies invite permissions, per-item roles, and optional future guest end dates. */
export const validateInviteRoleSpecs = (
  db: EffectPgDatabase | Transaction,
  actorRole: WorkspaceRole,
  items: ReadonlyArray<InviteRoleSpec>,
) =>
  Effect.gen(function* () {
    if (!canManageInvites(actorRole) || items.some((i) => !canCreateInvite(actorRole, i.role))) {
      return yield* new WorkspaceRoleNotAllowed();
    }
    let earliestGuestEnd: Date | null = null;
    for (const { role, guestAccessEndsAt } of items) {
      if (guestAccessEndsAt === null) continue;
      if (role !== "guest" || Number.isNaN(guestAccessEndsAt.getTime())) {
        return yield* new InvalidGuestAccessEnd();
      }
      if (earliestGuestEnd === null || guestAccessEndsAt.getTime() < earliestGuestEnd.getTime()) {
        earliestGuestEnd = guestAccessEndsAt;
      }
    }
    if (earliestGuestEnd !== null && !(yield* isInTheFuture(db, earliestGuestEnd))) {
      return yield* new InvalidGuestAccessEnd();
    }
    return undefined;
  });

/** Locks the actor and verifies invite permissions, per-item roles, and optional future guest end dates. */
const requireCanCreateInvites = (
  tx: Transaction,
  member: WorkspaceMember,
  items: ReadonlyArray<InviteRoleSpec>,
) =>
  Effect.gen(function* () {
    const actor = yield* lockActor(tx, member);
    yield* validateInviteRoleSpecs(tx, actor.role, items);
    return actor;
  });

/** Loads lowercased emails of active members in `workspaceId` matching `candidateEmails`. */
export const loadActiveMemberEmails = (
  db: EffectPgDatabase | Transaction,
  workspaceId: string,
  candidateEmails: ReadonlyArray<string>,
) =>
  candidateEmails.length === 0
    ? Effect.succeed<ReadonlySet<string>>(new Set())
    : db
        .select({ email: sql<string>`lower(${users.email})` })
        .from(workspaceMembers)
        .innerJoin(users, eq(users.id, workspaceMembers.userId))
        .where(
          and(
            eq(workspaceMembers.workspaceId, workspaceId),
            activeMember,
            inArray(sql`lower(${users.email})`, candidateEmails),
          ),
        )
        .pipe(
          Effect.mapError(toDatabaseError),
          Effect.map((rows) => new Set<string>(rows.map((row) => row.email))),
        );

/** Reads a user's display name inside a transaction, or `null` if deleted. */
const readUserName = (tx: Transaction, userId: string) =>
  tx
    .select({ name: users.name })
    .from(users)
    .where(eq(users.id, userId))
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map(([row]) => row?.name ?? null),
    );

/** Advisory lock namespace for per-user email invite rate limiting (follows 7301-7303). */
const emailInviteUserLockNamespace = 7304;

/** Counts email invite rows (live or revoked) created by `userId` within the hourly window. */
export const countRecentUserEmailInvites = (db: EffectPgDatabase | Transaction, userId: string) =>
  db
    .select({ sentRecently: sql<number>`count(*)::int` })
    .from(workspaceInvites)
    .where(
      and(
        eq(workspaceInvites.createdBy, userId),
        isNotNull(workspaceInvites.email),
        sql`${workspaceInvites.createdAt} > now() - make_interval(secs => ${emailInviteWindowSeconds})`,
      ),
    )
    .pipe(
      Effect.mapError(toDatabaseError),
      Effect.map(([counts]) => counts?.sentRecently ?? 0),
    );

/** Enforces the cross-workspace per-user hourly cap, serialized after `lockActor`. */
const enforceUserEmailInviteLimit = (tx: Transaction, userId: string, adding: number) =>
  adding <= 0
    ? Effect.void
    : Effect.gen(function* () {
        yield* tx
          .execute(
            sql`select pg_advisory_xact_lock(${emailInviteUserLockNamespace}, hashtext(${userId}))`,
          )
          .pipe(Effect.mapError(toDatabaseError));
        const sentRecently = yield* countRecentUserEmailInvites(tx, userId);
        if (sentRecently + adding > emailInvitesPerUserWindow) {
          return yield* new EmailInviteLimitReached();
        }
        return undefined;
      });

/**
 * Creates an invite link to the member's workspace that gives `role`.
 * `codeHash` is the hash of a code the caller made and shows once; this
 * stores only the hash. Who may create which link: `canCreateInvite`,
 * checked against the person's row inside the write. A `guestAccessEndsAt`
 * is for guest links only and must be in the future (else
 * {@link InvalidGuestAccessEnd}). `slackPersonId` names the Slack person an
 * owner or admin made it for from the Members tab, so their row says
 * "Invited" while it is live, and the link works once
 * (`isSingleUseInvite`). It must be one of this workspace's roster
 * (`isSlackRosterMember`): anything else (an id of another shape, unknown,
 * another workspace's, off the roster) is the one {@link SlackPersonMissing}
 * and nothing is made, so a link meant for one person never becomes a
 * link for anyone. Reading that row takes no lock: nothing here writes
 * `slack_people`, and the id is a plain one (see `workspace_invites`).
 */
export const createWorkspaceInvite = (
  member: WorkspaceMember,
  input: {
    readonly role: GrantableRole;
    readonly codeHash: string;
    readonly guestAccessEndsAt: Date | null;
    readonly slackPersonId?: string | null;
  },
): Effect.Effect<
  WorkspaceInviteDetails,
  | NotAWorkspaceMember
  | WorkspaceRoleNotAllowed
  | InvalidGuestAccessEnd
  | SlackPersonMissing
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const actor = yield* requireCanCreateInvites(tx, member, [
          { role: input.role, guestAccessEndsAt: input.guestAccessEndsAt },
        ]);
        const slackPersonId = input.slackPersonId ?? null;
        if (slackPersonId !== null) {
          const [person] = uuidShape.test(slackPersonId)
            ? yield* tx
                .select({ id: slackPeople.id })
                .from(slackPeople)
                .where(
                  and(
                    eq(slackPeople.id, slackPersonId),
                    eq(slackPeople.workspaceId, member.workspaceId),
                    isSlackRosterMember,
                  ),
                )
                .pipe(Effect.mapError(toDatabaseError))
            : [];
          if (person === undefined) {
            return yield* new SlackPersonMissing();
          }
        }
        const [created] = yield* tx
          .insert(workspaceInvites)
          .values({
            workspaceId: member.workspaceId,
            role: input.role,
            codeHash: input.codeHash,
            createdBy: actor.userId,
            guestAccessEndsAt: input.guestAccessEndsAt,
            slackPersonId,
          })
          .returning({ id: workspaceInvites.id })
          .pipe(Effect.mapError(toDatabaseError));
        if (created === undefined) {
          // `insert ... returning` gives back the row it wrote.
          return yield* Effect.die(new Error("Creating an invite returned no row."));
        }
        const [details] = yield* selectInviteDetails(tx)
          .where(eq(workspaceInvites.id, created.id))
          .pipe(Effect.mapError(toDatabaseError));
        if (details === undefined) {
          return yield* Effect.die(new Error("A new invite vanished inside its own transaction."));
        }
        return details;
      }),
    );
  }).pipe(Effect.withSpan("createWorkspaceInvite"));

/**
 * The live invite links of the member's workspace, newest first. For the
 * owner and admins only (`canManageInvites`); this is a read, so it trusts
 * the role `member` was read with in this request.
 */
export const listLiveWorkspaceInvites = (
  member: WorkspaceMember,
): Effect.Effect<
  ReadonlyArray<WorkspaceInviteDetails>,
  WorkspaceRoleNotAllowed | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!canManageInvites(member.role)) {
      return yield* new WorkspaceRoleNotAllowed();
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* selectInviteDetails(drizzle)
      .where(and(eq(workspaceInvites.workspaceId, member.workspaceId), isLiveInvite))
      .orderBy(desc(workspaceInvites.createdAt), desc(workspaceInvites.id))
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("listLiveWorkspaceInvites"));

/**
 * Revokes one live link of the member's workspace. The owner and admins may
 * revoke any of the workspace's links (`canManageInvites`), an admin link
 * the owner made included: a link is a key to the workspace, and anyone who
 * runs it may change the locks. Answers the Slack person it was made for,
 * if any, whose Members row no longer says Invited.
 */
export const revokeWorkspaceInvite = (
  member: WorkspaceMember,
  inviteId: string,
): Effect.Effect<
  { readonly slackPersonId: string | null },
  NotAWorkspaceMember | WorkspaceRoleNotAllowed | WorkspaceInviteNotFound | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    // An id of another shape is not sent to Postgres, which would fail the
    // query with an error in place of an answer.
    const isUuid = uuidShape.test(inviteId);
    const thisInvite = and(
      eq(workspaceInvites.id, inviteId),
      eq(workspaceInvites.workspaceId, member.workspaceId),
    );
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        // The invite row first, then the actor's: the lock order in
        // `workspaces.ts`. The person accepting this link at the same moment
        // may be this same admin, whose accept locks in the same order.
        if (isUuid) {
          yield* tx
            .select({ id: workspaceInvites.id })
            .from(workspaceInvites)
            .where(thisInvite)
            .for("update")
            .pipe(Effect.mapError(toDatabaseError));
        }
        const actor = yield* lockActor(tx, member);
        if (!canManageInvites(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        if (!isUuid) {
          return yield* new WorkspaceInviteNotFound();
        }
        const revoked = yield* tx
          .update(workspaceInvites)
          .set({ revokedAt: sql`now()` })
          .where(and(thisInvite, isLiveInvite))
          .returning({ slackPersonId: workspaceInvites.slackPersonId })
          .pipe(Effect.mapError(toDatabaseError));
        const [row] = revoked;
        if (row === undefined) {
          return yield* new WorkspaceInviteNotFound();
        }
        return { slackPersonId: row.slackPersonId };
      }),
    );
  }).pipe(Effect.withSpan("revokeWorkspaceInvite"));

/** One recipient for {@link createWorkspaceEmailInvites}: normalized email and fresh code hash. */
export interface EmailInviteRecipient {
  readonly email: string;
  readonly codeHash: string;
}

/** Result of {@link createWorkspaceEmailInvites}. */
export interface CreatedWorkspaceEmailInvites {
  readonly workspaceName: string;
  readonly inviterName: string | null;
  readonly alreadyMembers: ReadonlyArray<string>;
  readonly created: ReadonlyArray<EmailWorkspaceInviteDetails>;
}

/**
 * Locks the actor, validates invite permissions and guest end dates, and loads
 * workspace name, inviter name, and active-member emails for `candidateEmails`.
 */
export const loadWorkspaceEmailInviteContext = (
  tx: Transaction,
  member: WorkspaceMember,
  items: ReadonlyArray<InviteRoleSpec>,
  candidateEmails: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    const actor = yield* requireCanCreateInvites(tx, member, items);
    const [workspace] = yield* tx
      .select({ name: workspaces.name })
      .from(workspaces)
      .where(eq(workspaces.id, member.workspaceId))
      .pipe(Effect.mapError(toDatabaseError));
    if (workspace === undefined) {
      return yield* new NotAWorkspaceMember();
    }
    const inviterName = yield* readUserName(tx, actor.userId);
    const activeEmailSet = yield* loadActiveMemberEmails(tx, member.workspaceId, candidateEmails);
    return {
      actor,
      workspaceName: workspace.name,
      inviterName,
      activeEmailSet,
    };
  });

/** Enforces the per-user hourly cap, inserts email invite rows, and returns their details. */
export const insertEmailInviteRows = (
  tx: Transaction,
  input: {
    readonly workspaceId: string;
    readonly actorUserId: string;
    readonly inviterName: string | null;
    readonly rows: ReadonlyArray<EmailInviteInsertRow>;
  },
) =>
  Effect.gen(function* () {
    if (input.rows.length === 0) return [];
    yield* enforceUserEmailInviteLimit(tx, input.actorUserId, input.rows.length);
    const insertedRows = yield* tx
      .insert(workspaceInvites)
      .values(
        input.rows.map((row) => ({
          workspaceId: input.workspaceId,
          role: row.role,
          codeHash: row.codeHash,
          createdBy: input.actorUserId,
          guestAccessEndsAt: row.guestAccessEndsAt,
          email: row.email,
          ...(row.slackPersonId === undefined ? {} : { slackPersonId: row.slackPersonId }),
        })),
      )
      .returning(inviteRowColumns)
      .pipe(Effect.mapError(toDatabaseError));

    const created: Array<EmailWorkspaceInviteDetails> = [];
    for (const row of insertedRows) {
      if (row.email === null) {
        return yield* Effect.die(new Error("Created an email invite without an email."));
      }
      created.push({ ...row, email: row.email, createdByName: input.inviterName });
    }
    return created;
  });

/**
 * Creates single-use email invites in one transaction for every recipient
 * address not already belonging to an active member of the workspace.
 * Addresses already belonging to active members are returned in
 * `alreadyMembers` without creating invite rows. Also enforces the durable
 * cross-workspace per-user hourly cap ({@link EmailInviteLimitReached}).
 */
export const createWorkspaceEmailInvites = (
  member: WorkspaceMember,
  input: {
    readonly role: GrantableRole;
    readonly guestAccessEndsAt: Date | null;
    readonly recipients: ReadonlyArray<EmailInviteRecipient>;
  },
): Effect.Effect<
  CreatedWorkspaceEmailInvites,
  | NotAWorkspaceMember
  | WorkspaceRoleNotAllowed
  | InvalidGuestAccessEnd
  | EmailInviteLimitReached
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const context = yield* loadWorkspaceEmailInviteContext(
          tx,
          member,
          [{ role: input.role, guestAccessEndsAt: input.guestAccessEndsAt }],
          input.recipients.map((recipient) => recipient.email),
        );

        const alreadyMembers: Array<string> = [];
        const toInsert: Array<EmailInviteInsertRow> = [];
        for (const recipient of input.recipients) {
          if (context.activeEmailSet.has(recipient.email)) {
            alreadyMembers.push(recipient.email);
          } else {
            toInsert.push({
              role: input.role,
              guestAccessEndsAt: input.guestAccessEndsAt,
              email: recipient.email,
              codeHash: recipient.codeHash,
            });
          }
        }

        const created = yield* insertEmailInviteRows(tx, {
          workspaceId: member.workspaceId,
          actorUserId: context.actor.userId,
          inviterName: context.inviterName,
          rows: toInsert,
        });

        return {
          workspaceName: context.workspaceName,
          inviterName: context.inviterName,
          alreadyMembers,
          created,
        };
      }),
    );
  }).pipe(Effect.withSpan("createWorkspaceEmailInvites"));

/** Result of {@link resendWorkspaceInvite}. */
export interface ResentWorkspaceInvite {
  readonly workspaceName: string;
  readonly inviterName: string | null;
  readonly invite: EmailWorkspaceInviteDetails;
}

/**
 * Replaces one live email invite with a fresh single-use 7-day invite for
 * the same recipient, role and optional guest end date, and revokes the old
 * invite in the same transaction so the old link stops working immediately.
 * Locks the invite row before the actor's member row (lock order in
 * `workspaces.ts`). Only someone who may create that invite's role
 * (`canCreateInvite`) may resend it.
 */
export const resendWorkspaceInvite = (
  member: WorkspaceMember,
  input: { readonly inviteId: string; readonly codeHash: string },
): Effect.Effect<
  ResentWorkspaceInvite,
  | NotAWorkspaceMember
  | WorkspaceRoleNotAllowed
  | WorkspaceInviteNotFound
  | EmailInviteLimitReached
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const isUuid = uuidShape.test(input.inviteId);
    const thisInvite = and(
      eq(workspaceInvites.id, input.inviteId),
      eq(workspaceInvites.workspaceId, member.workspaceId),
    );
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        // Invite row first, then actor's member row: the lock order in `workspaces.ts`.
        if (isUuid) {
          yield* tx
            .select({ id: workspaceInvites.id })
            .from(workspaceInvites)
            .where(thisInvite)
            .for("update")
            .pipe(Effect.mapError(toDatabaseError));
        }
        const actor = yield* lockActor(tx, member);
        if (!canManageInvites(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        if (!isUuid) {
          return yield* new WorkspaceInviteNotFound();
        }
        const [existing] = yield* tx
          .select({
            id: workspaceInvites.id,
            role: workspaceInvites.role,
            email: workspaceInvites.email,
            guestAccessEndsAt: workspaceInvites.guestAccessEndsAt,
            slackPersonId: workspaceInvites.slackPersonId,
            workspaceName: workspaces.name,
            isLive: sql<boolean>`${isLiveInvite}`,
          })
          .from(workspaceInvites)
          .innerJoin(workspaces, eq(workspaces.id, workspaceInvites.workspaceId))
          .where(thisInvite)
          .pipe(Effect.mapError(toDatabaseError));
        if (existing === undefined || !existing.isLive || existing.email === null) {
          return yield* new WorkspaceInviteNotFound();
        }
        if (!canCreateInvite(actor.role, existing.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        yield* tx
          .update(workspaceInvites)
          .set({ revokedAt: sql`now()` })
          .where(eq(workspaceInvites.id, existing.id))
          .pipe(Effect.mapError(toDatabaseError));
        const inviterName = yield* readUserName(tx, actor.userId);
        const [created] = yield* insertEmailInviteRows(tx, {
          workspaceId: member.workspaceId,
          actorUserId: actor.userId,
          inviterName,
          rows: [
            {
              role: existing.role,
              codeHash: input.codeHash,
              guestAccessEndsAt: existing.guestAccessEndsAt,
              slackPersonId: existing.slackPersonId,
              email: existing.email,
            },
          ],
        });
        if (created === undefined) {
          return yield* Effect.die(new Error("Resending an invite returned no row."));
        }
        return { workspaceName: existing.workspaceName, inviterName, invite: created };
      }),
    );
  }).pipe(Effect.withSpan("resendWorkspaceInvite"));

/**
 * Swaps one live copyable link of the member's workspace for a fresh one
 * with the same role and guest end date: the old link is revoked and the new
 * one inserted in the same transaction, so there is never a moment with
 * neither or both. `codeHash` is the hash of the new code the caller made
 * and shows once. Email invites (resent instead) and links made for a Slack
 * person are not regenerated; like a link that is no longer live (a guest
 * link past its end date included), they are the one
 * {@link WorkspaceInviteNotFound}, checked before anything is written. Only
 * someone who may create that link's role (`canCreateInvite`) may
 * regenerate it. Locks the invite row before the actor's member row (lock
 * order in `workspaces.ts`).
 */
export const regenerateWorkspaceInvite = (
  member: WorkspaceMember,
  input: { readonly inviteId: string; readonly codeHash: string },
): Effect.Effect<
  WorkspaceInviteDetails,
  NotAWorkspaceMember | WorkspaceRoleNotAllowed | WorkspaceInviteNotFound | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const isUuid = uuidShape.test(input.inviteId);
    const thisInvite = and(
      eq(workspaceInvites.id, input.inviteId),
      eq(workspaceInvites.workspaceId, member.workspaceId),
    );
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        // `isLiveInvite` is read from the row locked here, so a link that
        // expires, is spent or is revoked meanwhile is never regenerated.
        const [existing] = isUuid
          ? yield* tx
              .select({
                id: workspaceInvites.id,
                role: workspaceInvites.role,
                email: workspaceInvites.email,
                guestAccessEndsAt: workspaceInvites.guestAccessEndsAt,
                slackPersonId: workspaceInvites.slackPersonId,
                isLive: sql<boolean>`${isLiveInvite}`,
              })
              .from(workspaceInvites)
              .where(thisInvite)
              .for("update")
              .pipe(Effect.mapError(toDatabaseError))
          : [];
        const actor = yield* lockActor(tx, member);
        if (!canManageInvites(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        if (
          existing === undefined ||
          !existing.isLive ||
          existing.email !== null ||
          existing.slackPersonId !== null
        ) {
          return yield* new WorkspaceInviteNotFound();
        }
        if (!canCreateInvite(actor.role, existing.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        yield* tx
          .update(workspaceInvites)
          .set({ revokedAt: sql`now()` })
          .where(eq(workspaceInvites.id, existing.id))
          .pipe(Effect.mapError(toDatabaseError));
        const [created] = yield* tx
          .insert(workspaceInvites)
          .values({
            workspaceId: member.workspaceId,
            role: existing.role,
            codeHash: input.codeHash,
            createdBy: actor.userId,
            guestAccessEndsAt: existing.guestAccessEndsAt,
          })
          .returning({ id: workspaceInvites.id })
          .pipe(Effect.mapError(toDatabaseError));
        if (created === undefined) {
          return yield* Effect.die(new Error("Regenerating an invite returned no row."));
        }
        const [details] = yield* selectInviteDetails(tx)
          .where(eq(workspaceInvites.id, created.id))
          .pipe(Effect.mapError(toDatabaseError));
        if (details === undefined) {
          return yield* Effect.die(new Error("A new invite vanished inside its own transaction."));
        }
        return details;
      }),
    );
  }).pipe(Effect.withSpan("regenerateWorkspaceInvite"));

/**
 * Revokes freshly created email invite rows whose delivery failed at the mail
 * provider so no phantom live invite row remains. Scoped to the member's
 * workspace and email invite rows only; safe to call even if the actor's role
 * changed while sending.
 */
export const revokeFailedEmailInvites = (
  member: WorkspaceMember,
  inviteIds: ReadonlyArray<string>,
): Effect.Effect<void, DatabaseError, Database> =>
  Effect.gen(function* () {
    const validIds = inviteIds.filter((id) => uuidShape.test(id));
    if (validIds.length === 0) {
      return;
    }
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle
      .update(workspaceInvites)
      .set({ revokedAt: sql`now()` })
      .where(
        and(
          eq(workspaceInvites.workspaceId, member.workspaceId),
          inArray(workspaceInvites.id, validIds),
          isNotNull(workspaceInvites.email),
          isLiveInvite,
        ),
      )
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("revokeFailedEmailInvites"));

/**
 * What a live invite is for: its workspace's name and the role it gives.
 * Needs no sign-in: the code is the capability (see the top of this file).
 * A dead code is {@link InviteNotValid} for everyone.
 */
export const findInviteByCodeHash = (
  codeHash: string,
): Effect.Effect<
  { readonly workspaceName: string; readonly role: GrantableRole },
  InviteNotValid | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [invite] = yield* drizzle
      .select({ workspaceName: workspaces.name, role: workspaceInvites.role })
      .from(workspaceInvites)
      .innerJoin(workspaces, eq(workspaces.id, workspaceInvites.workspaceId))
      .where(and(eq(workspaceInvites.codeHash, codeHash), isLiveInvite))
      .pipe(Effect.mapError(toDatabaseError));
    if (invite === undefined) {
      return yield* new InviteNotValid();
    }
    return invite;
  }).pipe(Effect.withSpan("findInviteByCodeHash"));

/** What `acceptInvite` answers. */
interface AcceptedInvite {
  readonly workspace: WorkspaceOfMember;
  readonly alreadyMember: boolean;
  /** The Slack person a link spent now was made for, whose Members row changes; else `null`. */
  readonly slackPersonId: string | null;
}

/** The answer for a person who is already a member: their row, unchanged. */
const alreadyAMember = (
  workspace: Omit<WorkspaceOfMember, "role">,
  role: WorkspaceRole,
): AcceptedInvite => ({
  workspace: { ...workspace, role },
  alreadyMember: true,
  slackPersonId: null,
});

/**
 * `userId` accepts the invite whose code hashes to `codeHash`, and gets the
 * workspace as they now see it. The code is the capability (see the top of
 * this file).
 *
 * It runs in one transaction that first locks the invite row, in whatever
 * state it is, so two people accepting one link wait for each other and see
 * each other's result. Then it locks the person's own member row (the lock
 * order in `workspaces.ts`) and decides:
 *
 * - A person who is already an active member of the invite's workspace
 *   keeps their row and role and gets `alreadyMember: true`, whether or not
 *   the link is still live, and nothing is spent. They are in that
 *   workspace already, so this tells them nothing new; and a person whose
 *   first answer was lost, or who accepted twice at once, simply succeeds
 *   again.
 * - Anyone else with a dead link gets {@link InviteNotValid}, the same for
 *   every way a link can be dead.
 * - A guest whose end date has passed is not a member: a live invite
 *   replaces their row, with the new role, end date and joining date, and
 *   deletes their old channel rows, so the new invite is a fresh start and
 *   the channels they were in do not silently come back.
 * - Anyone else gets a new row with the invite's role (and a guest link's
 *   end date).
 *
 * An owner, admin or member who joins is added to "general" in the same
 * transaction (`isAlwaysInGeneral`); a guest is in no channel until an
 * owner or admin adds them. Everyone who joins gets their notes, and the
 * conversations they had before they left, back
 * (`restoreConversations`), in the same transaction, also a guest whose
 * old channels were deleted above: a conversation is not a channel someone
 * added them to, and its people are fixed.
 *
 * A single-use link (`isSingleUseInvite`: an admin or guest link, or one
 * made for a Slack person) is marked used in the same transaction as the
 * row it wrote, so it lets in exactly one person.
 */
export const acceptInvite = (input: {
  readonly codeHash: string;
  readonly userId: string;
}): Effect.Effect<AcceptedInvite, InviteNotValid | DatabaseError, Database> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const [locked] = yield* tx
          .select({ id: workspaceInvites.id })
          .from(workspaceInvites)
          .where(eq(workspaceInvites.codeHash, input.codeHash))
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        if (locked === undefined) {
          return yield* new InviteNotValid();
        }
        // Read after taking the lock, in a statement of its own, so a link
        // that another transaction spent or revoked while this one waited
        // reads as dead.
        const [invite] = yield* tx
          .select({
            workspaceId: workspaceInvites.workspaceId,
            workspaceName: workspaces.name,
            linkPreviews: workspaces.linkPreviews,
            messageRetention: workspaces.messageRetention,
            publicDocLinksEnabled: workspaces.publicDocLinksEnabled,
            iconVersion: iconVersionOf,
            role: workspaceInvites.role,
            guestAccessEndsAt: workspaceInvites.guestAccessEndsAt,
            slackPersonId: workspaceInvites.slackPersonId,
            email: workspaceInvites.email,
            isLive: sql<boolean>`${isLiveInvite}`,
          })
          .from(workspaceInvites)
          .innerJoin(workspaces, eq(workspaces.id, workspaceInvites.workspaceId))
          .where(eq(workspaceInvites.id, locked.id))
          .pipe(Effect.mapError(toDatabaseError));
        if (invite === undefined) {
          // The invite's foreign key deletes it with its workspace.
          return yield* new InviteNotValid();
        }
        const workspace = {
          id: invite.workspaceId,
          name: invite.workspaceName,
          linkPreviews: invite.linkPreviews,
          messageRetention: invite.messageRetention ?? retentionForever,
          publicDocLinksEnabled: invite.publicDocLinksEnabled,
          iconVersion: invite.iconVersion,
        };

        const [existing] = yield* lockMemberRows(tx, invite.workspaceId, [input.userId]);
        if (existing?.isActive === true) {
          return alreadyAMember(workspace, existing.role);
        }
        if (!invite.isLive) {
          return yield* new InviteNotValid();
        }

        const newRow = {
          role: invite.role,
          accessEndsAt: invite.guestAccessEndsAt,
        };
        if (existing === undefined) {
          const inserted = yield* (
            tx
              .insert(workspaceMembers)
              .values({ workspaceId: invite.workspaceId, userId: input.userId, ...newRow })
              // The lock above is on this invite only. The same person
              // accepting a second link to the same workspace at the same
              // moment can insert their row first; this insert then waits for
              // it and writes nothing.
              .onConflictDoNothing()
              .returning({ role: workspaceMembers.role })
              .pipe(Effect.mapError(toDatabaseError))
          );
          if (inserted.length === 0) {
            const [row] = yield* lockMemberRows(tx, invite.workspaceId, [input.userId]);
            if (row === undefined) {
              return yield* Effect.die(new Error("A conflicting member row was not found."));
            }
            return alreadyAMember(workspace, row.role);
          }
        } else {
          // A guest whose end date has passed: the invite replaces the row,
          // and their old channels go with it. Their member row is locked
          // above, so these deletes keep the lock order in `workspaces.ts`.
          yield* tx
            .delete(channelMembers)
            .where(
              and(
                eq(channelMembers.workspaceId, invite.workspaceId),
                eq(channelMembers.userId, input.userId),
              ),
            )
            .pipe(Effect.mapError(toDatabaseError));
          yield* tx
            .update(workspaceMembers)
            .set({ ...newRow, createdAt: sql`now()` })
            .where(
              and(
                eq(workspaceMembers.workspaceId, invite.workspaceId),
                eq(workspaceMembers.userId, input.userId),
              ),
            )
            .pipe(Effect.mapError(toDatabaseError));
        }

        if (isAlwaysInGeneral(invite.role)) {
          yield* addToGeneralChannel(tx, invite.workspaceId, input.userId);
        }
        yield* restoreConversations(tx, invite.workspaceId, input.userId);
        // They had no active row: a Slack match to them is one that ended
        // with their access (or a rematch's race with their removal), and
        // must not come back with them (`endSlackMatchesOf`). Last, so the
        // write holds no Slack row while it waits for a channel.
        yield* endSlackMatchesOf(tx, invite.workspaceId, input.userId);

        if (isSingleUseInvite(invite.role, invite.slackPersonId !== null, invite.email !== null)) {
          yield* tx
            .update(workspaceInvites)
            .set({ usedAt: sql`now()` })
            .where(eq(workspaceInvites.id, locked.id))
            .pipe(Effect.mapError(toDatabaseError));
        }

        return {
          workspace: { ...workspace, role: invite.role },
          alreadyMember: false,
          slackPersonId: invite.slackPersonId,
        };
      }),
    );
  }).pipe(Effect.withSpan("acceptInvite"));
