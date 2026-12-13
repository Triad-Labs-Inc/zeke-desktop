import type {
  DocImageAdapter,
  DocLinkPreviewAdapter,
  DocLinkPreviewPicture,
} from "@zeke/doc-editor";
import type {
  EditorToNativeMessage,
  NativeToEditorMessage,
} from "../../src/lib/docEditorBridge.ts";
import { type DocLinkPreview, stillLoadingPreview } from "../../src/lib/docMediaModel.ts";

/**
 * The images and link previews the doc page draws, from the screen and
 * never the network (the page's Content-Security-Policy allows `data:`
 * images only): the editor's adapters ask the screen for an image's or a
 * picture's `data:` address and a link's preview (`imageRequested`,
 * `pictureRequested`, `linkPreviewRequested`), and draw what it answers.
 *
 * An image or a picture the screen could not give is asked for again
 * when it draws again (Retry, or a new copy of the doc) a little later: a
 * failed connection is not kept as "none". The addresses kept are bounded
 * so a long doc does not grow WKWebView's memory without end: past the
 * limits, the least recently drawn that nothing draws now go first, and
 * are asked for again if they draw again.
 */

/**
 * What an image that could not be read draws from: an empty `data:`
 * image, which never decodes, so the editor shows it as not loaded with
 * Retry. Nothing leaves the page for it.
 */
const unreadableImage = "data:image/gif;base64,";

/** How long after a failed read an image or a picture is asked for again when it draws again. */
const retryMs = 2_000;

/** How long the page waits for the screen's answer about a preview before it asks again. */
const previewAnswerMs = 20_000;

/** The images' `data:` addresses kept: about 24 MB of images, at most 60 of them. */
const imageLimits = { maxEntries: 60, maxChars: 32_000_000 } as const;

/** The previews' pictures: small, so more of them, in less. */
const pictureLimits = { maxEntries: 200, maxChars: 6_000_000 } as const;

interface Entry {
  /** The address the screen gave, or `null` while it gave none. */
  dataUrl: string | null;
  /** Whether a request is out: the screen is asked once at a time. */
  asking: boolean;
  /** When the screen last gave none, or `null`. */
  failedAt: number | null;
}

/**
 * The `data:` addresses of one kind of media, by key, as the editor reads
 * them during a render (`useSyncExternalStore`): a read that has nothing
 * asks the screen once (`ask`), and its answer tells the key's listeners.
 */
const createDataUrlStore = (limits: { readonly maxEntries: number; readonly maxChars: number }) => {
  /** In the order last read: the oldest first. */
  const entries = new Map<string, Entry>();
  const listeners = new Map<string, Set<() => void>>();
  let chars = 0;

  /** Forgets the least recently read addresses nothing draws now, until within the limits. */
  const trim = () => {
    for (const [key, entry] of entries) {
      if (entries.size <= limits.maxEntries && chars <= limits.maxChars) return;
      if (listeners.has(key) || entry.asking) continue;
      entries.delete(key);
      chars -= entry.dataUrl?.length ?? 0;
    }
  };

  return {
    /** What `key` draws from; `failed` after the screen gave none, until it is asked again. */
    read: (key: string, failed: string | null, ask: () => void): string | null => {
      let entry = entries.get(key);
      if (entry === undefined) {
        entry = { dataUrl: null, asking: false, failedAt: null };
      } else {
        entries.delete(key);
      }
      entries.set(key, entry);
      if (entry.dataUrl !== null) return entry.dataUrl;
      if (!entry.asking && (entry.failedAt === null || Date.now() - entry.failedAt >= retryMs)) {
        entry.asking = true;
        ask();
      }
      return entry.failedAt === null ? null : failed;
    },

    /** The screen answered `key`: an address, or `null` for none now. */
    answer: (key: string, dataUrl: string | null) => {
      const entry = entries.get(key) ?? { dataUrl: null, asking: false, failedAt: null };
      entry.asking = false;
      if (dataUrl === null) {
        // An address kept already stays: the screen only failed to read it again.
        if (entry.dataUrl !== null) return;
        entry.failedAt = Date.now();
      } else {
        chars += dataUrl.length - (entry.dataUrl?.length ?? 0);
        entry.dataUrl = dataUrl;
        entry.failedAt = null;
      }
      entries.set(key, entry);
      for (const listener of listeners.get(key) ?? []) listener();
      trim();
    },

    /** Listens for changes to `key` while something draws it; the answer stops it. */
    subscribe: (key: string, onChange: () => void) => {
      let set = listeners.get(key);
      if (set === undefined) {
        set = new Set();
        listeners.set(key, set);
      }
      set.add(onChange);
      return () => {
        set.delete(onChange);
        if (set.size === 0) listeners.delete(key);
        trim();
      };
    },
  };
};

