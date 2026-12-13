import type { EditorToNativeMessage, NativeToEditorMessage } from "../lib/docEditorBridge.ts";
import type { DocMedia } from "./docMedia.ts";

/**
 * Answers what a doc's page asks about its images and link previews: an
 * image's or a picture's `data:` address, and a link's preview from the
 * doc's own list, read with the session (`docMedia.ts`). An editor's
 * pasted link has the server read its page (`resolve`), only while
 * `canResolve` says the person edits. Shared by the doc screen and a
 * version's read-only preview (Paper M18), which never resolves.
 *
 * Answers that come after `stop` go nowhere.
 */

/** What the link uses of the session's doc media. */
export type DocMediaLinkServices = Pick<
  DocMedia,
  "imageDataUrl" | "readLinkPreview" | "resolveLinkPreview" | "linkPreviewPicture"
> &
  Partial<Pick<DocMedia, "invalidateLinkPreviews">>;

export const createDocMediaLink = (options: {
  readonly docId: string;
  readonly media: DocMediaLinkServices;
  readonly send: (message: NativeToEditorMessage) => void;
  /** Whether the person may add a pasted link's preview now: an editor of a doc that takes edits. */
  readonly canResolve: () => boolean;
}) => {
  const { docId, media } = options;
  media.invalidateLinkPreviews?.(docId);
  let active = true;

  const answer = <A>(asked: Promise<A>, reply: (value: A | null) => NativeToEditorMessage) => {
    void asked.then(
      (value) => {
        if (active) options.send(reply(value));
      },
      () => {
        if (active) options.send(reply(null));
      },
    );
  };

  return {
    /**
     * A message from the page: answers it when it is about images or link
     * previews, and says whether it was.
     */
    receive: (message: EditorToNativeMessage): boolean => {
      switch (message.type) {
        case "imageRequested":
          answer(media.imageDataUrl(docId, message.imageId), (dataUrl) => ({
            type: "image",
            imageId: message.imageId,
            dataUrl,
          }));
          return true;
        case "linkPreviewRequested":
          answer(media.readLinkPreview(docId, message.url), (preview) => ({
            type: "linkPreview",
            kind: "read",
            url: message.url,
            preview,
          }));
          return true;
        case "linkPreviewResolveRequested":
          answer(
            options.canResolve()
              ? media.resolveLinkPreview(docId, message.url)
              : Promise.resolve(null),
            (preview) => ({ type: "linkPreview", kind: "resolve", url: message.url, preview }),
          );
          return true;
        case "pictureRequested":
          answer(media.linkPreviewPicture(docId, message.pageId, message.picture), (dataUrl) => ({
            type: "picture",
            pageId: message.pageId,
            picture: message.picture,
            dataUrl,
          }));
          return true;
        default:
          return false;
      }
    },

    /** The screen left: answers still out go nowhere. */
    stop: () => {
      active = false;
    },

    /** The screen showed again: answers go to the page once more. */
    start: () => {
      media.invalidateLinkPreviews?.(docId);
      active = true;
    },
  };
};

export type DocMediaLink = ReturnType<typeof createDocMediaLink>;
