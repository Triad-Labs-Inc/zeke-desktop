import type { ChannelAccess, DocAccess, WorkspaceMember } from "@zeke/db";
import { Effect } from "effect";
import { DocRooms, docRoomsAtOnce } from "./DocRooms.ts";
import { Docs } from "./Docs.ts";

/**
 * What a write that changes who has a doc tells the docs' rooms, so an
 * open doc narrows or closes at once rather than at its next check
 * (`docCheckDeadlineSeconds`). Everything runs after the answer, in
 * `DocRooms.inBackground`: it never fails the write, and what it misses
 * the check deadline catches. Each role is read again from Postgres after
 * the write; the room never decides access itself.
 *
 * A sign-out tells no doc room: finding the docs a session has open would
 * mean asking every room. The app closes its own docs when it signs out,
 * and any other connection of the session closes at its check deadline.
 */

/** After the access list of `access`'s doc changed: the roles of `userIds` now. */
export const tellDocAccessChanged = (access: DocAccess, userIds: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (userIds.length === 0) {
      return;
    }
    const docs = yield* Docs;
    const docRooms = yield* DocRooms;
    yield* docRooms.inBackground(
      Effect.gen(function* () {
        const roles = yield* docs.rolesOf(access, userIds);
        yield* docRooms.accessChanged(access.docId, roles);
      }),
    );
  });

/**
 * After a write raised the stored format of `access`'s doc (its first image
 * or link preview): awaits the room's format update before answering so
 * connected apps of an older format receive the new `Hello` and switch to
 * read-only before the uploader inserts the v2 block into Yjs (older
 * `@tiptap/y-tiptap` clients would otherwise delete unknown nodes).
 * `formatVersionChanged` is already timeout-bounded and never fails the write.
 */
export const tellDocFormatRaised = (
  access: DocAccess,
  raised: { readonly formatVersion: number; readonly formatVersionUpgraded: boolean },
) =>
  Effect.gen(function* () {
    if (!raised.formatVersionUpgraded) {
      return;
    }
    const docRooms = yield* DocRooms;
    yield* docRooms.formatVersionChanged({
      workspaceId: access.workspaceId,
      docId: access.docId,
      formatVersion: raised.formatVersion,
    });
  });

/** After docs were deleted (one, or a workspace's): their rooms close and forget them. */
export const tellDocsDeleted = (docIds: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (docIds.length === 0) {
      return;
    }
    const docRooms = yield* DocRooms;
    yield* docRooms.inBackground(
      Effect.forEach(docIds, (docId) => docRooms.docDeleted(docId), {
        concurrency: docRoomsAtOnce,
        discard: true,
      }),
    );
  });

/**
 * The docs `userId` has in `member`'s workspace, read before a write that
 * may take them away (afterwards their entries and channels are gone).
 * A failed read is logged and reads as none: the write goes on.
 */
export const docIdsBeforeChange = (member: WorkspaceMember, userId: string) =>
  Effect.gen(function* () {
    return yield* (yield* Docs).docIdsOf(member, userId);
  }).pipe(
    Effect.catchTag("WorkspacesUnavailable", () =>
      Effect.logWarning("Reading a person's docs before a change failed.").pipe(
        Effect.as<ReadonlyArray<string>>([]),
      ),
    ),
  );

/** Reads `userId`'s role now on each of `docIds` and tells each doc's room. */
const tellRolesOnDocs = (
  services: { readonly docs: Docs["Service"]; readonly docRooms: DocRooms["Service"] },
  scope: WorkspaceMember | ChannelAccess,
  userId: string,
  docIds: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    if (docIds.length === 0) {
      return;
    }
    const { readAtMicros, roles } = yield* services.docs.rolesOnDocs(scope, userId, docIds);
    yield* Effect.forEach(
      roles,
      ({ docId, role }) =>
        services.docRooms.accessChanged(docId, { readAtMicros, roles: [{ userId, role }] }),
      { concurrency: docRoomsAtOnce, discard: true },
    );
  });

/** After a write: `userId`'s role now on each of `docIds`, told to each doc's room. */
export const tellDocRolesOfUser = (
  scope: WorkspaceMember | ChannelAccess,
  userId: string,
  docIds: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    if (docIds.length === 0) {
      return;
    }
    const services = { docs: yield* Docs, docRooms: yield* DocRooms };
    yield* services.docRooms.inBackground(tellRolesOnDocs(services, scope, userId, docIds));
  });

/**
 * After `userId` left the channel `access` names, or was removed from it:
 * their role now on each doc shared with it.
 */
export const tellChannelDocsChanged = (access: ChannelAccess, userId: string) =>
  Effect.gen(function* () {
    const services = { docs: yield* Docs, docRooms: yield* DocRooms };
    yield* services.docRooms.inBackground(
      Effect.gen(function* () {
        const docIds = yield* services.docs.docIdsSharedWith(access);
        yield* tellRolesOnDocs(services, access, userId, docIds);
      }),
    );
  });
