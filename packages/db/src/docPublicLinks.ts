import {
  canEditWithDocRole,
  canHaveDocAccessList,
  type DocBlockKind,
  isValidDocPublicLinkToken,
} from "@zeke/shared/docRules";
import { canManagePublicDocLinks } from "@zeke/shared/workspacePermissions";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  type Transaction,
  toDatabaseError,
} from "./Database.ts";
import { deletePublicLinkLocked, docOfPublicLink, isLivePublicLink } from "./docPublicLinkRows.ts";
import { type DocDetails, readAudience, readAudienceOfDocs, readDetails } from "./docReads.ts";
import {
  type DocAccess,
  DocNotShareable,
  DocRoleNotAllowed,
  docVanished,
  lockDoc,
  NoDocAccess,
} from "./docs.ts";
import { docBlocks, docPublicLinks, docs, users, workspaceMembers, workspaces } from "./schema.ts";
import {
  activeMember,
  lockActor,
  lockMemberRows,
  NotAWorkspaceMember,
  uuidShape,
  type WorkspaceMember,
  WorkspaceRoleNotAllowed,
} from "./workspaces.ts";

/**
 * A doc's public link: anyone with its address reads the doc's latest
 * text at `/p/<token>`, signed in or not. The token is the capability, as
 * an invite code is (`index.ts`): {@link readPublicDocByToken} and
 * {@link readPublicDocBlocksByToken} take nothing else, and answer only
 * what the public page shows (never the owner, the workspace, the access
 * list or the comments).
 *
 * Its owner and editors turn it on and off ({@link setDocPublicLink}),
 * under the lock of the doc's row. Turning it on makes a new token every
 * time, so an address that was turned off never works again. "Move to
 * Private" and deleting the doc remove it too (`docSharing.ts`,
 * `docs.ts`).
 *
 * When someone other than the owner turns it on, the owner's Inbox shows
 * it (`inboxBranches.ts`) until the link is off; it is read once the owner
 * marks it read (`markDocPublicLinkInboxItemRead` in
 * `inboxDocPublicLinks.ts`) or "Mark all as read" comes at or after
 * `enabled_at`.
 *
 * The workspace's owner and admins (`canManagePublicDocLinks`) see every
 * doc with a link on, by title only ({@link listWorkspacePublicDocLinks}),
 * turn one off without having the doc ({@link revokeWorkspacePublicDocLink}),
 * and turn public links off for the whole workspace
 * ({@link setWorkspacePublicDocLinks}), which deletes every link at once.
 * While it is off, no link can be turned on and no token reads a doc; on
 * again, the old addresses stay dead.
 *
 * Turning a link on locks, in the lock order at `lockMemberRows`, the
 * actor's member row, then the `workspaces` row `FOR SHARE`, then the
 * doc's row; the workspace switch locks the actor's member row, then the
 * `workspaces` row `FOR NO KEY UPDATE` (which conflicts with `FOR SHARE`
 * but not with the `FOR KEY SHARE` of foreign key checks, so inserts
 * elsewhere in the workspace never wait on it), and deletes links without
 * locking docs.
 * So a link is never turned on after the switch went off, and the two
 * never wait on each other the other way round.
 */

/** The workspace turned public links off ({@link setWorkspacePublicDocLinks}). */
export class PublicDocLinksDisabled extends Schema.TaggedError<
  PublicDocLinksDisabled,
  { readonly brand: unique symbol }
>()("PublicDocLinksDisabled", {}) {}

/**
 * No doc of the workspace has a link with this id: the one answer for a
 * doc with no link, a doc the actor cannot see and no doc at all.
 */
export class PublicDocLinkNotFound extends Schema.TaggedError<
  PublicDocLinkNotFound,
  { readonly brand: unique symbol }
>()("PublicDocLinkNotFound", {}) {}

/** One doc with its link on, as Settings lists it: never its text or token. */
export interface WorkspacePublicDocLinkRow {
  readonly docId: string;
  readonly title: string;
  readonly enabledByUserId: string;
  readonly enabledByName: string;
  readonly enabledAt: Date;
}

