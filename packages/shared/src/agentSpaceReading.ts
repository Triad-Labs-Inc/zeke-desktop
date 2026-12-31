import { cleanThreadLabel } from "./agentText.ts";
import { describedAs, isoOf, referredTo } from "./agentWorkspaceReading.ts";
import { docLinkOf, readDocLink } from "./docPermalinks.ts";
import type { DocKind } from "./docRules.ts";
import type { Doc } from "./Docs.ts";
import type { SpaceSummary } from "./Spaces.ts";
import { studioMarkdownLink } from "./studioMentions.ts";

/**
 * How an agent is told of the person's Spaces and what is in them: Studio's agents, and outside
 * ones through the server (`agentWorkspaceReading.ts`). Imports no Effect.
 */

/** What agents, unlike the window, are told each kind is: one of it, not what it holds. */
export const spaceNounOf = {
  doc: "doc",
  slides: "deck",
  sheets: "workbook",
  whiteboard: "whiteboard",
} as const satisfies Record<DocKind, string>;

/** The most slides one read may ask for by number or id. */
export const zekeMaxSlidesRead = 20;

export type SpaceDoc = Doc & { readonly spaceId: string };

/** The docs that are in one of `spaces`. A doc of no Space is somebody's private one. */
export const spaceDocsIn = (
  docs: ReadonlyArray<Doc>,
  spaces: ReadonlyArray<SpaceSummary>,
): ReadonlyArray<SpaceDoc> => {
  const ids = new Set(spaces.map(({ id }) => id));
  return docs.flatMap((doc) =>
    doc.spaceId !== null && ids.has(doc.spaceId) ? [{ ...doc, spaceId: doc.spaceId }] : [],
  );
};

/** The ID `reference` names a doc of the workspace by: its link, copied or an agent's, or the ID. */
export const spaceDocIdOf = (
  origin: string | undefined,
  { workspaceId }: { readonly workspaceId: string },
  reference: string,
): string | undefined => {
  const copied = origin === undefined ? undefined : readDocLink(reference.trim(), origin);
  if (copied !== undefined) {
    return copied.workspaceId === workspaceId.toLowerCase() ? copied.docId : undefined;
  }
  return referredTo(reference, ["doc"])?.toLowerCase();
};

export const spaceLabel = ({ name }: Pick<SpaceSummary, "name">): string =>
  cleanThreadLabel(name, "Untitled Space");
export const docLabel = ({ title }: Pick<Doc, "title">): string =>
  cleanThreadLabel(title, "Untitled");

/** What names a Space and its folders: a server has no more of them at hand. */
type SpaceNames = Pick<SpaceSummary, "id" | "name"> & {
  readonly folders?: ReadonlyArray<{ readonly id: string; readonly name: string }> | undefined;
};

/** A Space in a list of them; `items` is how many docs of any kind it holds. */
export const spaceRow = (
  space: SpaceNames & Pick<SpaceSummary, "description" | "role">,
  items: number,
) => ({
  id: space.id,
  name: spaceLabel(space),
  ...describedAs(space.description),
  role: space.role,
  items,
  folders: (space.folders ?? []).map(({ id, name }) => ({
    id,
    name: cleanThreadLabel(name, "Untitled folder"),
  })),
  markdownLink: studioMarkdownLink({ kind: "space", id: space.id }, spaceLabel(space)),
});

/** A doc of any kind. `url` is what a message can link it by: it opens in Zeke, for those who may see the doc. */
export const spaceItemRow = (
  doc: Pick<SpaceDoc, "id" | "title" | "kind" | "spaceId" | "spaceFolderId" | "role"> & {
    readonly editedAt: Pick<Doc["editedAt"], "epochMilliseconds">;
  },
  spaces: ReadonlyArray<SpaceNames>,
  workspaceId: string,
  origin: string | undefined,
) => {
  const url = origin === undefined ? undefined : docLinkOf(origin, { workspaceId, docId: doc.id });
  const space = spaces.find(({ id }) => id === doc.spaceId);
  const folder = space?.folders?.find(({ id }) => id === doc.spaceFolderId);
  return {
    id: doc.id,
    title: docLabel(doc),
    kind: doc.kind,
    spaceId: doc.spaceId,
    spaceName: space === undefined ? null : spaceLabel(space),
    folderId: folder?.id ?? null,
    folderName: folder === undefined ? null : cleanThreadLabel(folder.name, "Untitled folder"),
    role: doc.role,
    updatedAt: isoOf(doc.editedAt),
    markdownLink: studioMarkdownLink({ kind: "doc", id: doc.id }, docLabel(doc)),
    ...(url === undefined ? {} : { url }),
  };
};
