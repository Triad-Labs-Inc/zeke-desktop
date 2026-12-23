import type { StudioDocumentAssetRef, StudioScope } from "@zeke/shared";
import { DocEditor, type DocEditorHandle, type DocImageAdapter } from "@zeke/doc-editor";
import { studioMaxDocumentTitleLength } from "@zeke/shared/studioDocumentContracts";
import { sameStudioScope } from "@zeke/shared/studioState";
import {
  type KeyboardEvent,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import * as Y from "yjs";
import type { StudioLibraryFileDocPreviewPayload } from "../../../studioIpc.ts";
import {
  base64ToBytes,
  dataUrlOf,
  studioDocSaveOps,
  studioDocTitleOf,
} from "../../lib/studioDocEditing.ts";
import { studioStore } from "../../lib/studioStore.ts";
import type { StudioStoreActions } from "../../lib/studioStoreTypes.ts";
import {
  dropPendingDocSave,
  isTransientPendingDocSaveError,
  saveBeforeWorkspaceSwitch,
  stashPendingDocSave,
  waitForClosingSave,
} from "../../lib/studioWorkspaceSwitch.ts";
import { cn } from "../../lib/utils.ts";
import {
  acceptOutsideFileDragOver,
  FileDropFrame,
  takeOutsideDroppedFiles,
} from "../file-drop.tsx";
import { StudioConflictBanner, StudioErrorBanner } from "./studio-document-banners.tsx";
import { StudioCopiedFromNote } from "./studio-copied-from-note.tsx";
import { StudioPublishBar } from "./studio-publish-bar.tsx";

/**
 * A private prose doc in Studio's preview pane (#441): the same editor a
 * Space doc uses (`@zeke/doc-editor`), on a `Y.Doc` of this window's own
 * made from the saved state, saved back into Studio's library as a new
 * version a moment after each edit, when the title is left, on ⌘S, before
 * publishing, before the app moves to another workspace and when the doc
 * closes. A version saved elsewhere (an agent's edit, a restore) replaces
 * what is shown when every edit here is saved; over an unsaved edit it is
 * a conflict, offering to reload.
 *
 * It is the person's alone and never leaves this computer, so everything a
 * shared doc has for others is absent rather than off: no comments, no
 * one else's carets, no Share, no link previews (a pasted link stays a
 * link). Its images are library files, drawn only from `data:` addresses
 * main read for the preview or from the bytes just added; nothing here
 * fetches. A copy that is no longer the latest opens read-only until it is
 * reloaded; earlier states are silent checkpoints, never shown as versions.
 */

/** How long after the last edit it saves. */
const saveDelayMs = 800;

type SaveStatus = "idle" | "saving" | "saved" | "unsaved";

interface LocalImages {
  readonly src: (imageId: string) => string | null;
  readonly set: (imageId: string, src: string) => void;
  readonly subscribe: (imageId: string, onChange: () => void) => () => void;
}

/** The doc's images by id, as `data:` addresses only; tells the editor when one arrives. */
const createLocalImages = (
  resolved: StudioLibraryFileDocPreviewPayload["resolvedAssets"],
): LocalImages => {
  const sources = new Map<string, string>();
  for (const [assetId, asset] of Object.entries(resolved)) {
    if (asset.dataUrl.startsWith("data:")) {
      sources.set(assetId, asset.dataUrl);
    }
  }
  const listeners = new Map<string, Set<() => void>>();
  return {
    src: (imageId) => sources.get(imageId) ?? null,
    set: (imageId, src) => {
      sources.set(imageId, src);
      for (const listener of listeners.get(imageId) ?? []) listener();
    },
    subscribe: (imageId, onChange) => {
      const held = listeners.get(imageId) ?? new Set();
      held.add(onChange);
      listeners.set(imageId, held);
      return () => {
        held.delete(onChange);
      };
    },
  };
};

/** What the editor shows of the saved version `payload`, read afresh. */
const openedFrom = (payload: StudioLibraryFileDocPreviewPayload) => {
  const ydoc = new Y.Doc();
  Y.applyUpdate(ydoc, base64ToBytes(payload.body.snapshot));
  return { ydoc, images: createLocalImages(payload.resolvedAssets) };
};

const openLink = (href: string) => {
  window.zeke
    .openMessageLink(href)
    .catch((error: unknown) => console.error("Could not open a link", error));
};

export const StudioDocEditor = memo(function StudioDocEditor({
  payload,
  readOnly,
  scope,
  onPatchDocument,
  onImportImage,
  onTakeTitleFocus,
  onReloadLatest,
}: {
  readonly payload: StudioLibraryFileDocPreviewPayload;
  /** A copy that is no longer the latest: shown read-only until reloaded. */
  readonly readOnly: boolean;
  readonly scope: StudioScope | null;
  readonly onPatchDocument: StudioStoreActions["patchDocument"];
  readonly onImportImage: StudioStoreActions["importDocImage"];
  /** The doc New doc just made takes the caret into its title, once. */
  readonly onTakeTitleFocus: StudioStoreActions["takeTitleFocus"];
  readonly onReloadLatest: () => Promise<void>;
}) {
  const fileId = payload.fileId;
  // The state this editor opened with; a preview of our own save, read
  // back, never replaces what is being typed (see the outside versions below).
  const [{ ydoc, images }, setOpened] = useState(() => openedFrom(payload));
  // The workspace the doc was opened in: its saves go there or nowhere.
  const [docScope] = useState(() => scope ?? undefined);
  const editorRef = useRef<DocEditorHandle>(null);
  const titleRef = useRef<HTMLTextAreaElement>(null);

  const [title, setTitle] = useState(payload.title);
  const [status, setStatus] = useState<SaveStatus>("idle");
  const [conflict, setConflict] = useState<{
    readonly message: string;
    readonly latestVersionNumber: number | undefined;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);

  // What the next save sends and against which version, kept out of
  // React state so a save never renders the editor.
  const latest = useRef({ title, onPatchDocument, onImportImage });
  useLayoutEffect(() => {
    latest.current = { title, onPatchDocument, onImportImage };
  });
  const baseVersionNumber = useRef(payload.versionNumber);
  const savedTitle = useRef(payload.title);
  const newAssets = useRef<Array<StudioDocumentAssetRef>>([]);
  const changes = useRef(0);
  const savedChanges = useRef(0);
  // Once another version was saved first, nothing more is saved over it.
  const blocked = useRef(false);
  const chain = useRef<Promise<boolean>>(Promise.resolve(true));
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedYdoc = useRef<Y.Doc | null>(null);

  const runSave = useCallback(async (): Promise<boolean> => {
    if (readOnly || changes.current === savedChanges.current) {
      return true;
    }
    if (blocked.current) {
      return false;
    }
    const upTo = changes.current;
    const sentAssets = [...newAssets.current];
    const ops = studioDocSaveOps({
      title: latest.current.title,
      savedTitle: savedTitle.current,
      newAssets: sentAssets,
      snapshot: Y.encodeStateAsUpdate(ydoc),
    });
    const base = baseVersionNumber.current;
    const request = {
      fileId,
      ...(base === null ? {} : { expectedBaseVersionNumber: base }),
      ops,
    };
    setStatus("saving");
    // This save carries the whole doc, so an older held one is spent.
    if (docScope !== undefined) {
      dropPendingDocSave(docScope, fileId);
    }
    let answer = await latest.current.onPatchDocument(request, docScope);
    if (
      !answer.ok &&
      isTransientPendingDocSaveError(answer.error) &&
      docScope !== undefined &&
      changes.current === upTo &&
      sameStudioScope(studioStore.getState().scope, docScope)
    ) {
      // The doc's own workspace is already active again: retry once inside
      // the save chain, so the base version and saved count move with it
      // before any preview refresh is compared against them.
      answer = await latest.current.onPatchDocument(request, docScope);
    }
    if (!answer.ok) {
      if (isTransientPendingDocSaveError(answer.error) && docScope !== undefined) {
        // The workspace moved (or none is active for a moment) before this
        // save arrived: it is held and sent when the doc's own workspace is
        // active. When edits were made since, a newer save of the whole doc
        // follows on `chain` and holding this one would race it.
        if (changes.current === upTo) {
          stashPendingDocSave(docScope, request);
        }
      } else if (answer.error === "version_conflict") {
        blocked.current = true;
        setConflict({
          message: answer.message,
          latestVersionNumber: answer.latestVersion?.versionNumber,
        });
      } else {
        setError(answer.message);
      }
      setStatus("unsaved");
      return false;
    }
    baseVersionNumber.current = answer.data.version.versionNumber;
    savedTitle.current = answer.data.document.title;
    newAssets.current = newAssets.current.filter((asset) => !sentAssets.includes(asset));
    savedChanges.current = upTo;
    if (docScope !== undefined) {
      dropPendingDocSave(docScope, fileId);
    }
    setError(null);
    setStatus(changes.current === upTo ? "saved" : "saving");
    return true;
  }, [docScope, fileId, readOnly, ydoc]);

  /** Saves every edit made so far, after any save already on its way; answers whether it did. */
  const save = useCallback((): Promise<boolean> => {
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    const next = chain.current.then(runSave, runSave);
    chain.current = next;
    return next;
  }, [runSave]);

  const changed = useCallback(() => {
    if (readOnly) {
      return;
    }
    changes.current += 1;
    if (!blocked.current) {
      setStatus("saving");
    }
    if (timer.current !== null) {
      clearTimeout(timer.current);
    }
    timer.current = setTimeout(() => {
      timer.current = null;
      void save();
    }, saveDelayMs);
  }, [readOnly, save]);

  useEffect(() => {
    const onUpdate = () => changed();
    ydoc.on("update", onUpdate);
    return () => ydoc.off("update", onUpdate);
  }, [ydoc, changed]);

  // Leaving the window, or the doc closing, saves what is left.
  useEffect(() => {
    const onBlur = () => void save();
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("blur", onBlur);
      waitForClosingSave(save());
    };
  }, [save]);

  useEffect(() => saveBeforeWorkspaceSwitch(save), [save]);

  // A Y.Doc replaced by an outside version, or the closed doc's, is done
  // with once the last save of it (queued by the effect above) has read it.
  // StrictMode runs this cleanup and the effect again at once on the same
  // Y.Doc, which is then still shown and must stay alive.
  useEffect(() => {
    mountedYdoc.current = ydoc;
    const destroyIfUnmounted = () => {
      if (mountedYdoc.current !== ydoc) {
        ydoc.destroy();
      }
    };
    return () => {
      if (mountedYdoc.current === ydoc) {
        mountedYdoc.current = null;
      }
      void chain.current.then(destroyIfUnmounted, destroyIfUnmounted);
    };
  }, [ydoc]);

  // A newer version saved elsewhere, once every save of ours has answered
  // (ours are never newer than the base they leave). With nothing unsaved
  // here it replaces what is shown, and the next save builds on it.
  useEffect(() => {
    if (readOnly) {
      return undefined;
    }
    let replaced = false;
    const consider = () => {
      const base = baseVersionNumber.current;
      if (
        replaced ||
        payload.versionNumber === null ||
        base === null ||
        payload.versionNumber <= base
      ) {
        return;
      }
      if (blocked.current || changes.current !== savedChanges.current) {
        blocked.current = true;
        if (timer.current !== null) {
          clearTimeout(timer.current);
          timer.current = null;
        }
        setConflict({
          message: "This doc changed while you were editing.",
          latestVersionNumber: payload.versionNumber,
        });
        setStatus("unsaved");
        return;
      }
      baseVersionNumber.current = payload.versionNumber;
      savedTitle.current = payload.title;
      newAssets.current = [];
      setOpened(openedFrom(payload));
      setTitle(payload.title);
    };
    void chain.current.then(consider, consider);
    return () => {
      replaced = true;
    };
  }, [payload, readOnly]);

  useEffect(() => {
    if (!readOnly && onTakeTitleFocus(fileId)) {
      titleRef.current?.focus();
      titleRef.current?.select();
    }
  }, [fileId, readOnly, onTakeTitleFocus]);

  const imageAdapter = useMemo<DocImageAdapter>(() => {
    const shown = { imageSrc: images.src, subscribeImageSrc: images.subscribe };
    if (readOnly) {
      return shown;
    }
    return {
      ...shown,
      uploadImage: async (file, { signal }) => {
        const answer = await latest.current.onImportImage(
          { name: file.name ?? "image", bytes: file.bytes },
          docScope,
        );
        if (!answer.ok) {
          throw new Error(answer.message);
        }
        if (signal.aborted) {
          throw new DOMException("The image was not added.", "AbortError");
        }
        const { libraryFileId, mimeType, width, height } = answer.data;
        const assetId = crypto.randomUUID();
        newAssets.current.push({ assetId, libraryFileId, mimeType });
        images.set(assetId, dataUrlOf(mimeType, file.bytes));
        return { id: assetId, width, height };
      },
    };
  }, [docScope, images, readOnly]);

  const onTitleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) {
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      editorRef.current?.focus("start");
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      void save();
    }
  };

  const reloadLatest = () => {
    void onReloadLatest();
  };

  return (
    <div
      data-testid="studio-doc-editor"
      className="flex min-h-0 flex-1 flex-col"
      onKeyDown={onKeyDown}
    >
      <StudioCopiedFromNote fileId={fileId} scope={scope} />
      {/* Publishing reads the latest saved version, so only it offers to. */}
      {readOnly ? null : (
        <StudioPublishBar
          fileId={fileId}
          documentKind="doc"
          title={studioDocTitleOf(title) || "Untitled"}
          scope={scope}
          status={<SaveWord status={status} />}
          onBeforePublish={save}
        />
      )}
      {conflict === null ? null : (
        <StudioConflictBanner
          documentNoun="doc"
          message={conflict.message}
          latestVersionNumber={conflict.latestVersionNumber}
          onReloadLatest={reloadLatest}
          onReapplyEdit={null}
          onDismiss={() => setConflict(null)}
        />
      )}
      {error === null ? null : (
        <StudioErrorBanner documentNoun="doc" message={error} onDismiss={() => setError(null)} />
      )}
      <div
        onDragOver={readOnly ? undefined : acceptOutsideFileDragOver}
        onDrop={
          readOnly
            ? undefined
            : (event) => {
                const files = takeOutsideDroppedFiles(event);
                if (files !== null) {
                  editorRef.current?.uploadImages(files);
                }
              }
        }
        className="relative flex min-h-0 flex-1 flex-col"
      >
        {readOnly ? null : <FileDropFrame />}
        <div className="min-h-0 flex-1 overflow-y-auto px-6 pt-7 pb-24">
          <article className="mx-auto flex w-full max-w-[680px] flex-col gap-4">
            {readOnly ? (
              <h1 className={titleClass}>{studioDocTitleOf(title) || "Untitled"}</h1>
            ) : (
              <h1 className="flex">
                <textarea
                  ref={titleRef}
                  aria-label="Title"
                  rows={1}
                  value={title}
                  placeholder="Untitled"
                  maxLength={studioMaxDocumentTitleLength}
                  spellCheck={false}
                  onChange={(event) => {
                    setTitle(event.target.value.replace(/\n/g, " "));
                    changed();
                  }}
                  onBlur={() => void save()}
                  onKeyDown={onTitleKeyDown}
                  className={cn(
                    titleClass,
                    "resize-none overflow-hidden bg-transparent outline-none field-sizing-content placeholder:text-muted-foreground/50",
                  )}
                />
              </h1>
            )}
            <DocEditor
              key={ydoc.guid}
              ydoc={ydoc}
              mode={readOnly ? "view" : "edit"}
              editorRef={editorRef}
              onOpenLink={openLink}
              showComments={false}
              imageAdapter={imageAdapter}
            />
          </article>
        </div>
      </div>
    </div>
  );
});

const titleClass =
  "w-full font-display text-[34px]/[42px] font-bold tracking-[-0.01em] text-foreground wrap-anywhere";

/** Saving, saved, or (E28b) the change Studio could not save. */
function SaveWord({ status }: { status: SaveStatus }) {
  if (status === "idle") {
    return null;
  }
  return (
    <span
      role="status"
      data-testid="studio-doc-save-word"
      className={cn("shrink-0", status === "unsaved" && "font-medium text-mention")}
    >
      {status === "saving" ? "Saving…" : status === "saved" ? "Saved" : "Not saved"}
    </span>
  );
}