/** Whether the workspace allows public links, and every doc with one on. */
export interface WorkspacePublicDocLinksRead {
  readonly enabled: boolean;
  readonly links: ReadonlyArray<WorkspacePublicDocLinkRow>;
}

/** What {@link setWorkspacePublicDocLinks} answers. */
export interface WorkspacePublicDocLinksSet {
  readonly read: WorkspacePublicDocLinksRead;
  /** Whether the switch moved. */
  readonly changed: boolean;
  /** How many links turning it off deleted. */
  readonly revokedCount: number;
  /** Everyone who has a doc whose link went, whose list shows whether it has one. */
  readonly affectedDocAudienceUserIds: ReadonlyArray<string>;
  /** The owners whose Inbox lost an item: a link someone else had turned on. */
  readonly affectedOwnerInboxUserIds: ReadonlyArray<string>;
}

/** What {@link revokeWorkspacePublicDocLink} answers. */
export interface WorkspacePublicDocLinkRevoked {
  readonly read: WorkspacePublicDocLinksRead;
  readonly ownerId: string;
  /** Whether the owner's Inbox lost an item: someone else had turned the link on. */
  readonly ownerInboxChanged: boolean;
  /** Everyone who has the doc, whose list shows whether it has a link. */
  readonly affectedUserIds: ReadonlyArray<string>;
}

/** What {@link setDocPublicLink} answers. */
export interface DocPublicLinkChanged {
  /** The doc as the person now sees it, with its link. */
  readonly doc: DocDetails;
  /** Whether the link was turned on or off by this call (`false` when it already was). */
  readonly changed: boolean;
  readonly ownerId: string;
  /** Whether the owner's Inbox changed: a link someone else turned on appeared or went. */
  readonly notifyOwner: boolean;
  /** Everyone who has the doc now, whose list shows whether it has a link. */
  readonly affectedUserIds: ReadonlyArray<string>;
}

/** The part of a doc its public page shows. */
export interface PublicDoc {
  readonly docId: string;
  readonly title: string;
  readonly formatVersion: number;
  readonly editedAt: Date;
  readonly updatedAt: Date;
}

/** One row of a doc's readable copy, as the public page's fallback shows it. */
export interface PublicDocBlockRow {
  readonly kind: DocBlockKind;
  readonly text: string;
}

/** 16 random bytes as base64url with no padding: 22 characters, 128 bits. */
export const newDocPublicLinkToken = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
};

/**
 * Turns the doc's public link on (`enabled`) or off. Its owner and editors
 * may; a commenter or viewer fails with {@link DocRoleNotAllowed}, as
 * their role says inside the write. Turning one on for a doc that may not
 * have one (`canHaveDocAccessList`) fails with {@link DocNotShareable}.
 * Turning on a link that is on keeps its
 * token; turning on one that is off makes a new token. Turning one on
 * while the workspace has public links off fails with
 * {@link PublicDocLinksDisabled}.
 */
