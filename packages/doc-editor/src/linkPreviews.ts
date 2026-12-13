import type { DocLinkPreviewAdapter, DocLinkPreviewData } from "./mediaTypes.ts";

/**
 * One request per link, adapter and kind at a time, however many cards
 * show the link. Reading (any role) and resolving (an editor's paste) are
 * kept apart: a card never makes the server read a page.
 */

type Requests = WeakMap<DocLinkPreviewAdapter, Map<string, Promise<DocLinkPreviewData | null>>>;

const reads: Requests = new WeakMap();
const resolves: Requests = new WeakMap();

const once = (
  requests: Requests,
  adapter: DocLinkPreviewAdapter,
  url: string,
  ask: () => Promise<DocLinkPreviewData | null>,
): Promise<DocLinkPreviewData | null> => {
  let pending = requests.get(adapter);
  if (pending === undefined) {
    pending = new Map();
    requests.set(adapter, pending);
  }
  const running = pending.get(url);
  if (running !== undefined) return running;
  const map = pending;
  const request = ask()
    .catch(() => null)
    .finally(() => {
      map.delete(url);
    });
  map.set(url, request);
  return request;
};

/** The preview the server already has for `url`, for a card: never fetches the page. */
export const readPreviewOnce = (
  adapter: DocLinkPreviewAdapter,
  url: string,
): Promise<DocLinkPreviewData | null> =>
  once(reads, adapter, url, () => adapter.readLinkPreview(url));

/** Has the server read `url` now, for an editor's pasted link; `null` without `resolveLinkPreview`. */
export const resolvePreviewOnce = (
  adapter: DocLinkPreviewAdapter,
  url: string,
): Promise<DocLinkPreviewData | null> =>
  once(resolves, adapter, url, () => adapter.resolveLinkPreview?.(url) ?? Promise.resolve(null));
