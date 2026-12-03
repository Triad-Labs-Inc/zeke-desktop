import type {
  AttachmentsSendAnswerEncoded,
  AttachmentsViewEncoded,
  DraftPlace,
} from "@zeke/shared";
import { draftKeyOf } from "@zeke/shared/draftKeys";
import {
  detectFileKind,
  fileContentTypes,
  mediaContentTypes,
  mediaFamilyOf,
} from "@zeke/shared/messageFileRules";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { followInsideDrags, isOutsideFileDrag } from "../lib/fileDrags.ts";
import {
  type MadePreview,
  pdfPreviewOf,
  previewOf,
  soundLengthOf,
  videoPosterOf,
} from "../lib/imagePreviews.ts";
import {
  type AttachmentActions,
  AttachmentActionsContext,
  AttachmentsContext,
  type AttachmentsState,
  draftAttachmentsOf,
  FileDragContext,
  fileDropAttribute,
  type WaitingText,
} from "../lib/useAttachments.ts";
import { useMainProcessView } from "../lib/useMainProcessView.ts";

const getAttachments = () => window.zeke.getAttachments();

/**
 * Follows the main process's attachments view for the whole window and
 * hands it out (see `lib/useAttachments.ts`). It also does the window's
 * own part of attaching:
 *
 * - It keeps each image attachment's bytes the window has: the `File` a
 *   drop or a paste gave, matched to the attachment the add answered (by
 *   name and size, in order), or, for a file from the chooser, the bytes
 *   `readAttachmentImage` gives. From them it makes the small preview
 *   (`previewOf`: one at a time, and only for an image whose header says
 *   a size it may decode), and draws the tray's tile from that preview (an
 *   object URL, revoked once the attachment is gone), never from the
 *   original, which the browser would decode at full size: until there is
 *   one, or when there is none, the tile is an icon. For one that
 *   `wantsPreview`, it hands the preview over (`setAttachmentPreview`), or
 *   none when it cannot in time. A video's bytes give its poster and
 *   length the same way, and a sound's its length alone (no preview),
 *   read whole from the main process one at a time when there is no
 *   `File`.
 * - It follows file drags over the window: one listener on the window
 *   counts `dragenter` and `dragleave`, so the drop areas do not flicker
 *   as the pointer crosses their children, and a drop anywhere outside a
 *   drop area does nothing (the browser would open the file in place of
 *   the app). A drag that starts inside the window (a picture on the
 *   page) is never one of files (`fileDrags.ts`).
 *
 * Its children are created by the app shell, so a new view renders only
 * what reads the contexts.
 */
/**
 * The type the window reads an attachment's bytes as, to draw its preview:
 * an image's, a video's for its poster and length, a sound's for its
 * length alone, or a PDF's for its first page and page count; `undefined`
 * for any other file, which has none.
 */
const contentTypeToPreview = (attachment: {
  readonly kind: keyof typeof fileContentTypes | null;
  readonly media: keyof typeof mediaContentTypes | null;
}) => {
  if (attachment.kind !== null) {
    return fileContentTypes[attachment.kind];
  }
  const family = mediaFamilyOf(attachment.media);
  return attachment.media !== null && family !== null
    ? mediaContentTypes[attachment.media]
    : undefined;
};

/**
 * What the window makes of an attachment's bytes for the main process: an
 * image's preview, a video's poster and length (`videoPosterOf`), a
 * sound's length alone (`soundLengthOf`, no picture), or a PDF's first page
 * and page count (`pdfPreviewOf`; neither for one locked or broken).
 */
