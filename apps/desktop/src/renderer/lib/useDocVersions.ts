import { docFormatVersion } from "@zeke/shared/docRules";
import { useCallback, useEffect, useRef, useState } from "react";
import * as Y from "yjs";
import type { DocEncoded, DocVersionDetailEncoded, DocVersionListEncoded } from "../../docsIpc.ts";

/**
 * One open doc's older versions, for its History panel. Versions are kept
 * in memory only, never in the cache.
 *
 * - The list loads each time the panel opens (`open`), newest first.
 * - Selecting a version reads its Yjs state and builds a `Y.Doc` of its
 *   own for a read-only preview. That `Y.Doc` is never the open doc's:
 *   nothing syncs it, nothing is sent from it, and it is destroyed when
 *   another version is selected, the preview closes, or the doc changes.
 * - Only the latest read is shown: an answer for a version no longer
 *   selected (or for a closed panel, or another doc) is dropped.
 * - `openAsNewDoc` makes a new Private doc of the person's own from a
 *   version; nothing here ever writes to the open doc.
 */

export type DocVersionSummaryEncoded = DocVersionListEncoded["versions"][number];

/** The selected version as the preview shows it. */
export type DocVersionPreview =
  | { readonly status: "loading"; readonly versionId: string }
  | { readonly status: "error"; readonly versionId: string; readonly message: string }
  | {
      readonly status: "ready";
      readonly versionId: string;
      readonly version: DocVersionSummaryEncoded;
      /** The version's own `Y.Doc`, for a `DocEditor` in `view` mode only. */
      readonly ydoc: Y.Doc;
    };

export type OpenAsNewDocAnswer =
  { readonly ok: true; readonly doc: DocEncoded } | { readonly ok: false; readonly error: string };

export interface DocVersionsController {
  readonly versions: ReadonlyArray<DocVersionSummaryEncoded>;
  /** Until the list's first answer since the panel opened. */
  readonly loading: boolean;
  readonly error: string | null;
  /** Reads the list again (Try again). */
  readonly reload: () => void;
  readonly selectedId: string | null;
  /** Previews a version, or closes the preview (`null`). */
  readonly select: (versionId: string | null) => void;
  readonly preview: DocVersionPreview | null;
  readonly openAsNewDoc: (versionId: string) => Promise<OpenAsNewDocAnswer>;
}

const listFailed = "Zeke could not load this doc's history.";
const readFailed = "Zeke could not open this version.";
const unreadable = "This version can't be shown.";
const tooNew = "This version was saved by a newer version of Zeke. Update Zeke to view it.";
const copyFailed = "Zeke could not open this version as a new doc. Try again in a moment.";

interface Listed {
  readonly key: string;
  readonly versions: ReadonlyArray<DocVersionSummaryEncoded>;
  readonly loaded: boolean;
  readonly error: string | null;
}

const noVersions: ReadonlyArray<DocVersionSummaryEncoded> = [];

const emptyFor = (key: string): Listed => ({
  key,
  versions: noVersions,
  loaded: false,
  error: null,
});

const bytesOf = (base64: string) => Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));

/** The version's own `Y.Doc`, or why it can't be shown. */
export const previewDocOf = (
  detail: DocVersionDetailEncoded,
): { readonly ydoc: Y.Doc } | { readonly error: string } => {
  if (detail.formatVersion > docFormatVersion) {
    return { error: tooNew };
  }
  const ydoc = new Y.Doc();
  try {
    Y.applyUpdate(ydoc, bytesOf(detail.snapshot));
    return { ydoc };
  } catch {
    ydoc.destroy();
    return { error: unreadable };
  }
};

const summaryOf = ({ snapshot: _snapshot, ...summary }: DocVersionDetailEncoded) => ({
  ...summary,
  _tag: "DocVersionSummary" as const,
});

