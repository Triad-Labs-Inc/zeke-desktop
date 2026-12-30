import type { DocDetails as DocDetailsRow, DocSummary } from "@zeke/db";
import type { Doc, DocDetails } from "@zeke/shared/Server";
import { DateTime } from "effect";

/** A doc as the routes answer it: for `docRoutes.ts`, `docVersionRoutes.ts` and `spaceRoutes.ts`. */

export const summaryFields = (doc: DocSummary) => ({
  id: doc.id,
  kind: doc.kind,
  spaceId: doc.spaceId,
  title: doc.title,
  ownerId: doc.ownerId,
  ownerName: doc.ownerName,
  isOwner: doc.isOwner,
  isShared: doc.isShared,
  hasPublicLink: doc.hasPublicLink,
  role: doc.role,
  folderId: doc.folderId,
  spaceFolderId: doc.spaceFolderId,
  position: doc.position,
  sharedChannelIds: doc.sharedChannelIds,
  sharedChannels: doc.sharedChannels.map((channel) => ({ ...channel })),
  sharedPeople: doc.sharedPeople.map((person) => ({ ...person })),
  formatVersion: doc.formatVersion,
  createdAt: DateTime.fromDateUnsafe(doc.createdAt),
  updatedAt: DateTime.fromDateUnsafe(doc.updatedAt),
  editedAt: DateTime.fromDateUnsafe(doc.editedAt),
  editedBy: doc.editedBy === null ? null : { ...doc.editedBy },
});

export const toDoc = (doc: DocSummary): Doc => ({ _tag: "Doc", ...summaryFields(doc) });

/** A doc's details as the wire carries them; `publicDocUrl` is `Docs.publicDocUrl`. */
export const toDocDetails = (
  doc: DocDetailsRow,
  publicDocUrl: (token: string) => string,
): DocDetails => ({
  _tag: "DocDetails",
  ...summaryFields(doc),
  ownerImage: doc.ownerImage,
  publicLink:
    doc.publicLink === null
      ? null
      : {
          url: publicDocUrl(doc.publicLink.token),
          enabledByUserId: doc.publicLink.enabledByUserId,
          enabledByName: doc.publicLink.enabledByName,
          enabledAt: DateTime.fromDateUnsafe(doc.publicLink.enabledAt),
        },
  entries: doc.entries.map((entry) =>
    entry.kind === "user"
      ? {
          kind: "user",
          userId: entry.userId,
          name: entry.name,
          image: entry.image,
          role: entry.role,
        }
      : {
          kind: "channel",
          channelId: entry.channelId,
          name: entry.name,
          role: entry.role,
          ...(entry.memberIds === undefined ? {} : { memberIds: [...entry.memberIds] }),
        },
  ),
});