const madeOf = (
  image: Blob,
  attachment: {
    readonly kind: keyof typeof fileContentTypes | null;
    readonly media: keyof typeof mediaContentTypes | null;
  },
): Promise<{
  readonly preview: MadePreview | null;
  readonly durationMillis: number | null;
  readonly pages: number | null;
}> => {
  if (attachment.kind !== null) {
    return previewOf(image).then((preview) => ({ preview, durationMillis: null, pages: null }));
  }
  const family = mediaFamilyOf(attachment.media);
  if (family === "audio") {
    return soundLengthOf(image).then((durationMillis) => ({
      preview: null,
      durationMillis,
      pages: null,
    }));
  }
  if (family === "pdf") {
    return pdfPreviewOf(image).then((pdf) => ({
      preview: pdf?.preview ?? null,
      durationMillis: null,
      pages: pdf?.pages ?? null,
    }));
  }
  return videoPosterOf(image).then((video) => ({
    preview: video?.poster ?? null,
    durationMillis: video?.durationMillis ?? null,
    pages: null,
  }));
};

export function AttachmentsProvider({ children }: { children: ReactNode }) {
  // The preview drawn for each image attachment the window made one of:
  // an object URL, by id.
  const [imageUrls, setImageUrls] = useState<ReadonlyMap<string, string>>(() => new Map());
  // The ids whose bytes the window holds to make a preview from (`images`).
  const [heldIds, setHeldIds] = useState<ReadonlySet<string>>(() => new Set());
  const [dragging, setDragging] = useState(false);

  // Drafts with an add of dropped or pasted files still out, by
  // `draftKeyOf`: their new ids wait for its answer, which brings the
  // `File`s.
  const [addsOut, setAddsOut] = useState<ReadonlyMap<string, number>>(() => new Map());

  const work = useRef({
    /** The bytes the window holds of each image attachment, by id, until its preview is made. */
    images: new Map<string, Blob>(),
    /** What `imageUrls` holds (previews), kept here so a URL is revoked once, outside React's updates. */
    urls: new Map<string, string>(),
    /** Ids whose bytes were asked of the main process (once). */
    asked: new Set<string>(),
    /** Ids whose preview was handed over or is being made (once). */
    previewed: new Set<string>(),
    /**
     * The one video or sound whose whole bytes the window asked of the
     * main process and has not yet read (a poster and length, or a length):
     * one read through IPC can be 256 MiB (`mediaSourceMaxSize`), held several times over on its
     * way, so the next is asked only once this one is done (its bytes let
     * go: `release`) or gone from the drafts.
     */
    wholeRead: null as string | null,
    /** What each box typed for a send waiting for its files, by the send's id. */
    waiting: new Map<string, WaitingText>(),
    /** What each box typed for a send whose call is still out, by `draftKeyOf`. */
    sendsOut: new Map<string, WaitingText>(),
    /** The sends whose end a box took already (`takeSendEnded`), by id. */
    endsTaken: new Set<string>(),
    /** The newest view, for a call to know what was there before it. */
    view: undefined as AttachmentsViewEncoded | undefined,
    /** How many views the main process pushed, so an answer older than a push is not followed. */
    pushes: 0,
  });

  const keeper = useMemo(() => {
    const { current } = work;
    return {
      /** Keeps an image attachment's bytes, to make its preview from. */
      hold: (id: string, image: Blob) => {
        current.images.set(id, image);
        setHeldIds(new Set(current.images.keys()));
      },
      /** Lets an attachment's bytes go once its preview is made, or none could be. */
      release: (id: string) => {
        current.images.delete(id);
        if (current.wholeRead === id) {
          current.wholeRead = null;
        }
        setHeldIds(new Set(current.images.keys()));
      },
      /** Draws the preview made of an attachment still shown. */
      draw: (id: string, preview: ArrayBuffer) => {
        const shown = current.view?.drafts.some((draft) =>
          draft.attachments.some((attachment) => attachment.id === id),
        );
        if (shown !== true || current.urls.has(id)) {
          return;
        }
        const bytes = new Uint8Array(preview);
        const kind = detectFileKind(bytes);
        current.urls.set(
          id,
          URL.createObjectURL(
            new Blob([bytes], kind === null ? {} : { type: fileContentTypes[kind] }),
          ),
        );
        setImageUrls(new Map(current.urls));
      },
      /**
       * Follows a new view: forgets the bytes, pictures and asks of
       * attachments gone from every draft (sent, removed, or the draft
       * dropped).
       */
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
        if (current.wholeRead !== null && !shown.has(current.wholeRead)) {
          current.wholeRead = null;
        }
        for (const asks of [current.asked, current.previewed]) {
          for (const id of asks) {
            if (!shown.has(id)) {
              asks.delete(id);
            }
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

  // The one listener of the main process's pushes: each is followed here at
  // once, so a call's answer read after it knows what it said.
  const onAttachmentsChanged = useCallback(
    (listener: (view: AttachmentsViewEncoded) => void) =>
      window.zeke.onAttachmentsChanged((pushed) => {
        work.current.pushes += 1;
        keeper.follow(pushed);
        listener(pushed);
      }),
    [keeper],
  );
  const { view, act } = useMainProcessView("attachments", getAttachments, onAttachmentsChanged);

  const actions = useMemo((): AttachmentActions => {
    const { current } = work;
    const call = async (made: () => Promise<AttachmentsViewEncoded>) => {
      const pushesBefore = current.pushes;
      const next = await act(made);
      // A push that came meanwhile is newer than this answer.
      if (current.pushes === pushesBefore) {
        keeper.follow(next);
      }
      return next;
    };
    /** Tells the main process a box took how the send `clientMessageId` ended. */
    const endTaken = (draft: DraftPlace, clientMessageId: string) => {
      current.endsTaken.add(clientMessageId);
      current.waiting.delete(clientMessageId);
      void call(() => window.zeke.clearAttachmentsSendEnded(draft, clientMessageId));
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
        const key = draftKeyOf(draft);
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
            if (file !== undefined && contentTypeToPreview(attachment) !== undefined) {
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
      send: async (draft, sentText, attachmentIds, alsoInChannel, typed) => {
        const key = draftKeyOf(draft);
        current.sendsOut.set(key, typed);
        try {
          let answer: AttachmentsSendAnswerEncoded | undefined;
          await call(async () => {
            answer = await window.zeke.sendWithAttachments(
              draft,
              sentText,
              attachmentIds,
              alsoInChannel,
            );
            return answer.view;
          });
          if (answer?.outcome === "queued") {
            return "queued";
          }
          if (answer?.outcome !== "waiting-for-files" || answer.clientMessageId === null) {
            return "not-queued";
          }
          const { clientMessageId } = answer;
          // It may have ended before this answer came: handled here then.
          const ended = draftAttachmentsOf(current.view, draft)?.sendEnded;
          if (ended?.clientMessageId === clientMessageId) {
            endTaken(draft, clientMessageId);
            return ended.queued ? "queued" : "not-queued";
          }
          current.waiting.set(clientMessageId, typed);
          return "waiting";
        } finally {
          current.sendsOut.delete(key);
        }
      },
      waitingText: (draft, clientMessageId) =>
        current.waiting.get(clientMessageId) ?? current.sendsOut.get(draftKeyOf(draft)),
      endOf: (draft, clientMessageId) => {
        if (current.endsTaken.has(clientMessageId)) {
          return { kind: "taken-before" };
        }
        const typed = current.waiting.get(clientMessageId);
        if (typed === undefined && current.sendsOut.has(draftKeyOf(draft))) {
          // The send's own answer is still out: it takes the end itself.
          return { kind: "taken-before" };
        }
        return typed === undefined ? { kind: "text-unknown" } : { kind: "typed", typed };
      },
      takeSendEnded: (draft, clientMessageId) => {
        if (!current.endsTaken.has(clientMessageId)) {
          endTaken(draft, clientMessageId);
        }
      },
    };
  }, [act, keeper]);

  // The bytes of each image, video or sound attachment, asked of the main
  // process when the window has no `File` for it (a video's or a sound's
  // whole, one at a time), and what is made of them: an image's preview or
  // a video's poster, drawn on the tile, and with a length, handed over
  // when the main process waits for it.
  useEffect(() => {
    const { current } = work;
    keeper.follow(view);
    const handOverNoPreview = (place: DraftPlace, id: string, wantsPreview: boolean) => {
      keeper.release(id);
      if (wantsPreview && !current.previewed.has(id)) {
        current.previewed.add(id);
        void act(() => window.zeke.setAttachmentPreview(place, id, null, null, null));
      }
    };
    for (const draft of view?.drafts ?? []) {
      const place = draft.draft;
      for (const attachment of draft.attachments) {
        const { id, kind, wantsPreview } = attachment;
        const contentType = contentTypeToPreview(attachment);
        // Too large or blocked, it shows as a file tile and never uploads: nothing to draw or make.
        if (
          contentType === undefined ||
          attachment.status === "too-large" ||
          attachment.status === "blocked"
        ) {
          continue;
        }
        if (current.previewed.has(id)) {
          continue;
        }
        // A sound has no picture in the tray: its bytes are read only for
        // the length its upload waits for. A video's poster is drawn
        // whether or not its upload waits.
        if (!wantsPreview && mediaFamilyOf(attachment.media) === "audio") {
          current.previewed.add(id);
          // Its whole read may be out: the slot goes, and its answer is let go.
          keeper.release(id);
          continue;
        }
        const image = heldIds.has(id) ? current.images.get(id) : undefined;
        if (image === undefined) {
          // Wait for an add still out for this draft: its answer brings the
          // `File`, and the main process may have no bytes to give for it.
          if (addsOut.has(draftKeyOf(place)) || current.asked.has(id)) {
            continue;
          }
          if (kind === null) {
            if (current.wholeRead !== null) {
              continue;
            }
            current.wholeRead = id;
          }
          current.asked.add(id);
          window.zeke.readAttachmentImage(place, id).then(
            (bytes) => {
              if (bytes === null) {
                // No bytes (too large, or too many pixels): an icon, and no preview.
                handOverNoPreview(place, id, wantsPreview);
              } else if (current.previewed.has(id)) {
                // Nothing waits for them any more (a sound whose upload stopped waiting).
                keeper.release(id);
              } else {
                keeper.hold(id, new Blob([new Uint8Array(bytes)], { type: contentType }));
              }
            },
            (error: unknown) => {
              console.error("Could not read an attached image", error);
              handOverNoPreview(place, id, wantsPreview);
            },
          );
          continue;
        }
        current.previewed.add(id);
        // A video's poster and length, and a sound's length, come from a
        // player of its own; a PDF's first page and page count from pdf.js.
        void madeOf(image, attachment).then(async ({ preview, durationMillis, pages }) => {
          keeper.release(id);
          if (preview !== null) {
            keeper.draw(id, preview.bytes);
          }
          if (wantsPreview) {
            await act(() =>
              window.zeke.setAttachmentPreview(
                place,
                id,
                preview?.bytes ?? null,
                preview?.width ?? null,
                preview?.height ?? null,
                durationMillis,
                pages,
              ),
            );
          }
        });
      }
    }
  }, [view, heldIds, addsOut, act, keeper]);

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
      if (isOutsideFileDrag(event.dataTransfer?.types)) {
        depth += 1;
        setDragging(true);
      }
    };
    const leave = (event: DragEvent) => {
      if (isOutsideFileDrag(event.dataTransfer?.types)) {
        depth = Math.max(0, depth - 1);
        if (depth === 0) {
          setDragging(false);
        }
      }
    };
    const over = (event: DragEvent) => {
      if (!isOutsideFileDrag(event.dataTransfer?.types)) {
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
      if (isOutsideFileDrag(event.dataTransfer?.types)) {
        event.preventDefault();
      }
      stop();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        stop();
      }
    };
    const stopFollowingInsideDrags = followInsideDrags(document);
    window.addEventListener("dragenter", enter);
    window.addEventListener("dragleave", leave);
    window.addEventListener("dragover", over);
    window.addEventListener("drop", drop);
    window.addEventListener("dragend", stop);
    window.addEventListener("keydown", escape);
    window.addEventListener("blur", stop);
    return () => {
      stopFollowingInsideDrags();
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