export function useDocVersions({
  accountId,
  workspaceId,
  docId,
  open,
}: {
  accountId: string;
  workspaceId: string;
  docId: string;
  /** Whether the History panel is open: the list loads only then. */
  open: boolean;
}): DocVersionsController {
  const key = `${accountId} ${workspaceId} ${docId}`;
  const [loadRequest, setLoadRequest] = useState(0);
  // Each Try again reads a list of its own.
  const listKey = `${key} ${loadRequest}`;
  const [listed, setListed] = useState<Listed>(() => emptyFor(listKey));
  if ((!open || listed.key !== listKey) && (listed.loaded || listed.versions.length > 0)) {
    setListed(emptyFor(listKey));
  }

  useEffect(() => {
    if (!open) {
      return undefined;
    }
    let stopped = false;
    const settle = (next: Listed) => {
      if (!stopped) setListed(next);
    };
    window.zeke.listDocVersions(accountId, workspaceId, docId).then(
      (answer) =>
        settle(
          answer.status === "done"
            ? { key: listKey, versions: answer.value.versions, loaded: true, error: null }
            : { key: listKey, versions: noVersions, loaded: true, error: answer.message },
        ),
      () => settle({ key: listKey, versions: noVersions, loaded: true, error: listFailed }),
    );
    return () => {
      stopped = true;
    };
  }, [accountId, workspaceId, docId, open, listKey]);

  const reload = useCallback(() => setLoadRequest((current) => current + 1), []);

  // The preview, with the doc it belongs to; each read gets a new number.
  const [preview, setPreview] = useState<(DocVersionPreview & { readonly key: string }) | null>(
    null,
  );
  const lastRead = useRef(0);
  if (preview !== null && (!open || preview.key !== key)) {
    setPreview(null);
  }
  // A read still out when the panel closes, the doc changes or the page goes is dropped.
  const readsFor = open ? key : null;
  useEffect(() => {
    if (readsFor === null) {
      return undefined;
    }
    return () => {
      lastRead.current += 1;
    };
  }, [readsFor]);
  const previewDoc = preview?.status === "ready" ? preview.ydoc : null;
  // Each preview's `Y.Doc` is destroyed once it is not shown any more.
  useEffect(() => {
    return () => {
      previewDoc?.destroy();
    };
  }, [previewDoc]);

  const select = useCallback(
    (versionId: string | null) => {
      lastRead.current += 1;
      const read = lastRead.current;
      if (versionId === null) {
        setPreview(null);
        return;
      }
      setPreview({ key, status: "loading", versionId });
      const settle = (next: DocVersionPreview) => {
        if (read === lastRead.current) {
          setPreview({ ...next, key });
        } else if (next.status === "ready") {
          next.ydoc.destroy();
        }
      };
      window.zeke.getDocVersion(accountId, workspaceId, docId, versionId).then(
        (answer) => {
          if (read !== lastRead.current) return;
          if (answer.status === "error") {
            settle({ status: "error", versionId, message: answer.message });
            return;
          }
          const built = previewDocOf(answer.value);
          settle(
            "error" in built
              ? { status: "error", versionId, message: built.error }
              : { status: "ready", versionId, version: summaryOf(answer.value), ydoc: built.ydoc },
          );
        },
        () => settle({ status: "error", versionId, message: readFailed }),
      );
    },
    [accountId, workspaceId, docId, key],
  );

  const openAsNewDoc = useCallback(
    async (versionId: string): Promise<OpenAsNewDocAnswer> => {
      try {
        const answer = await window.zeke.copyDocVersion(accountId, workspaceId, docId, versionId);
        return answer.status === "done"
          ? { ok: true, doc: answer.value }
          : { ok: false, error: answer.message };
      } catch {
        return { ok: false, error: copyFailed };
      }
    },
    [accountId, workspaceId, docId],
  );

  const shown = open && listed.key === listKey ? listed : emptyFor(listKey);
  const shownPreview = open && preview !== null && preview.key === key ? preview : null;
  return {
    versions: shown.versions,
    loading: open && !shown.loaded,
    error: shown.error,
    reload,
    selectedId: shownPreview?.versionId ?? null,
    select,
    preview: shownPreview,
    openAsNewDoc,
  };
}
