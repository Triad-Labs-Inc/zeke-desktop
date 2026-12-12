import type { DocSummary } from "@zeke/db";
import type { Doc } from "@zeke/shared";
import { DateTime } from "effect";

/** A doc as the routes answer it: for `docRoutes.ts` and `docVersionRoutes.ts`. */

export const summaryFields = (doc: DocSummary) => ({
  id: doc.id,
  title: doc.title,
  ownerId: doc.ownerId,
  ownerName: doc.ownerName,
  isOwner: doc.isOwner,
  isShared: doc.isShared,
  hasPublicLink: doc.hasPublicLink,
  role: doc.role,
  folderId: doc.folderId,
  sharedChannelIds: doc.sharedChannelIds,
  sharedChannels: doc.sharedChannels.map((channel) => ({ ...channel })),
  sharedPeople: doc.sharedPeople.map((person) => ({ ...person })),
  formatVersion: doc.formatVersion,
  createdAt: DateTime.fromDateUnsafe(doc.createdAt),
  updatedAt: DateTime.fromDateUnsafe(doc.updatedAt),
  editedAt: DateTime.fromDateUnsafe(doc.editedAt),
});

export const toDoc = (doc: DocSummary): Doc => ({ _tag: "Doc", ...summaryFields(doc) });
