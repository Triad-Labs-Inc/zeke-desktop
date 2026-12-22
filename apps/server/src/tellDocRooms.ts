import type { ChannelAccess, DocAccess, WorkspaceMember } from "@zeke/db";
import { docMediaFormatVersion } from "@zeke/shared/docRules";
import { Effect } from "effect";
import { Auth } from "./Auth.ts";
import { DocRooms, docRoomsAtOnce } from "./DocRooms.ts";
import { Docs, docRoomsToldPerPerson } from "./Docs.ts";
import { tellDocsChanged, tellSpaceMembershipChanged } from "./tellRooms.ts";

/**
 * What a write that changes who has a doc tells the docs' rooms, so an
 * open doc narrows or closes at once rather than at its next check
 * (`docCheckDeadlineSeconds`). Everything runs after the answer, in
 * `DocRooms.inBackground`: it never fails the write, and what it misses
 * the check deadline catches. Each role is read again from Postgres after
 * the write; the room never decides access itself.
 *
 * Sign-out, session revocation, and session expiry also tell every doc room
 * that session has open (`tellDocRoomsSessionEnded` /
 * `tellDocRoomsSessionsEnded`), using the `(session_id, doc_id)` connections
 * recorded when each live doc WebSocket opened. Notifications run in
 * `DocRooms.inBackground` with per-room timeouts so they never block or fail
 * the request.
 */

/**
 * After the access list of `access`'s doc changed, or it moved into, out
 * of or between Spaces (`moved`): the roles of `userIds` now, and the doc's
 * Space from the same read, so the room tells the right Space's members
 * how many people have it open. A move is read even with nobody named, as
 * it may change no one's role; any other change with nobody named tells
 * nothing.
 */
export const tellDocAccessChanged = (
  access: DocAccess,
  userIds: ReadonlyArray<string>,
  options: { readonly moved?: boolean } = {},
) =>
  Effect.gen(function* () {
    if (userIds.length === 0 && options.moved !== true) {
      return;
    }
    const docs = yield* Docs;
    const docRooms = yield* DocRooms;
    yield* docRooms.inBackground(
      Effect.gen(function* () {
        yield* docRooms.accessChanged(access.docId, yield* docs.rolesOf(access, userIds));
      }),
    );
  });

/**
 * After a write that needs the doc's stored format at `docMediaFormatVersion`
 * or newer (every image upload and link preview resolve): awaits the room's
 * format update before answering, so connected apps of an older format
 * receive the new `Hello` and turn read-only before the uploader inserts
 * the media block into Yjs (an older `@tiptap/y-tiptap` would delete a
 * node it does not know).
 *
 * Told on every such write, not only the one whose transaction raised the
 * format: two uploads can race, the one that raised it still storing its
 * bytes while the other answers first, and that answer must not reach its
 * app before the room knows. The room's raise is a no-op once it is there.
 * `formatVersionChanged` is timeout-bounded and never fails the write.
 */
export const tellDocFormatRaised = (
  access: DocAccess,
  raised: { readonly formatVersion: number },
) =>
  Effect.gen(function* () {
    if (raised.formatVersion < docMediaFormatVersion) {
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
 * After one or more sessions signed out, expired, or were revoked: pops the
 * doc rooms each session had open and tells each room to close those sockets
 * immediately, non-blocking in `DocRooms.inBackground` with per-room timeouts.
 */
export const tellDocRoomsSessionsEnded = (
  sessionIds: ReadonlyArray<string>,
  prefetchedConnections?: ReadonlyArray<{ readonly sessionId: string; readonly docId: string }>,
) =>
  Effect.gen(function* () {
    if (sessionIds.length === 0) {
      return;
    }
    const auth = yield* Auth;
    const docRooms = yield* DocRooms;
    const takeDocIds = auth.takeDocIdsForSessions;
    if (prefetchedConnections === undefined && takeDocIds === undefined) {
      return;
    }
    yield* docRooms.inBackground(
      Effect.gen(function* () {
        const connections =
          prefetchedConnections !== undefined
            ? prefetchedConnections
            : yield* takeDocIds!(sessionIds);
        if (connections.length === 0) {
          return;
        }
        yield* Effect.forEach(
          connections,
          ({ docId, sessionId }) => docRooms.sessionEnded(docId, sessionId),
          { concurrency: docRoomsAtOnce, discard: true },
        );
      }),
    );
  });

/** Convenience wrapper for a single ended session. */
export const tellDocRoomsSessionEnded = (
  sessionId: string,
  prefetchedConnections?: ReadonlyArray<{ readonly sessionId: string; readonly docId: string }>,
) => tellDocRoomsSessionsEnded([sessionId], prefetchedConnections);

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
const tellRolesOfUserOnDocs = (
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
    yield* services.docRooms.inBackground(tellRolesOfUserOnDocs(services, scope, userId, docIds));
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
        yield* tellRolesOfUserOnDocs(services, access, userId, docIds);
      }),
    );
  });

