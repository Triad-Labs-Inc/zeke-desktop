import { NodeViewWrapper, ReactNodeViewRenderer, type ReactNodeViewProps } from "@tiptap/react";
import { blockIdOf, DocLinkPreview, isSafeDocLinkUrl } from "@zeke/doc-format";
import { useEffect, useState, type MouseEvent } from "react";
import { CloseIcon, LinkIcon } from "./icons.tsx";
import { deleteNodeAt } from "./mediaCommands.ts";
import { useDocMedia, usePictureSrc } from "./mediaContext.ts";
import type { DocLinkPreviewAdapter, DocLinkPreviewData } from "./mediaTypes.ts";

/**
 * A link's preview card in the body, from boards b20IB and b20QJ: the
 * site's icon and name, the page's title and description, and its picture,
 * in a plain 1px-bordered card. While editing, `×` removes the card alone;
 * the link in the text stays. A link with no preview shows as a quiet row.
 */

type PreviewState =
  | { readonly url: string; readonly status: "loading" }
  | { readonly url: string; readonly status: "ready"; readonly data: DocLinkPreviewData }
  | { readonly url: string; readonly status: "unavailable" };

const stateOf = (
  url: string,
  data: DocLinkPreviewData | null | undefined,
  adapter: DocLinkPreviewAdapter | undefined,
): PreviewState => {
  if (adapter === undefined || url === "" || data === null) return { url, status: "unavailable" };
  if (data === undefined || data.state === "loading") return { url, status: "loading" };
  return data.state === "ready" ? { url, status: "ready", data } : { url, status: "unavailable" };
};

// One request per link and adapter at a time, however many cards show it.
const inFlight = new WeakMap<
  DocLinkPreviewAdapter,
  Map<string, Promise<DocLinkPreviewData | null>>
>();

export const resolvePreviewOnce = (
  adapter: DocLinkPreviewAdapter,
  url: string,
): Promise<DocLinkPreviewData | null> => {
  let pending = inFlight.get(adapter);
  if (pending === undefined) {
    pending = new Map();
    inFlight.set(adapter, pending);
  }
  const running = pending.get(url);
  if (running !== undefined) return running;
  const map = pending;
  const request = adapter
    .resolveLinkPreview(url)
    .catch(() => null)
    .finally(() => {
      map.delete(url);
    });
  map.set(url, request);
  return request;
};

/** While the server still reads a page, it is asked again this often, this many times. */
const loadingRetryMs = 1500;
const loadingRetries = 4;

