import {
  canEditWithDocRole,
  type DocBlockKind,
  isValidDocPublicLinkToken,
} from "@zeke/shared/docRules";
import { and, asc, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import {
  Database,
  type DatabaseError,
  drizzleOf,
  inTransaction,
  toDatabaseError,
} from "./Database.ts";
import { deletePublicLinkLocked } from "./docPublicLinkRows.ts";
import { type DocDetails, readAudience, readDetails } from "./docReads.ts";
import { type DocAccess, DocRoleNotAllowed, docVanished, lockDoc, NoDocAccess } from "./docs.ts";
import { docBlocks, docPublicLinks, docs } from "./schema.ts";
import type { NotAWorkspaceMember } from "./workspaces.ts";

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
 */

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
 * their role says inside the write. Turning on a link that is on keeps its
 * token; turning on one that is off makes a new token.
 */
export const setDocPublicLink = (
  access: DocAccess,
  enabled: boolean,
): Effect.Effect<
  DocPublicLinkChanged,
  DocRoleNotAllowed | NoDocAccess | NotAWorkspaceMember | DatabaseError,
  Database
> =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* inTransaction(drizzle, (tx) =>
      Effect.gen(function* () {
        const locked = yield* lockDoc(tx, access.workspaceId, access.userId, access.docId);
        if (locked.doc.kind !== "access") {
          return yield* new NoDocAccess();
        }
        if (!canEditWithDocRole(locked.doc.access.docRole)) {
          return yield* new DocRoleNotAllowed();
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

/** The doc whose public link `token` is, joined by the link's token only. */
const publicDocQuery = (token: string) =>
  sql`select ${docs.id} as doc_id, ${docs.title} as title, ${docs.formatVersion} as format_version,
      ${docs.editedAt} as edited_at, ${docs.updatedAt} as updated_at
    from ${docPublicLinks}
    join ${docs} on ${docs.id} = ${docPublicLinks.docId} and ${docs.workspaceId} = ${docPublicLinks.workspaceId}
    where ${docPublicLinks.token} = ${token}`;

/**
 * The doc whose public link is `token`, as its public page shows it, or
 * `null` for a token of no link (never one, turned off, its doc deleted).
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
      .innerJoin(
        docBlocks,
        and(
          eq(docBlocks.docId, docPublicLinks.docId),
          eq(docBlocks.workspaceId, docPublicLinks.workspaceId),
        ),
      )
      .where(eq(docPublicLinks.token, token))
      .orderBy(asc(docBlocks.position))
      .pipe(Effect.mapError(toDatabaseError));
  }).pipe(Effect.withSpan("readPublicDocBlocksByToken"));
