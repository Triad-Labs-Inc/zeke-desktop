import type {
  AttachmentsSendAnswerEncoded,
  AttachmentsViewEncoded,
  DraftPlace,
} from "@zeke/shared";
import { createContext, useContext } from "react";
import type { NamedPerson } from "./mentions.ts";
import type { ChannelEntry } from "./useChannels.ts";
import type { AccountWorkspace } from "./workspaces.ts";

/**
 * The files attached in the message boxes, as the window sees them. The
 * main process holds them per draft and uploads them
 * (`src/main/attachments`); the app shell's `AttachmentsProvider`
 * (`attachments-provider.tsx`) follows its view and hands it out through
 * three contexts, so each part re-renders only for what it reads:
 *
 * - {@link AttachmentsContext}: the view and the images to draw. Only the
 *   message boxes read it, so an upload's progress (pushed up to four
 *   times a second) renders the boxes and never a message row.
 * - {@link AttachmentActionsContext}: the calls, which never change.
 * - {@link FileDragContext}: whether files are being dragged over the
 *   window, for the drop areas.
 */

type DraftAttachmentsEncoded = AttachmentsViewEncoded["drafts"][number];
export type AttachmentEncoded = DraftAttachmentsEncoded["attachments"][number];

/** The text box a draft belongs to, as the main process names it: the same four values as `draftKeyOf`. */
export function draftPlaceOf(
  entry: AccountWorkspace,
  channel: ChannelEntry,
  parentMessageId: string | undefined,
): DraftPlace {
  return {
    accountId: entry.accountId,
    workspaceId: entry.workspace.id,
    channelId: channel.id,
    parentMessageId: parentMessageId ?? null,
  };
}

/** Whether two draft places name the same text box. */
export function isSameDraft(
  a: { accountId: string; workspaceId: string; channelId: string; parentMessageId: string | null },
  b: { accountId: string; workspaceId: string; channelId: string; parentMessageId: string | null },
): boolean {
  return (
    a.accountId === b.accountId &&
    a.workspaceId === b.workspaceId &&
    a.channelId === b.channelId &&
    a.parentMessageId === b.parentMessageId
  );
}

/** A draft place as one string, for maps. */
export function draftPlaceKey(draft: {
  accountId: string;
  workspaceId: string;
  channelId: string;
  parentMessageId: string | null;
}): string {
  return `${draft.accountId} ${draft.workspaceId} ${draft.channelId} ${draft.parentMessageId ?? ""}`;
}

/** The draft's attachments in `view`, or `undefined` when it holds none. */
export function draftAttachmentsOf(
  view: AttachmentsViewEncoded | undefined,
  draft: DraftPlace,
): DraftAttachmentsEncoded | undefined {
  return view?.drafts.find((shown) => isSameDraft(shown.draft, draft));
}

/** What a box typed before a send that waits for its files: put back if that send is not queued. */
export interface WaitingText {
  readonly text: string;
  readonly picked: ReadonlyArray<NamedPerson>;
}

export interface AttachmentsState {
  /** The main process's view; `undefined` until it first answers. */
  readonly view: AttachmentsViewEncoded | undefined;
  /** An image attachment's picture to draw, by its id (an object URL), once the window has its bytes. */
  readonly imageUrls: ReadonlyMap<string, string>;
}

export interface AttachmentActions {
  /** Adds dropped or pasted files to the box of `draft`, in order. */
  readonly addFiles: (draft: DraftPlace, files: ReadonlyArray<File>) => Promise<unknown>;
  /** Opens the system's file chooser for the box of `draft`. */
  readonly chooseFiles: (draft: DraftPlace) => Promise<unknown>;
  readonly remove: (draft: DraftPlace, attachmentId: string) => Promise<unknown>;
  readonly retry: (draft: DraftPlace, attachmentId: string) => Promise<unknown>;
  readonly dismissNotice: (draft: DraftPlace) => Promise<unknown>;
  /** Sends the text with the files; `undefined` when the main process did not answer. */
  readonly send: (
    draft: DraftPlace,
    text: string,
    attachmentIds: ReadonlyArray<string>,
    alsoInChannel: boolean,
  ) => Promise<AttachmentsSendAnswerEncoded | undefined>;
  /**
   * Keeps what the box of `draft` typed for the send `clientMessageId`
   * that waits for its files, beyond the box's own life (the person may
   * switch away). When the newest view already says how that send ended,
   * keeps nothing and answers whether it was queued; `null` otherwise.
   */
  readonly rememberWaiting: (
    draft: DraftPlace,
    clientMessageId: string,
    typed: WaitingText,
  ) => boolean | null;
  /** What {@link rememberWaiting} kept for `clientMessageId`, still kept. */
  readonly waitingText: (clientMessageId: string) => WaitingText | undefined;
  /** What {@link rememberWaiting} kept for `clientMessageId`, forgotten from here on. */
  readonly takeWaiting: (clientMessageId: string) => WaitingText | undefined;
}

const nothing = () => Promise.resolve(undefined);

/** Before the provider (and in tests of a lone box): nothing attached, every call does nothing. */
export const noAttachmentActions: AttachmentActions = {
  addFiles: nothing,
  chooseFiles: nothing,
  remove: nothing,
  retry: nothing,
  dismissNotice: nothing,
  send: nothing,
  rememberWaiting: () => null,
  waitingText: () => undefined,
  takeWaiting: () => undefined,
};

export const AttachmentsContext = createContext<AttachmentsState>({
  view: undefined,
  imageUrls: new Map(),
});

export const AttachmentActionsContext = createContext<AttachmentActions>(noAttachmentActions);

export const FileDragContext = createContext(false);

export const useAttachmentsState = () => useContext(AttachmentsContext);
export const useAttachmentActions = () => useContext(AttachmentActionsContext);
/** Whether files from outside are being dragged over the window. */
export const useFileDrag = () => useContext(FileDragContext);
