import { and, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { type Transaction, toDatabaseError } from "./Database.ts";
import { docPublicLinks, docs, workspaces } from "./schema.ts";

/**
 * Deletes the doc's public link inside `tx`, which must hold the doc row's
 * lock (`docPublicLinks.ts` says the rules), and answers whether there was
 * one, and whether someone other than `ownerId` had turned it on, so the
 * owner's Inbox lost its item. For turning the link off, "Move to
 * Private" and deleting the doc.
 */
export const deletePublicLinkLocked = (
  tx: Transaction,
  workspaceId: string,
  docId: string,
  ownerId: string,
) =>
  Effect.gen(function* () {
    const [deleted] = yield* tx
      .delete(docPublicLinks)
      .where(and(eq(docPublicLinks.workspaceId, workspaceId), eq(docPublicLinks.docId, docId)))
      .returning({ enabledByUserId: docPublicLinks.enabledByUserId })
      .pipe(Effect.mapError(toDatabaseError));
    return {
      deleted: deleted !== undefined,
      ownerInboxChanged: deleted !== undefined && deleted.enabledByUserId !== ownerId,
    };
  });

/**
 * Whether the outer query's `docs` row may be read by its public link: a
 * prose doc outside a Space. Must stay in sync with `canHaveDocAccessList`
 * in `@zeke/shared/docRules`, which refuses turning a link on for any other.
 */
const isPubliclyLinkableDoc = sql`${docs.spaceId} is null and ${docs.kind} = 'doc'`;

/** Joins `docs` to the outer query's `doc_public_links` row. */
export const docOfPublicLink = sql`${docs.id} = ${docPublicLinks.docId} and ${docs.workspaceId} = ${docPublicLinks.workspaceId}`;

/**
 * Whether the outer query's `doc_public_links` row (joined to its `docs` row
 * by {@link docOfPublicLink} and to its `workspaces` row) is the live link
 * `token`: its workspace allows public links and its doc may have one. Every
 * read by token keeps to it.
 */
export const isLivePublicLink = (token: string) =>
  sql`${docPublicLinks.token} = ${token} and ${workspaces.publicDocLinksEnabled} and ${isPubliclyLinkableDoc}`;