/** What a Space change names: who to tell, whose roles changed, and the Space's documents. */
interface SpaceChange {
  readonly docIds: ReadonlyArray<string>;
  /** Everyone whose view of the Space changed: they hear `DocsChanged` and `SpacesChanged`. */
  readonly affectedUserIds: ReadonlyArray<string>;
  /** Everyone whose role on `docIds` changed: the rooms hear their roles now. */
  readonly changedUserIds: ReadonlyArray<string>;
}

/**
 * Reads the roles of `userIds` on `docIds` now and tells each document's
 * room, with the document's Space from the same read.
 */
const tellRolesOnSpaceDocs = (
  services: { readonly docs: Docs["Service"]; readonly docRooms: DocRooms["Service"] },
  member: WorkspaceMember,
  userIds: ReadonlyArray<string>,
  docIds: ReadonlyArray<string>,
) =>
  userIds.length === 0 || docIds.length === 0
    ? Effect.void
    : services.docs.rolesOfUsersOnDocs(member, userIds, docIds).pipe(
        Effect.flatMap((read) =>
          Effect.forEach(
            read.roles,
            (onDoc) =>
              services.docRooms.accessChanged(onDoc.docId, {
                readAtMicros: read.readAtMicros,
                roles: onDoc.roles,
                ...(onDoc.spaceId === undefined ? {} : { spaceId: onDoc.spaceId }),
              }),
            { concurrency: docRoomsAtOnce, discard: true },
          ),
        ),
      );

/**
 * After a Space write that changes who has its documents (a member added,
 * changed, removed or gone, the Space deleted): `affectedUserIds` hear
 * `DocsChanged` and `SpacesChanged`, and each of `docIds`' rooms the roles now of
 * `changedUserIds`. A member removed from Space A keeps no role there, and
 * someone in the Space a document moved to gets that Space's role, because
 * every role is read again from Postgres (`roleFor`), with each
 * document's Space now (none, once the Space was deleted). At most
 * {@link docRoomsToldPerPerson} rooms, as for a person leaving a workspace;
 * the rooms' check deadline closes the rest.
 */
export const tellSpaceChanged = (member: WorkspaceMember, change: SpaceChange) =>
  Effect.gen(function* () {
    yield* tellDocsChanged(member.workspaceId, change.affectedUserIds);
    yield* tellSpaceMembershipChanged(member, change.affectedUserIds);
    if (change.changedUserIds.length === 0 || change.docIds.length === 0) {
      return;
    }
    const services = { docs: yield* Docs, docRooms: yield* DocRooms };
    yield* services.docRooms.inBackground(
      tellRolesOnSpaceDocs(
        services,
        member,
        change.changedUserIds,
        change.docIds.slice(0, docRoomsToldPerPerson),
      ),
    );
  });

/**
 * After a departure from the workspace (`Members.remove`, `Members.leave`)
 * settled Spaces, each one deleted or given a new editor: one `DocsChanged`
 * for everyone affected, one `SpacesChanged` for them and everyone still in
 * one of the person's Spaces (`spaceMemberUserIds`), then each Space's rooms the roles of that Space's
 * `changedUserIds` only, Space by Space from one shared cap of
 * {@link docRoomsToldPerPerson} rooms however many Spaces the person was in.
 */
export const tellSpacesSettled = (
  member: WorkspaceMember,
  settled: ReadonlyArray<SpaceChange>,
  spaceMemberUserIds: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    const affectedUserIds = [...new Set(settled.flatMap((space) => space.affectedUserIds))];
    yield* tellDocsChanged(member.workspaceId, affectedUserIds);
    // Everyone still in one of the person's Spaces sees a member fewer.
    yield* tellSpaceMembershipChanged(member, [
      ...new Set([...affectedUserIds, ...spaceMemberUserIds]),
    ]);
    const services = { docs: yield* Docs, docRooms: yield* DocRooms };
    let roomsLeft = docRoomsToldPerPerson;
    const told = settled.flatMap((space) => {
      if (space.changedUserIds.length === 0 || roomsLeft === 0) {
        return [];
      }
      const docIds = space.docIds.slice(0, roomsLeft);
      roomsLeft -= docIds.length;
      return docIds.length === 0 ? [] : [{ userIds: space.changedUserIds, docIds }];
    });
    if (told.length === 0) {
      return;
    }
    yield* services.docRooms.inBackground(
      Effect.forEach(
        told,
        (space) => tellRolesOnSpaceDocs(services, member, space.userIds, space.docIds),
        { discard: true },
      ),
    );
  });