const pictureKey = (pageId: string, picture: DocLinkPreviewPicture) => `${pageId}/${picture}`;

export const createPageMedia = (options: {
  /** Sends a message to the screen. */
  readonly send: (message: EditorToNativeMessage) => void;
  /** Whether the page may have the server read a pasted link's page: an editor's only. */
  readonly canResolve: () => boolean;
}) => {
  const { send } = options;
  const images = createDataUrlStore(imageLimits);
  const pictures = createDataUrlStore(pictureLimits);
  const previews = new Map<string, DocLinkPreview>();
  const previewWaiters = {
    read: new Map<string, Array<(preview: DocLinkPreview | null) => void>>(),
    resolve: new Map<string, Array<(preview: DocLinkPreview | null) => void>>(),
  };

  /** Asks the screen about `url`'s preview; a missing answer reads as still loading. */
  const askPreview = (kind: "read" | "resolve", url: string): Promise<DocLinkPreview | null> =>
    new Promise((resolve) => {
      const waiting = previewWaiters[kind];
      const list = waiting.get(url);
      let settled = false;
      const settle = (preview: DocLinkPreview | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(preview);
      };
      const timer = setTimeout(() => {
        const current = waiting.get(url)?.filter((each) => each !== settle) ?? [];
        if (current.length === 0) waiting.delete(url);
        else waiting.set(url, current);
        settle(kind === "read" ? stillLoadingPreview(url) : null);
      }, previewAnswerMs);
      if (list === undefined) {
        waiting.set(url, [settle]);
        send(
          kind === "read"
            ? { type: "linkPreviewRequested", url }
            : { type: "linkPreviewResolveRequested", url },
        );
      } else {
        list.push(settle);
      }
    });

  const imageAdapter: DocImageAdapter = {
    imageSrc: (imageId) =>
      images.read(imageId, unreadableImage, () => send({ type: "imageRequested", imageId })),
    subscribeImageSrc: images.subscribe,
    onTapImage: (image) => send({ type: "imageTapped", image }),
  };
  const readOnlyPreviews: DocLinkPreviewAdapter = {
    readLinkPreview: (url) => askPreview("read", url),
    getCachedPreview: (url) => previews.get(url),
    pictureSrc: (pageId, picture) =>
      pictures.read(pictureKey(pageId, picture), null, () =>
        send({ type: "pictureRequested", pageId, picture }),
      ),
    subscribePictureSrc: (pageId, picture, onChange) =>
      pictures.subscribe(pictureKey(pageId, picture), onChange),
  };
  const editingPreviews: DocLinkPreviewAdapter = {
    ...readOnlyPreviews,
    resolveLinkPreview: (url) =>
      options.canResolve() ? askPreview("resolve", url) : Promise.resolve(null),
  };

  return {
    imageAdapter,
    /** For anyone who may not edit: a pasted link is never read. */
    readOnlyPreviews,
    editingPreviews,

    /** A message from the screen: takes it when it answers about media, and says whether it did. */
    receive: (message: NativeToEditorMessage): boolean => {
      switch (message.type) {
        case "image":
          images.answer(message.imageId, message.dataUrl);
          return true;
        case "picture":
          pictures.answer(pictureKey(message.pageId, message.picture), message.dataUrl);
          return true;
        case "linkPreview": {
          const { preview } = message;
          if (preview !== null && preview.state !== "loading") previews.set(preview.url, preview);
          const waiting = previewWaiters[message.kind];
          const settles = waiting.get(message.url) ?? [];
          waiting.delete(message.url);
          for (const settle of settles) settle(preview);
          return true;
        }
        default:
          return false;
      }
    },
  };
};

export type PageMedia = ReturnType<typeof createPageMedia>;
