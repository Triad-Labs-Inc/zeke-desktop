import type {
  AttachmentsSendAnswerEncoded,
  AttachmentsViewEncoded,
  DraftPlace,
} from "@zeke/shared";
import { fileContentTypes } from "@zeke/shared/messageFileRules";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { isFileDrag } from "../lib/fileWords.ts";
import { previewOf } from "../lib/imagePreviews.ts";
import {
  type AttachmentActions,
  AttachmentActionsContext,
  AttachmentsContext,
  type AttachmentsState,
  draftAttachmentsOf,
  draftPlaceKey,
  FileDragContext,
  type WaitingText,
} from "../lib/useAttachments.ts";
import { useMainProcessView } from "../lib/useMainProcessView.ts";

const getAttachments = () => window.zeke.getAttachments();
const onAttachmentsChanged = (listener: (view: AttachmentsViewEncoded) => void) =>
  window.zeke.onAttachmentsChanged(listener);

/** The attribute of an element that takes dropped files (`useFileDrop` in `file-drop.tsx`). */
export const fileDropAttribute = "data-file-drop";

/**
 * Follows the main process's attachments view for the whole window and
 * hands it out (see `lib/useAttachments.ts`). It also does the window's
 * own part of attaching:
 *
 * - It keeps each image attachment's bytes the window has: the `File` a
 *   drop or a paste gave, matched to the attachment the add answered (by
 *   name and size, in order), or, for a file from the chooser, the bytes
 *   `readAttachmentImage` gives. From them it draws the tray's tile (an
 *   object URL, revoked once the attachment is gone) and, for one that
 *   `wantsPreview`, makes the preview and hands it over
 *   (`setAttachmentPreview`), or hands over none when it cannot in time.
 * - It follows file drags over the window: one listener on the window
 *   counts `dragenter` and `dragleave`, so the drop areas do not flicker
 *   as the pointer crosses their children, and a drop anywhere outside a
 *   drop area does nothing (the browser would open the file in place of
 *   the app).
 *
 * Its children are created by the app shell, so a new view renders only
 * what reads the contexts.
 */
