import { encodeStateVectorFromUpdate } from "yjs";
import { type AgentViewOf, makeAgentViews, type StudioDocumentAgent } from "./studioAgentViews.ts";

/**
 * What each chat last saw of each doc of any kind in a Space, for as long as the app runs. An agent
 * changes only what is still as it read it there, or wrote it itself: its room compares the marks.
 */

export interface SpaceDocView {
  /** The Space it was in, which still names it once the person can't open it any more. */
  readonly spaceId: string;
  readonly title: string;
  /** The `mark` of each block, item, slide, cell and so on, by its id; the latest read last. */
  readonly marks: ReadonlyMap<string, string>;
  /** The slide each object of a deck was on. */
  readonly slideOf: ReadonlyMap<string, string>;
  /** Of each sheet of a workbook, the pages read since it was last changed. */
  readonly pagesRead: ReadonlyMap<string, PagesRead>;
  /** The Yjs state vector of the doc as it was read last, in base64: it tells who wrote since. */
  readonly stateVector: string;
}

interface PagesRead {
  /** Of the whole sheet as those pages showed it: once it is another, none of them count. */
  readonly mark: string;
  readonly pages: ReadonlySet<number>;
}

/** One of those; without a mark it was not shown in full. */
interface Marked {
  readonly id: string;
  readonly mark: string | null;
}

interface MarkedOnSlide extends Marked {
  /** Of an object, the slide it is on. */
  readonly slideId?: string | undefined;
}

/** What a change of an agent's own made of a doc. */
export interface SpaceDocWritten {
  /** Only when it gave it one. */
  readonly title: string | null;
  readonly written: ReadonlyArray<Marked & { readonly wasId?: string }>;
  readonly goneIds: ReadonlyArray<string>;
}

const marksWith = (
  marks: ReadonlyMap<string, string> | undefined,
  parts: ReadonlyArray<Marked>,
  goneIds: ReadonlyArray<string> = [],
): ReadonlyMap<string, string> => {
  const next = new Map(marks);
  for (const id of goneIds) next.delete(id);
  for (const { id, mark } of parts) {
    if (mark === null) continue;
    next.delete(id);
    next.set(id, mark);
  }
  return next;
};

export type SpaceDocsSeen = AgentViewOf<SpaceDocView>;

export const makeSpaceDocViews = () => {
  const views = makeAgentViews<SpaceDocView>();
  return {
    /** The views as they are now, whatever is remembered later. */
    now: (): SpaceDocsSeen => views.now(),

    /** What a read answered. */
    read: (
      agent: StudioDocumentAgent,
      docId: string,
      {
        spaceId,
        title,
        update,
        parts,
        sheetPage,
        isGone = () => false,
        alsoSeen = () => [],
      }: Pick<SpaceDocView, "spaceId" | "title"> & {
        readonly update: Uint8Array;
        readonly parts: ReadonlyArray<MarkedOnSlide>;
        /** Which page of all of a sheet it was, and the whole sheet's mark. */
        readonly sheetPage?:
          { readonly sheetId: string; readonly mark: string; readonly page: number } | undefined;
        /**
         * Whether the read showed that a part read before is there no more. A cell someone emptied
         * is not among the parts shown, so its old mark would have the agent read it again for
         * ever. One the read says nothing of must stay, or the agent writes over what became of it.
         */
        readonly isGone?: (
          id: string,
          known: {
            readonly slideId: string | undefined;
            /** The pages read of the sheet that `sheetPage` names, with that one. */
            readonly pages: ReadonlySet<number> | undefined;
          },
        ) => boolean;
        /** What the agent has seen by now that no single read showed. */
        readonly alsoSeen?: (marks: ReadonlyMap<string, string>) => ReadonlyArray<Marked>;
      },
    ): void => {
      const before = views.get(agent, docId);
      const pagesRead = new Map(before?.pagesRead);
      if (sheetPage !== undefined) {
        const { sheetId, mark, page } = sheetPage;
        const known = pagesRead.get(sheetId);
        const pages = new Set(known?.mark === mark ? known.pages : []).add(page);
        pagesRead.set(sheetId, { mark, pages });
      }
      const pages = sheetPage && pagesRead.get(sheetPage.sheetId)?.pages;
      const goneIds = [...(before?.marks.keys() ?? [])].filter((id) =>
        isGone(id, { slideId: before?.slideOf.get(id), pages }),
      );
      const marks = marksWith(before?.marks, parts, goneIds);
      const slideOf = new Map(before?.slideOf);
      for (const id of goneIds) slideOf.delete(id);
      for (const { id, slideId } of parts) if (slideId !== undefined) slideOf.set(id, slideId);
      views.remember(agent, docId, {
        spaceId,
        title,
        marks: marksWith(marks, alsoSeen(marks)),
        slideOf,
        pagesRead,
        stateVector: Buffer.from(encodeStateVectorFromUpdate(update)).toString("base64"),
      });
    },

    wrote: (
      agent: StudioDocumentAgent,
      docId: string,
      { title, written, goneIds }: SpaceDocWritten,
    ): void => {
      const view = views.get(agent, docId);
      if (view === undefined) return;
      const wasIds = written.flatMap(({ wasId }) => (wasId === undefined ? [] : [wasId]));
      views.remember(agent, docId, {
        ...view,
        title: title ?? view.title,
        marks: marksWith(view.marks, written, [...goneIds, ...wasIds]),
      });
    },
  };
};

export type SpaceDocViews = ReturnType<typeof makeSpaceDocViews>;
