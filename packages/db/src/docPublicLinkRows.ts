import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import { type Transaction, toDatabaseError } from "./Database.ts";
import { docPublicLinks } from "./schema.ts";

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
