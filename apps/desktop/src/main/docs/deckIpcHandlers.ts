import { Effect } from "effect";
import { DeckExport } from "./DeckExport.ts";

/** The window's calls about decks, without Electron (`index.ts` registers them). */
export const makeDeckIpcHandlers = Effect.gen(function* () {
  const deckExport = yield* DeckExport;
  return {
    "docs:export-deck-copy": (input: unknown) => deckExport.exportCopy(input),
    "docs:show-deck-export": (input: unknown) => deckExport.showExport(input),
    "docs:read-deck-pictures": (input: unknown) => deckExport.readPictures(input),
  } as const;
});

export type DeckIpcHandlers = Effect.Success<typeof makeDeckIpcHandlers>;