export const setDocPublicLink = (
  access: DocAccess,
  enabled: boolean,
): Effect.Effect<
  DocPublicLinkChanged,
  | DocRoleNotAllowed
  | DocNotShareable
  | NoDocAccess
  | NotAWorkspaceMember
  | PublicDocLinksDisabled
  | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        // Turning one on holds the workspace's switch (the lock order at
        // the top of this file); `lockDoc` then finds the member row held.
        let allowed = true;
        if (enabled) {
          yield* lockMemberRows(tx, access.workspaceId, [access.userId]);
          allowed = yield* shareLockSwitch(tx, access.workspaceId);
        }
        const locked = yield* lockDoc(tx, access.workspaceId, access.userId, access.docId);
        if (locked.doc.kind !== "access") {
          return yield* new NoDocAccess();
        }
        if (!canEditWithDocRole(locked.doc.access.docRole)) {
          return yield* new DocRoleNotAllowed();
        }
        if (enabled && !canHaveDocAccessList(locked.doc.doc)) {
          return yield* new DocNotShareable();
        }
        if (!allowed) {
          return yield* new PublicDocLinksDisabled();
        }
        const ownerId = locked.doc.doc.ownerId;
        let changed: boolean;
        let notifyOwner: boolean;
        if (enabled) {
          const [inserted] = yield* tx
            .insert(docPublicLinks)
            .values({
              docId: access.docId,
              workspaceId: access.workspaceId,
              token: newDocPublicLinkToken(),
              enabledByUserId: access.userId,
              // The clock under the doc's lock, not the transaction's
              // start, so a "Mark all as read" that came before it never
              // covers it.
              enabledAt: sql`clock_timestamp()`,
            })
            .onConflictDoNothing({ target: docPublicLinks.docId })
            .returning({ docId: docPublicLinks.docId })
            .pipe(Effect.mapError(toDatabaseError));
          changed = inserted !== undefined;
          notifyOwner = changed && ownerId !== access.userId;
        } else {
          const removed = yield* deletePublicLinkLocked(
            tx,
            access.workspaceId,
            access.docId,
            ownerId,
          );
          changed = removed.deleted;
          notifyOwner = removed.ownerInboxChanged;
        }
        const doc = yield* readDetails(tx, access.workspaceId, access.userId, access.docId);
        return {
          doc: doc ?? (yield* docVanished),
          changed,
          ownerId,
          notifyOwner,
          affectedUserIds: yield* readAudience(tx, access.workspaceId, access.docId),
        };
      }),
    );
  }).pipe(Effect.withSpan("setDocPublicLink"));

/**
 * Whether the workspace allows public links, read under a share lock of
 * its row, so its switch cannot move until this transaction ends. `false`
 * for a workspace that is gone.
 */
const shareLockSwitch = (tx: Transaction, workspaceId: string) =>
  Effect.gen(function* () {
    const [row] = yield* tx
      .select({ enabled: workspaces.publicDocLinksEnabled })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId))
      .for("share")
      .pipe(Effect.mapError(toDatabaseError));
    return row?.enabled ?? false;
  });

/**
 * The workspace's docs with a link on, most recently turned on first, by
 * title, who turned it on and when: never a doc's text or a link's token.
 */
const readWorkspaceLinks = (db: Transaction, workspaceId: string) =>
  db
    .select({
      docId: docPublicLinks.docId,
      title: docs.title,
      enabledByUserId: docPublicLinks.enabledByUserId,
      enabledByName: users.name,
      enabledAt: docPublicLinks.enabledAt,
    })
    .from(docPublicLinks)
    .innerJoin(
      docs,
      and(eq(docs.id, docPublicLinks.docId), eq(docs.workspaceId, docPublicLinks.workspaceId)),
    )
    .innerJoin(users, eq(users.id, docPublicLinks.enabledByUserId))
    .where(eq(docPublicLinks.workspaceId, workspaceId))
    .orderBy(desc(docPublicLinks.enabledAt), asc(docPublicLinks.docId))
    .pipe(Effect.mapError(toDatabaseError));

/** The workspace's switch and its links, inside `tx`. */
const readWorkspaceLinksState = (tx: Transaction, workspaceId: string) =>
  Effect.gen(function* () {
    const [row] = yield* tx
      .select({ enabled: workspaces.publicDocLinksEnabled })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId))
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return yield* new NotAWorkspaceMember();
    }
    const links: WorkspacePublicDocLinksRead = {
      enabled: row.enabled,
      links: yield* readWorkspaceLinks(tx, workspaceId),
    };
    return links;
  });

/**
 * The workspace's public links, for its owner and admins
 * (`canManagePublicDocLinks`, asked of their active member row read
 * again), else {@link WorkspaceRoleNotAllowed}.
 */
