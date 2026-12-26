import type { DraftPlace } from "@zeke/shared";
import { type ClipboardEvent, useEffect, useMemo } from "react";
import type { NamedPerson } from "./mentions.ts";
import { filesOfPaste } from "./pastedFiles.ts";
import {
  type AttachmentEncoded,
  draftAttachmentsOf,
  useAttachmentActions,
  useAttachmentsState,
} from "./useAttachments.ts";
import type { MessagesController } from "./useMessages.ts";

/**
 * A message box's files (`message-composer.tsx`, drawn by
 * `composer-files.tsx`): what the main process holds for the box's draft,
 * and sending with them. Only a box that sends calls this; an edit box
 * never does, since an edit never changes a message's files, so it does
 * not render again for an upload's progress.
 *
 * A send with files whose uploads are still running waits for them in
 * the main process. Meanwhile the box shows, locked, the text the person
 * typed (the provider keeps it, so the box may go and come back); the
 * main process never sends that text back, since it holds only the text
 * as sent, names as tokens. When the send ends (`sendEnded`), the box
 * empties if it was queued, or gets the typed text back to edit if not.
 * After the window was reloaded, the provider no longer knows the typed
 * text: the box shows the wait locked and empty, and if the send ends not
 * queued it says plainly that the message was not sent (`notSent`); its
 * files stay in the tray.
 */
export interface ComposerFiles {
  readonly place: DraftPlace;
  /** In the order attached; empty when the box holds none. */
  readonly attachments: ReadonlyArray<AttachmentEncoded>;
  readonly imageUrls: ReadonlyMap<string, string>;
  /** What the last add left out, until dismissed. */
  readonly notice: string | null;
  readonly offline: boolean;
  /** Whether an upload was refused because the workspace's file storage is full. */
  readonly storageFull: boolean;
  /** Whether the files allow Send: none too large or failed, no send waiting. True with none. */
  readonly canSend: boolean;
  /**
   * While a send waits for its files: the text the box shows, locked,
   * empty when the window no longer knows it; `null` when none waits.
   */
  readonly waitingText: string | null;
  /**
   * A send that waited ended not queued, and its text was not known here
   * to give back: the box says so until the person dismisses it.
   */
  readonly notSent: boolean;
  readonly dismissNotSent: () => void;
  readonly dismissNotice: () => Promise<unknown>;
  /**
   * Sends `sentText` with the files the tray shows; `typed` is what the box
   * held. Answers whether the message was taken (queued, or waiting for its
   * files); when it was not, the typed text is the box's draft again.
   */
  readonly send: (
    sentText: string,
    typed: TypedText,
    alsoInChannel: boolean,
    draftId: string | null,
  ) => Promise<boolean>;
  /**
   * A paste that carries files (a screenshot, files copied in the Finder)
   * adds them to the box and pastes no text, nothing while `sending`; a
   * paste of text is the text area's own, also when it brings a picture
   * of that text (cells copied from Numbers or Excel): the rule is
   * `filesOfPaste` in `pastedFiles.ts`.
   */
  readonly pasteFiles: (event: ClipboardEvent<HTMLTextAreaElement>, sending: boolean) => void;
}

/** What a box held: its text, and who was picked in it. */
export interface TypedText {
  readonly text: string;
  readonly picked: ReadonlyArray<NamedPerson>;
}

export function useComposerFiles({
  place: givenPlace,
  draftKey,
  messages,
  onQueued,
}: {
  place: DraftPlace;
  /** The box's draft key (`draftKeyOf`), where a text not queued goes back. */
  draftKey: string;
  messages: MessagesController;
  onQueued: (() => void) | undefined;
}): ComposerFiles {
  const { accountId, workspaceId, channelId, parentMessageId } = givenPlace;
  const place = useMemo(
    () => ({ accountId, workspaceId, channelId, parentMessageId }),
    [accountId, workspaceId, channelId, parentMessageId],
  );
  const actions = useAttachmentActions();
  const { view, imageUrls } = useAttachmentsState();
  const files = draftAttachmentsOf(view, place);

  const waiting = files?.sending ?? null;
  const waitingText =
    waiting === null ? null : (actions.waitingText(place, waiting.clientMessageId)?.text ?? "");

  // How a send that waited for its files ended: taken once, by whichever
  // box of the draft is on screen then. One not queued whose text the
  // window no longer knows stays in the view, and the box says so
  // (`notSent`), until the person dismisses it.
  const endedId = files?.sendEnded?.clientMessageId;
  const endedQueued = files?.sendEnded?.queued;
  const notSent =
    endedId !== undefined &&
    endedQueued === false &&
    actions.endOf(place, endedId).kind === "text-unknown";
  useEffect(() => {
    if (endedId === undefined) {
      return;
    }
    const end = actions.endOf(place, endedId);
    if (endedQueued === true && end.kind !== "taken-before") {
      actions.takeSendEnded(place, endedId);
      messages.drafts.sent(draftKey);
      onQueued?.();
    } else if (end.kind === "typed") {
      // Not queued (a file failed or was removed): the text is the box's
      // draft again, editable, with the files back in the tray.
      actions.takeSendEnded(place, endedId);
      messages.drafts.putBack(draftKey, end.typed.text, end.typed.picked);
    }
  }, [endedId, endedQueued, actions, place, onQueued, messages, draftKey]);

  const attachments = files?.attachments ?? [];
  return {
    place,
    attachments,
    imageUrls,
    notice: files?.notice ?? null,
    offline: files?.offline ?? false,
    storageFull: files?.storageFull ?? false,
    canSend: attachments.length === 0 || files?.canSend === true,
    waitingText,
    notSent,
    dismissNotSent: () => {
      if (endedId !== undefined) {
        actions.takeSendEnded(place, endedId);
      }
    },
    dismissNotice: () => actions.dismissNotice(place),
    send: async (sentText, typed, alsoInChannel, draftId) => {
      const outcome = await actions.send(
        place,
        sentText,
        attachments.map((attachment) => attachment.id),
        alsoInChannel,
        typed,
        draftId,
      );
      if (outcome === "queued") {
        messages.drafts.sent(draftKey);
        onQueued?.();
      } else if (outcome === "not-queued") {
        messages.drafts.putBack(draftKey, typed.text, typed.picked);
      }
      return outcome !== "not-queued";
    },
    pasteFiles: (event, sending) => {
      const added = filesOfPaste(
        Array.from(event.clipboardData.types),
        Array.from(event.clipboardData.files),
        (file) => window.zeke.fileHasPath(file),
        new Date(),
      );
      if (added === null) {
        return;
      }
      event.preventDefault();
      if (!sending) {
        void actions.addFiles(place, added);
      }
    },
  };
}
