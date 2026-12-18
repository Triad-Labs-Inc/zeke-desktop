import type { StudioSlideResolvedAsset, StudioSlidesDeck } from "@zeke/shared/studioSlides";

/**
 * The IPC of a Space deck's output, apart from `ipc.ts` like
 * `workbookIpc.ts` (which `ipc.ts` spreads into `IpcChannel`, and whose
 * `ZekeApi` extends {@link DeckZekeApi}).
 *
 * A deck's Yjs copy syncs like every doc's (`docsIpc.ts`). Export and
 * presenter view take the deck as the window's copy reads it; its
 * pictures are the doc's images, which only main may read (with the
 * account's token, `DocMediaPictures`), so the window names them by ids
 * and main reads their bytes.
 */
export const DeckIpcChannel = {
  exportDeckCopy: "docs:export-deck-copy",
  showDeckExport: "docs:show-deck-export",
  readDeckPictures: "docs:read-deck-pictures",
} as const;

/** The channels the window invokes for decks, like `workbookChannels`. */
export const deckChannels = [
  DeckIpcChannel.exportDeckCopy,
  DeckIpcChannel.showDeckExport,
  DeckIpcChannel.readDeckPictures,
] as const;

export type DeckChannel = (typeof deckChannels)[number];

/** Said when a copy of a deck could not be exported or saved. */
export const deckNotExported = "Zeke could not export a copy of this deck. Try again.";

/** The doc a deck's pictures belong to, by ids, as the window has them. */
export interface DeckPlace {
  readonly accountId: string;
  readonly workspaceId: string;
  readonly docId: string;
}

/**
 * A copy of a Space deck to save in Downloads: the deck as the window's
 * copy reads it and its title for the file name. Main reads its pictures.
 */
export interface DeckExportRequest extends DeckPlace {
  readonly deck: StudioSlidesDeck;
  readonly title: string;
  readonly format: "pdf" | "pptx";
}

/** Saved as `fileName` in `folderName`, which `exportId` shows in Finder; or one calm sentence. */
export type DeckExportAnswer =
  | {
      readonly status: "saved";
      readonly exportId: string;
      readonly fileName: string;
      readonly folderName: string;
    }
  | { readonly status: "error"; readonly message: string };

/** The doc's images `imageIds` to show in presenter view. */
export interface DeckPicturesRequest extends DeckPlace {
  readonly imageIds: ReadonlyArray<string>;
}

/** What `window.zeke` offers for decks. */
export interface DeckZekeApi {
  /** Writes `request`'s deck as `.pdf` or `.pptx` into Downloads. Never changes the deck. */
  exportDeckCopy(request: DeckExportRequest): Promise<DeckExportAnswer>;
  /** Shows a recent export in Finder; `false` when it is not one of them. */
  showDeckExport(exportId: string): Promise<boolean>;
  /**
   * The doc's images as data URLs, by id, for presenter view, whose
   * windows take nothing else; an image that could not be read is left out.
   */
  readDeckPictures(
    request: DeckPicturesRequest,
  ): Promise<Readonly<Record<string, StudioSlideResolvedAsset>>>;
}
