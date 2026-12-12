import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { Database, type DatabaseError, drizzleOf, toDatabaseError } from "./Database.ts";
import type { DocAccess } from "./docs.ts";
import { InboxItemNotFound } from "./inboxReads.ts";
import { docPublicLinks, docs, users, workspaceMembers } from "./schema.ts";
import { activeMember, type WorkspaceMember } from "./workspaces.ts";

/**
 * The Inbox's doc public link items (`inbox.ts`, `inboxBranches.ts`):
 * what one shows, and marking it read. Only the doc's owner has one, for
 * a link someone else turned on, and only while it is on
 * (`docPublicLinks.ts`).
 */

/**
 * What a doc public link item of the page (`page`) shows, as `link_item`:
 * its doc and who turned the link on. `null` columns on any other kind of
 * item.
 */
export const docPublicLinkItemJoin = (member: WorkspaceMember) => sql`left join lateral (
    select linked_doc.id as link_doc_id, linked_doc.title as link_doc_title,
      link_by.id as link_by_id, link_by.name as link_by_name, link_by.image as link_by_image
    from ${docPublicLinks} as link
    join ${docs} as linked_doc
      on linked_doc.id = link.doc_id and linked_doc.workspace_id = link.workspace_id
    join ${users} as link_by on link_by.id = link.enabled_by_user_id
    where page.kind = 'doc_public_link' and link.doc_id = page.id
      and link.workspace_id = ${member.workspaceId}::uuid
  ) as link_item on true`;

/**
 * Marks the Inbox item of the doc's public link read for its owner, up to
 * now (the link's `enabled_at` at least). Anyone but the owner, a link
 * that is off, and one the owner turned on themselves all fail with the
 * one {@link InboxItemNotFound}. Writes
 * only the link's `owner_read_at`, in one statement that re-checks the
 * owner's member row is still active; marking twice keeps the later time.
 */
export const markDocPublicLinkInboxItemRead = (
  access: DocAccess,
): Effect.Effect<{ readonly docId: string }, InboxItemNotFound | DatabaseError, Database> =>
  Effect.gen(function* () {
    if (!access.isOwner) {
      return yield* new InboxItemNotFound();
    }
    const drizzle = drizzleOf(yield* Database);
    const [row] = yield* drizzle
      .execute<{ readonly doc_id: string }>(
        sql`update ${docPublicLinks}
          set owner_read_at = greatest(coalesce(${docPublicLinks.ownerReadAt}, ${docPublicLinks.enabledAt}), now())
          from ${docs}
          where ${docPublicLinks.docId} = ${access.docId}::uuid
            and ${docPublicLinks.workspaceId} = ${access.workspaceId}::uuid
            and ${docs.id} = ${docPublicLinks.docId}
            and ${docs.workspaceId} = ${docPublicLinks.workspaceId}
            and ${docs.ownerId} = ${access.userId}
            and ${docPublicLinks.enabledByUserId} <> ${access.userId}
            and exists (
              select 1 from ${workspaceMembers}
              where ${workspaceMembers.workspaceId} = ${access.workspaceId}::uuid
                and ${workspaceMembers.userId} = ${access.userId}
                and ${activeMember}
            )
          returning ${docPublicLinks.docId} as doc_id`,
        "objects",
      )
      .pipe(Effect.mapError(toDatabaseError));
    if (row === undefined) {
      return yield* new InboxItemNotFound();
    }
    return { docId: row.doc_id };
  }).pipe(Effect.withSpan("markDocPublicLinkInboxItemRead"));