export const listWorkspacePublicDocLinks = (
  member: WorkspaceMember,
): Effect.Effect<
  WorkspacePublicDocLinksRead,
  WorkspaceRoleNotAllowed | NotAWorkspaceMember | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    if (!canManagePublicDocLinks(member.role)) {
      return yield* new WorkspaceRoleNotAllowed();
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const [actor] = yield* tx
          .select({ role: workspaceMembers.role })
          .from(workspaceMembers)
          .where(
            and(
              eq(workspaceMembers.workspaceId, member.workspaceId),
              eq(workspaceMembers.userId, member.userId),
              activeMember,
            ),
          )
          .pipe(Effect.mapError(toDatabaseError));
        if (actor === undefined) {
          return yield* new NotAWorkspaceMember();
        }
        if (!canManagePublicDocLinks(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        return yield* readWorkspaceLinksState(tx, member.workspaceId);
      }),
    );
  }).pipe(Effect.withSpan("listWorkspacePublicDocLinks"));

/**
 * Turns public links on or off for the member's workspace, for its owner
 * and admins (`canManagePublicDocLinks`, asked of the actor's row locked
 * and read again), else {@link WorkspaceRoleNotAllowed}. Off deletes
 * every link in the same write, so every address stops working at once
 * and turning links on again never brings one back.
 */
export const setWorkspacePublicDocLinks = (
  member: WorkspaceMember,
  enabled: boolean,
): Effect.Effect<
  WorkspacePublicDocLinksSet,
  WorkspaceRoleNotAllowed | NotAWorkspaceMember | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const actor = yield* lockActor(tx, member);
        if (!canManagePublicDocLinks(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        const [before] = yield* tx
          .select({ enabled: workspaces.publicDocLinksEnabled })
          .from(workspaces)
          .where(eq(workspaces.id, member.workspaceId))
          .for("no key update")
          .pipe(Effect.mapError(toDatabaseError));
        if (before === undefined) {
          // The actor's row was locked, and a member row exists only with its workspace.
          return yield* Effect.die(new Error("A workspace vanished while setting its links."));
        }
        const changed = before.enabled !== enabled;
        if (changed) {
          yield* tx
            .update(workspaces)
            .set({ publicDocLinksEnabled: enabled })
            .where(eq(workspaces.id, member.workspaceId))
            .pipe(Effect.mapError(toDatabaseError));
        }
        let deleted: ReadonlyArray<{
          readonly doc_id: string;
          readonly owner_inbox: string | null;
        }> = [];
        if (!enabled) {
          // The `workspaces` row's lock keeps any link from being turned on
          // meanwhile (`setDocPublicLink` takes it `FOR SHARE`).
          deleted = yield* tx
            .execute<{ readonly doc_id: string; readonly owner_inbox: string | null }>(
              sql`delete from ${docPublicLinks} as link
                using ${docs} as doc
                where link.workspace_id = ${member.workspaceId}::uuid
                  and doc.id = link.doc_id and doc.workspace_id = link.workspace_id
                returning link.doc_id,
                  case when link.enabled_by_user_id <> doc.owner_id then doc.owner_id end as owner_inbox`,
              "objects",
            )
            .pipe(Effect.mapError(toDatabaseError));
        }
        const docIds = deleted.map((link) => link.doc_id);
        const owners = new Set<string>();
        for (const link of deleted) {
          if (link.owner_inbox !== null) {
            owners.add(link.owner_inbox);
          }
        }
        return {
          read: yield* readWorkspaceLinksState(tx, member.workspaceId),
          changed,
          revokedCount: deleted.length,
          affectedDocAudienceUserIds: yield* readAudienceOfDocs(tx, member.workspaceId, docIds),
          affectedOwnerInboxUserIds: [...owners].toSorted(),
        };
      }),
    );
  }).pipe(Effect.withSpan("setWorkspacePublicDocLinks"));

/**
 * Turns one doc's public link off, for the workspace's owner and admins
 * (`canManagePublicDocLinks`, asked of the actor's row locked and read
 * again), else {@link WorkspaceRoleNotAllowed}. It needs no `DocAccess`:
 * they turn off a link on a doc they cannot read, and never read it.
 * A doc with no link, and an id of no doc, fail alike with
 * {@link PublicDocLinkNotFound}.
 */