export function AttachmentsProvider({ children }: { children: ReactNode }) {
  const { view, act } = useMainProcessView("attachments", getAttachments, onAttachmentsChanged);
  // The picture drawn for each image attachment the window has bytes of:
  // an object URL, by id.
  const [imageUrls, setImageUrls] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [dragging, setDragging] = useState(false);
  // Drafts with an add of dropped or pasted files still out, by
  // `draftPlaceKey`: their new ids wait for its answer, which brings the
  // `File`s.
  const [addsOut, setAddsOut] = useState<ReadonlyMap<string, number>>(() => new Map());

  const work = useRef({
    /** The bytes the window holds of each image attachment, by id; `urls` draws them. */
    images: new Map<string, Blob>(),
    /** What `imageUrls` holds, kept here so a URL is revoked once, outside React's updates. */
    urls: new Map<string, string>(),
    /** Ids whose bytes were asked of the main process (once). */
    asked: new Set<string>(),
    /** Ids whose preview was handed over or is being made (once). */
    previewed: new Set<string>(),
    /** What each box typed for a send waiting for its files, by the send's id. */
    waiting: new Map<string, WaitingText>(),
    /** The newest view, for a call to know what was there before it. */
    view: undefined as AttachmentsViewEncoded | undefined,
  });

  const keeper = useMemo(() => {
    const { current } = work;
    return {
      /** Keeps an image attachment's bytes and draws them. */
      hold: (id: string, image: Blob) => {
        current.images.set(id, image);
        if (!current.urls.has(id)) {
          current.urls.set(id, URL.createObjectURL(image));
          setImageUrls(new Map(current.urls));
        }
      },
      /** Follows a new view: forgets the bytes and pictures of attachments gone from every draft. */
      follow: (next: AttachmentsViewEncoded | undefined) => {
        if (next === undefined) {
          return;
        }
        current.view = next;
        const shown = new Set(
          next.drafts.flatMap((draft) => draft.attachments.map((attachment) => attachment.id)),
        );
        for (const id of current.images.keys()) {
          if (!shown.has(id)) {
            current.images.delete(id);
          }
        }
        let drawn = false;
        for (const [id, url] of current.urls) {
          if (!shown.has(id)) {
            URL.revokeObjectURL(url);
            current.urls.delete(id);
            drawn = true;
          }
        }
        if (drawn) {
          setImageUrls(new Map(current.urls));
        }
      },
    };
  }, []);

  // Every view the main process pushes; the answers to calls are followed
  // where they are made, below.
  useEffect(() => window.zeke.onAttachmentsChanged(keeper.follow), [keeper]);

  const actions = useMemo((): AttachmentActions => {
    const { current } = work;
    const call = async (made: () => Promise<AttachmentsViewEncoded>) => {
      const next = await act(made);
      keeper.follow(next);
      return next;
    };
    const countAdd = (key: string, change: number) =>
      setAddsOut((out) => {
        const next = new Map(out);
        const count = (out.get(key) ?? 0) + change;
        if (count <= 0) {
          next.delete(key);
        } else {
          next.set(key, count);
        }
        return next;
      });
    return {
      addFiles: async (draft, files) => {
        if (files.length === 0) {
          return;
        }
        const key = draftPlaceKey(draft);
        countAdd(key, 1);
        try {
          const before = new Set(
            draftAttachmentsOf(current.view, draft)?.attachments.map((shown) => shown.id),
          );
          const answer = await call(() => window.zeke.addDroppedFiles(draft, files));
          const added = (draftAttachmentsOf(answer, draft)?.attachments ?? []).filter(
            (shown) => !before.has(shown.id),
          );
          // The main process adds in order and may leave some out (a
          // folder, the cap): each new attachment takes the first file of
          // its name and size not taken yet.
          const left = [...files];
          for (const attachment of added) {
            const index = left.findIndex(
              (file) => file.name === attachment.name && file.size === attachment.size,
            );
            const [file] = index === -1 ? [] : left.splice(index, 1);
            if (file !== undefined && attachment.kind !== null) {
              keeper.hold(attachment.id, file);
            }
          }
        } finally {
          countAdd(key, -1);
        }
      },
      chooseFiles: (draft) => call(() => window.zeke.chooseFiles(draft)),
      remove: (draft, id) => call(() => window.zeke.removeAttachment(draft, id)),
      retry: (draft, id) => call(() => window.zeke.retryAttachment(draft, id)),
      dismissNotice: (draft) => call(() => window.zeke.dismissAttachmentNotice(draft)),
      send: async (draft, text, attachmentIds, alsoInChannel) => {
        let answer: AttachmentsSendAnswerEncoded | undefined;
        await call(async () => {
          answer = await window.zeke.sendWithAttachments(draft, text, attachmentIds, alsoInChannel);
          return answer.view;
        });
        return answer;
      },
      rememberWaiting: (draft, clientMessageId, typed) => {
        const lastSend = draftAttachmentsOf(current.view, draft)?.lastSend;
        if (lastSend?.clientMessageId === clientMessageId) {
          return lastSend.queued;
        }
        current.waiting.set(clientMessageId, typed);
        return null;
      },
      waitingText: (clientMessageId) => current.waiting.get(clientMessageId),
      takeWaiting: (clientMessageId) => {
        const typed = current.waiting.get(clientMessageId);
        current.waiting.delete(clientMessageId);
        return typed;
      },
    };
  }, [act, keeper]);

  // The bytes of each image attachment, asked of the main process when the
  // window has no `File` for it, and the previews it waits for.
  useEffect(() => {
    const { current } = work;
    keeper.follow(view);
    const handOverNoPreview = (place: DraftPlace, id: string, wantsPreview: boolean) => {
      if (wantsPreview && !current.previewed.has(id)) {
        current.previewed.add(id);
        void act(() => window.zeke.setAttachmentPreview(place, id, null, null, null));
      }
    };
    for (const draft of view?.drafts ?? []) {
      const place = draft.draft;
      for (const attachment of draft.attachments) {
        const { id, kind, wantsPreview } = attachment;
        // Too large, it shows as a file tile and never uploads: nothing to draw or make.
        if (kind === null || attachment.status === "too-large") {
          continue;
        }
        const image = imageUrls.has(id) ? current.images.get(id) : undefined;
        if (image === undefined) {
          // Wait for an add still out for this draft: its answer brings the
          // `File`, and the main process may have no bytes to give for it.
          if (addsOut.has(draftPlaceKey(place)) || current.asked.has(id)) {
            continue;
          }
          current.asked.add(id);
          window.zeke.readAttachmentImage(place, id).then(
            (bytes) => {
              if (bytes === null) {
                // No bytes: no picture, and no preview to make.
                handOverNoPreview(place, id, wantsPreview);
              } else {
                keeper.hold(
                  id,
                  new Blob([new Uint8Array(bytes)], { type: fileContentTypes[kind] }),
                );
              }
            },
            (error: unknown) => {
              console.error("Could not read an attached image", error);
              handOverNoPreview(place, id, wantsPreview);
            },
          );
          continue;
        }
        if (wantsPreview && !current.previewed.has(id)) {
          current.previewed.add(id);
          void previewOf(image).then((preview) =>
            act(() =>
              preview === null
                ? window.zeke.setAttachmentPreview(place, id, null, null, null)
                : window.zeke.setAttachmentPreview(
                    place,
                    id,
                    preview.bytes,
                    preview.width,
                    preview.height,
                  ),
            ),
          );
        }
      }
    }
  }, [view, imageUrls, addsOut, act, keeper]);

  // Every picture still drawn goes with the window's page.
  useEffect(() => {
    const { urls } = work.current;
    return () => {
      for (const url of urls.values()) {
        URL.revokeObjectURL(url);
      }
      urls.clear();
    };
  }, []);

  useEffect(() => {
    let depth = 0;
    const stop = () => {
      depth = 0;
      setDragging(false);
    };
    const enter = (event: DragEvent) => {
      if (isFileDrag(event.dataTransfer?.types)) {
        depth += 1;
        setDragging(true);
      }
    };
    const leave = (event: DragEvent) => {
      if (isFileDrag(event.dataTransfer?.types)) {
        depth = Math.max(0, depth - 1);
        if (depth === 0) {
          setDragging(false);
        }
      }
    };
    const over = (event: DragEvent) => {
      if (!isFileDrag(event.dataTransfer?.types)) {
        return;
      }
      // Taken over from the browser, which would open the file in place
      // of the app; outside a drop area, the pointer says nothing drops.
      event.preventDefault();
      const inDropArea =
        event.target instanceof Element && event.target.closest(`[${fileDropAttribute}]`) !== null;
      if (!inDropArea && event.dataTransfer !== null) {
        event.dataTransfer.dropEffect = "none";
      }
    };
    const drop = (event: DragEvent) => {
      if (isFileDrag(event.dataTransfer?.types)) {
        event.preventDefault();
      }
      stop();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        stop();
      }
    };
    window.addEventListener("dragenter", enter);
    window.addEventListener("dragleave", leave);
    window.addEventListener("dragover", over);
    window.addEventListener("drop", drop);
    window.addEventListener("dragend", stop);
    window.addEventListener("keydown", escape);
    window.addEventListener("blur", stop);
    return () => {
      window.removeEventListener("dragenter", enter);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("dragover", over);
      window.removeEventListener("drop", drop);
      window.removeEventListener("dragend", stop);
      window.removeEventListener("keydown", escape);
      window.removeEventListener("blur", stop);
    };
  }, []);

  const state = useMemo((): AttachmentsState => ({ view, imageUrls }), [view, imageUrls]);

  return (
    <AttachmentActionsContext value={actions}>
      <FileDragContext value={dragging}>
        <AttachmentsContext value={state}>{children}</AttachmentsContext>
      </FileDragContext>
    </AttachmentActionsContext>
  );
}