const useLinkPreview = (adapter: DocLinkPreviewAdapter | undefined, url: string) => {
  const [state, setState] = useState<PreviewState>(() =>
    stateOf(url, adapter?.getCachedPreview?.(url), adapter),
  );
  const current =
    state.url === url ? state : stateOf(url, adapter?.getCachedPreview?.(url), adapter);
  const needsRequest = current.status === "loading";

  useEffect(() => {
    if (!needsRequest || adapter === undefined) return undefined;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = (tries: number) => {
      void resolvePreviewOnce(adapter, url).then((data) => {
        if (!live) return;
        const next = stateOf(url, data, adapter);
        if (next.status === "loading" && tries < loadingRetries) {
          timer = setTimeout(() => ask(tries + 1), loadingRetryMs * (tries + 1));
          return;
        }
        setState(next.status === "loading" ? { url, status: "unavailable" } : next);
      });
    };
    ask(0);
    return () => {
      live = false;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [adapter, url, needsRequest]);

  return current;
};

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
};

export function DocLinkPreviewView({ node, editor, getPos }: ReactNodeViewProps) {
  const media = useDocMedia();
  const url = typeof node.attrs["url"] === "string" ? node.attrs["url"] : "";
  const safe = isSafeDocLinkUrl(url);
  const adapter = media.linkPreviewAdapter;
  const preview = useLinkPreview(adapter, safe ? url : "");
  const ready = preview.status === "ready" ? preview.data : null;
  const iconSrc = usePictureSrc(adapter, ready?.pageId ?? null, "icon", ready?.hasIcon === true);
  const imageSrc = usePictureSrc(adapter, ready?.pageId ?? null, "image", ready?.hasImage === true);
  const [brokenPictures, setBrokenPictures] = useState<ReadonlySet<string>>(new Set());
  const pictureShown = (src: string | null): src is string =>
    src !== null && !brokenPictures.has(src);
  const markBroken = (src: string) => setBrokenPictures((broken) => new Set(broken).add(src));

  const open = (event: MouseEvent) => {
    // The editor never navigates: the app opens the link, after asking if it must.
    event.preventDefault();
    event.stopPropagation();
    if (safe) media.onOpenLink?.(url);
  };

  const remove = () => {
    const pos = getPos();
    if (typeof pos === "number") deleteNodeAt(editor, pos);
  };

  const removeButton =
    media.mode === "edit" ? (
      <button
        type="button"
        className="zeke-doc-link-preview__remove"
        aria-label="Remove preview"
        title="Remove preview"
        data-media-control=""
        onClick={remove}
      >
        <CloseIcon />
      </button>
    ) : null;

  return (
    <NodeViewWrapper
      className="zeke-doc-link-preview"
      data-block-id={blockIdOf(node) ?? undefined}
      data-status={preview.status}
    >
      {preview.status === "loading" ? (
        <div
          className="zeke-doc-link-preview__card"
          aria-busy="true"
          aria-label="Loading link preview"
        >
          <div className="zeke-doc-link-preview__text">
            <span className="zeke-doc-link-preview__skeleton" data-line="site" />
            <span className="zeke-doc-link-preview__skeleton" data-line="title" />
            <span className="zeke-doc-link-preview__skeleton" data-line="description" />
          </div>
        </div>
      ) : ready !== null ? (
        <a
          className="zeke-doc-link-preview__card"
          href={safe ? url : undefined}
          rel="noopener noreferrer"
          data-media-control=""
          onClick={open}
          onAuxClick={open}
        >
          <span className="zeke-doc-link-preview__text">
            <span className="zeke-doc-link-preview__site">
              {pictureShown(iconSrc) ? (
                <img
                  className="zeke-doc-link-preview__icon"
                  src={iconSrc}
                  alt=""
                  draggable={false}
                  onError={() => markBroken(iconSrc)}
                />
              ) : null}
              <span className="zeke-doc-link-preview__site-name">
                {ready.siteName ?? hostOf(url)}
              </span>
            </span>
            <span className="zeke-doc-link-preview__title">{ready.title ?? url}</span>
            {ready.description === undefined ? null : (
              <span className="zeke-doc-link-preview__description">{ready.description}</span>
            )}
          </span>
          {pictureShown(imageSrc) ? (
            <img
              className="zeke-doc-link-preview__image"
              src={imageSrc}
              alt=""
              draggable={false}
              onError={() => markBroken(imageSrc)}
            />
          ) : null}
        </a>
      ) : (
        <a
          className="zeke-doc-link-preview__row"
          href={safe ? url : undefined}
          rel="noopener noreferrer"
          data-media-control=""
          onClick={open}
          onAuxClick={open}
        >
          <LinkIcon />
          <span className="zeke-doc-link-preview__url">{url === "" ? "Link preview" : url}</span>
        </a>
      )}
      {removeButton}
    </NodeViewWrapper>
  );
}

/** `DocLinkPreview` drawn by {@link DocLinkPreviewView}; the schema stays `@zeke/doc-format`'s. */
export const DocLinkPreviewWithView = DocLinkPreview.extend({
  addNodeView() {
    return ReactNodeViewRenderer(DocLinkPreviewView, {
      stopEvent: ({ event }) =>
        event.target instanceof Element && event.target.closest("[data-media-control]") !== null,
    });
  },
});
