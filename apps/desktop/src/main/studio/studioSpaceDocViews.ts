import type { StudioDocBlock, StudioDocWrittenBlock } from "@zeke/doc-format/studioDocAgents";
import { encodeStateVectorFromUpdate } from "yjs";
import { type AgentViewOf, makeAgentViews, type StudioDocumentAgent } from "./studioAgentViews.ts";

/**
 * What each chat last saw of each doc in a Space, for as long as the app runs. An agent changes
 * only what is still as it read it there, or wrote it itself: the doc's room compares the marks.
 */

export interface SpaceDocView {
  /** The Space it was in, which still names it once the person can't open it any more. */
  readonly spaceId: string;
  readonly title: string;
  /** Each block's `mark`, by its id, the latest read last. */
  readonly blocks: ReadonlyMap<string, string>;
  /** The Yjs state vector of the doc as it was read last, in base64: it tells who wrote since. */
  readonly stateVector: string;
}

const marksWith = (
  marks: ReadonlyMap<string, string> | undefined,
  blocks: ReadonlyArray<Pick<StudioDocBlock, "id" | "mark">>,
  goneIds: ReadonlyArray<string> = [],
): ReadonlyMap<string, string> => {
  const next = new Map(marks);
  for (const id of goneIds) next.delete(id);
  for (const { id, mark } of blocks) {
    // Without a mark it was not shown in full.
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
        blocks,
      }: Pick<SpaceDocView, "spaceId" | "title"> & {
        readonly update: Uint8Array;
        readonly blocks: ReadonlyArray<StudioDocBlock>;
      },
    ): void =>
      views.remember(agent, docId, {
        spaceId,
        title,
        blocks: marksWith(views.get(agent, docId)?.blocks, blocks),
        stateVector: Buffer.from(encodeStateVectorFromUpdate(update)).toString("base64"),
      }),

    /** What a change of its own made of the doc: a `title` only when it gave it one. */
    wrote: (
      agent: StudioDocumentAgent,
      docId: string,
      {
        title,
        written,
        goneIds,
      }: {
        readonly title: string | null;
        readonly written: ReadonlyArray<StudioDocWrittenBlock>;
        readonly goneIds: ReadonlyArray<string>;
      },
    ): void => {
      const view = views.get(agent, docId);
      if (view === undefined) return;
      const wasIds = written.flatMap(({ wasId }) => (wasId === undefined ? [] : [wasId]));
      views.remember(agent, docId, {
        ...view,
        title: title ?? view.title,
        blocks: marksWith(view.blocks, written, [...goneIds, ...wasIds]),
      });
    },
  };
};

export type SpaceDocViews = ReturnType<typeof makeSpaceDocViews>;
