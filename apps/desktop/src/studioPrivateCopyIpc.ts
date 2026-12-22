import type { StudioScope } from "@zeke/shared";
import type { DocKind } from "@zeke/shared/docRules";
import type { StudioFrozenCard } from "@zeke/shared/studioBoards";

/**
 * Effect-free IPC contracts for taking a private copy of a Space document
 * into Studio. Nothing here names a kind beyond `docKind`: the request, the
 * main process's save and the window's confirmation are the same for every
 * kind (`studioPrivateCopyKinds.ts` holds what differs).
 *
 * The window sends the whole Yjs state of the copy it has open, so the copy
 * is what the person sees, and nothing is asked of the server: the Space
 * never learns a copy was taken. Where it came from is kept on the Studio
 * file, on this computer only.
 */

export const StudioPrivateCopyIpcChannel = {
  takeStudioPrivateCopy: "studio:take-private-copy",
  getStudioCopiedFrom: "studio:get-copied-from",
  listStudioCopiedFrom: "studio:list-copied-from",
} as const;

export const studioPrivateCopyChannels = [
  StudioPrivateCopyIpcChannel.takeStudioPrivateCopy,
  StudioPrivateCopyIpcChannel.getStudioCopiedFrom,
  StudioPrivateCopyIpcChannel.listStudioCopiedFrom,
] as const;

export type StudioPrivateCopyChannel = (typeof studioPrivateCopyChannels)[number];

/** Where a Studio file was copied from, kept in Studio's own SQLite and never sent anywhere. */
export interface StudioCopiedFrom {
  readonly docId: string;
  /** `null` for a document that was in no Space. */
  readonly spaceId: string | null;
  /** The Space's name when the copy was taken; empty when it had none. */
  readonly spaceName: string;
  /** The document's title when the copy was taken. */
  readonly title: string;
  /** ISO 8601, UTC. */
  readonly copiedAt: string;
}

/** One library file's origin, as the Files list shows it. */
export interface StudioCopiedFromEntry extends StudioCopiedFrom {
  readonly fileId: string;
}

/** The longest title, copy name or Space name a private copy request carries. */
export const studioPrivateCopyTextMaxLength = 1_000;

/** The most origins `listStudioCopiedFrom` answers, newest first. */
export const studioCopiedFromListLimit = 2_000;

/** What a whiteboard's card shows this person now, for their copy to keep. */
export interface PrivateCopyCard extends Omit<StudioFrozenCard, "copiedAt"> {
  /** The card's own id on the board. A `picture` body's `assetId` is one of the request's `pictures`. */
  readonly itemId: string;
}

/** A slide drawn small: PNG, JPEG or WebP. */
export interface PrivateCopyPicture {
  readonly id: string;
  readonly bytes: Uint8Array;
}

/**
 * What the cards of a whiteboard show, for a private copy of it. It goes
 * from the window to Studio's file and nowhere else: never into the Space's
 * board, to the server, or into a log. A card left out had nothing to show.
 */
export interface PrivateCopyCards {
  readonly cards: ReadonlyArray<PrivateCopyCard>;
  readonly pictures: ReadonlyArray<PrivateCopyPicture>;
}

export interface StudioPrivateCopyRequest {
  /** The Studio scope the copy goes to: the workspace the document is in. */
  readonly expectedScope: StudioScope;
  readonly docId: string;
  readonly docKind: DocKind;
  /** The document's title, kept as where the copy came from. */
  readonly title: string;
  /** The copy's name in Studio, as the person chose it; the document's title when left out. */
  readonly copyTitle?: string;
  readonly spaceId: string | null;
  readonly spaceName: string;
  /** The whole Yjs state of the window's copy (`Y.encodeStateAsUpdate`). */
  readonly state: Uint8Array;
  /** For a whiteboard with cards. */
  readonly cards?: PrivateCopyCards;
}

/**
 * Why a copy was not saved. `not-copyable` is found before Studio is
 * touched (a kind Studio cannot hold, or a state that does not read as
 * one); `studio-unavailable` when Studio is not open for this workspace;
 * `failed` when saving it did not work. Nothing is left behind in any case.
 */
export type StudioPrivateCopyFailureReason = "not-copyable" | "studio-unavailable" | "failed";

export type StudioPrivateCopyAnswer =
  | {
      readonly status: "saved";
      readonly fileId: string;
      /** The new file's name in Studio (`Q3 plan.sheets.json`). */
      readonly displayName: string;
    }
  | {
      readonly status: "failed";
      readonly reason: StudioPrivateCopyFailureReason;
      readonly message: string;
    };

export interface StudioGetCopiedFromRequest {
  readonly fileId: string;
  readonly expectedScope?: StudioScope;
}

export interface StudioListCopiedFromRequest {
  readonly expectedScope: StudioScope;
}

export interface StudioPrivateCopyZekeApi {
  readonly takeStudioPrivateCopy: (
    request: StudioPrivateCopyRequest,
  ) => Promise<StudioPrivateCopyAnswer>;
  /** Where the file was copied from; `null` when it was not, or Studio is not open. */
  readonly getStudioCopiedFrom: (
    request: StudioGetCopiedFromRequest,
  ) => Promise<StudioCopiedFrom | null>;
  /** Every live library file's origin, at once; empty when Studio is not open. */
  readonly listStudioCopiedFrom: (
    request: StudioListCopiedFromRequest,
  ) => Promise<ReadonlyArray<StudioCopiedFromEntry>>;
}