export const revokeWorkspacePublicDocLink = (
  member: WorkspaceMember,
  docId: string,
): Effect.Effect<
  WorkspacePublicDocLinkRevoked,
  PublicDocLinkNotFound | WorkspaceRoleNotAllowed | NotAWorkspaceMember | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const actor = yield* lockActor(tx, member);
        if (!canManagePublicDocLinks(actor.role)) {
          return yield* new WorkspaceRoleNotAllowed();
        }
        if (!uuidShape.test(docId)) {
          return yield* new PublicDocLinkNotFound();
        }
        // The doc's row, as every change of its link holds it.
        const [doc] = yield* tx
          .select({ ownerId: docs.ownerId })
          .from(docs)
          .where(and(eq(docs.workspaceId, member.workspaceId), eq(docs.id, docId)))
          .for("update")
          .pipe(Effect.mapError(toDatabaseError));
        if (doc === undefined) {
          return yield* new PublicDocLinkNotFound();
        }
        const removed = yield* deletePublicLinkLocked(tx, member.workspaceId, docId, doc.ownerId);
        if (!removed.deleted) {
          return yield* new PublicDocLinkNotFound();
        }
        return {
          read: yield* readWorkspaceLinksState(tx, member.workspaceId),
          ownerId: doc.ownerId,
          ownerInboxChanged: removed.ownerInboxChanged,
          affectedUserIds: yield* readAudience(tx, member.workspaceId, docId),
        };
      }),
    );
  }).pipe(Effect.withSpan("revokeWorkspacePublicDocLink"));

/**
 * The doc whose public link `token` is, joined by the link's token only,
 * while its workspace allows public links.
 */
const publicDocQuery = (token: string) =>
  sql`select ${docs.id} as doc_id, ${docs.title} as title, ${docs.formatVersion} as format_version,
      ${docs.editedAt} as edited_at, ${docs.updatedAt} as updated_at
    from ${docPublicLinks}
    join ${docs} on ${docOfPublicLink}
    join ${workspaces} on ${workspaces.id} = ${docPublicLinks.workspaceId}
    where ${isLivePublicLink(token)}`;

/**
 * The doc whose public link is `token`, as its public page shows it, or
 * `null` for a token of no link (never one, turned off, its doc deleted,
 * its workspace's public links off).
 * A token not of `isValidDocPublicLinkToken`'s form is never sent to
 * Postgres. Signed in or not: the token is the capability.
 */
export const readPublicDocByToken = (
  token: string,
): Effect.Effect<PublicDoc | null, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!isValidDocPublicLinkToken(token)) {
      return null;
    }
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .execute<{
        readonly doc_id: string;
        readonly title: string;
        readonly format_version: number;
        readonly edited_at: string | Date;
        readonly updated_at: string | Date;
      }>(publicDocQuery(token), "objects")
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return null;
    }
    return {
      docId: row.doc_id,
      title: row.title,
      formatVersion: row.format_version,
      editedAt: new Date(row.edited_at),
      updatedAt: new Date(row.updated_at),
    };
  }).pipe(Effect.withSpan("readPublicDocByToken"));

/**
 * The readable copy of the doc whose public link is `token`, in document
 * order: for a public page whose doc's room holds no editing copy yet.
 * Empty for a token of no link.
 */
export const readPublicDocBlocksByToken = (
  token: string,
): Effect.Effect<ReadonlyArray<PublicDocBlockRow>, DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!isValidDocPublicLinkToken(token)) {
      return [];
    }
    const drizzle = drizzleOf(yield* Database);
    return yield* drizzle
      .select({ kind: docBlocks.kind, text: docBlocks.text })
      .from(docPublicLinks)
      .innerJoin(docs, docOfPublicLink)
      .innerJoin(
        docBlocks,
        and(
          eq(docBlocks.docId, docPublicLinks.docId),
          eq(docBlocks.workspaceId, docPublicLinks.workspaceId),
        ),
      )
      .innerJoin(workspaces, eq(workspaces.id, docPublicLinks.workspaceId))
      .where(isLivePublicLink(token))
      .orderBy(asc(docBlocks.position))
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("readPublicDocBlocksByToken"));
