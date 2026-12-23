import type {
  BoardCardAnswer,
  BoardCardPartsAnswer,
  BoardCardPartsRequest,
  BoardCardsChangedEvent,
  BoardCardSource,
  BoardPictureSave,
  BoardPictureSaved,
  WhiteboardZekeApi,
} from "../src/whiteboardIpc.ts";
import { cardKey } from "./boardCardFixtures.ts";

/**
 * Whiteboards' part of the fake `window.zeke`: each card answers what
 * `boardCards` holds for it (`cardKey`), and the locked card otherwise;
 * parts, links, copies and saved pictures likewise. `boardCardCalls`
 * records every call.
 */

type Card = Extract<BoardCardAnswer, { readonly card: unknown }>["card"];

export interface FakeBoardCardsOptions {
  readonly boardCards?: ReadonlyMap<string, Card>;
  /** Answers a whole request instead. */
  readonly loadBoardCards?: (
    sources: ReadonlyArray<BoardCardSource>,
  ) => Promise<ReadonlyArray<BoardCardAnswer>>;
  readonly loadBoardCardParts?: (
    request: BoardCardPartsRequest,
  ) => Promise<BoardCardPartsAnswer> | BoardCardPartsAnswer;
  readonly boardLinks?: Readonly<
    Record<string, Awaited<ReturnType<WhiteboardZekeApi["readBoardLink"]>>>
  >;
  readonly duplicateWhiteboard?: WhiteboardZekeApi["duplicateWhiteboard"];
  readonly saveBoardPicture?: (
    request: BoardPictureSave,
  ) => Promise<BoardPictureSaved> | BoardPictureSaved;
}

export const fakeBoardCardsApi = (options: FakeBoardCardsOptions) => {
  const calls: Array<{ readonly name: keyof WhiteboardZekeApi; readonly argument: unknown }> = [];
  const listeners = new Set<(event: BoardCardsChangedEvent) => void>();
  const api: WhiteboardZekeApi = {
    loadBoardCards: (request) => {
      calls.push({ name: "loadBoardCards", argument: request });
      return (
        options.loadBoardCards?.(request.sources) ??
        Promise.resolve(
          request.sources.map((source) => ({
            status: "current" as const,
            card: options.boardCards?.get(cardKey(source)) ?? { _tag: "WhiteboardCardLocked" },
          })),
        )
      );
    },
    loadBoardCardParts: (request) => {
      calls.push({ name: "loadBoardCardParts", argument: request });
      return Promise.resolve(options.loadBoardCardParts?.(request) ?? { status: "failed" });
    },
    leaveBoardCards: (viewId) => {
      calls.push({ name: "leaveBoardCards", argument: viewId });
      return Promise.resolve();
    },
    readBoardLink: (workspaceId, link) => {
      calls.push({ name: "readBoardLink", argument: { workspaceId, link } });
      return Promise.resolve(options.boardLinks?.[link] ?? null);
    },
    duplicateWhiteboard: (request) => {
      calls.push({ name: "duplicateWhiteboard", argument: request });
      return (
        options.duplicateWhiteboard?.(request) ??
        Promise.resolve({ status: "error", message: "No copy." })
      );
    },
    saveBoardPicture: (request) => {
      calls.push({ name: "saveBoardPicture", argument: request });
      return Promise.resolve(
        options.saveBoardPicture?.(request) ?? {
          status: "saved",
          fileName: `${request.title}.${request.format}`,
        },
      );
    },
    onBoardCardsChanged: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return {
    api,
    calls,
    pushChanged: (event: BoardCardsChangedEvent) => {
      for (const listener of listeners) listener(event);
    },
  };
};
