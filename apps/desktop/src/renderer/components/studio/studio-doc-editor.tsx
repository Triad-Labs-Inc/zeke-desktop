import type { StudioDocumentAssetRef, StudioScope } from "@zeke/shared";
import { DocEditor, type DocEditorHandle, type DocImageAdapter } from "@zeke/doc-editor";
import { docUpdateContains, mergeIntoOpenDoc } from "@zeke/doc-format/docMerge";
import { mergeIntoEditor } from "@zeke/doc-format/docMergeEditor";
import {
  studioMaxDocumentTitleLength,
  type StudioDocumentPatchRequest,
} from "@zeke/shared/studioDocumentContracts";
import { studioDocBodyOf } from "@zeke/shared/studioDocs";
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
import {
  openStudioDocRun,
  studioDocChangeMarks,
  studioDocPublishNotes,
  useStudioDocRuns,
} from "../../lib/studioDocRuns.ts";
import { studioStore } from "../../lib/studioStore.ts";
import type { StudioStoreActions } from "../../lib/studioStoreTypes.ts";
import {
  isDocSaveHeld,
  isTransientPendingDocSaveError,
  saveBeforeWorkspaceSwitch,
  stashPendingDocSave,
  takePendingDocSave,
  waitForClosingSave,
} from "../../lib/studioWorkspaceSwitch.ts";
import { cn } from "../../lib/utils.ts";
import {
  acceptOutsideFileDragOver,
  FileDropFrame,
  takeOutsideDroppedFiles,
} from "../file-drop.tsx";
import { StudioErrorBanner } from "./studio-document-banners.tsx";
import { StudioCopiedFromNote } from "./studio-copied-from-note.tsx";
import { StudioDocAgentBar } from "./studio-doc-agent-bar.tsx";
import { openStudioDocLink, studioDocTitleClass } from "./studio-doc-parts.ts";
import { StudioDocumentHeader } from "./studio-publish-bar.tsx";

/**
 * A private prose doc in Studio's preview pane (#441): the same editor a
 * Space doc uses (`@zeke/doc-editor`), on a `Y.Doc` of this window's own
 * made from the saved state, saved back into Studio's library as a new
 * version a moment after each edit, when the title is left, on ⌘S, before
 * publishing, before the app moves to another workspace and when the doc
 * closes. A version saved elsewhere (an agent's edit, a restore) is merged
 * into the open `Y.Doc`, edits not saved yet or not, so the caret and the
 * person's undo history stay; and Main merges what is saved here into
 * whatever the file holds by then. Nobody's save is ever refused for
 * another's, so there is no conflict to show.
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

/** The origin of what is merged into the open doc: no edit of the person's, so nothing to save. */
const savedElsewhere = Symbol("saved elsewhere");

type SaveStatus = "idle" | "saving" | "saved" | "unsaved";

interface LocalImages {
  readonly src: (imageId: string) => string | null;
  /** Shows `src`, read from the library file `libraryFileId`. */
  readonly set: (imageId: string, src: string, libraryFileId: string) => void;
  /** Takes the pictures of `payload`, and lets go of one whose id names another file by now. */
  readonly take: (payload: DocPictures) => void;
  readonly subscribe: (imageId: string, onChange: () => void) => () => void;
}

type DocPictures = Pick<StudioLibraryFileDocPreviewPayload, "assets" | "resolvedAssets">;

/** The doc's images by id, as `data:` addresses only; tells the editor when one arrives. */
const createLocalImages = (payload: DocPictures): LocalImages => {
  const sources = new Map<string, { readonly src: string; readonly libraryFileId: string }>();
  const listeners = new Map<string, Set<() => void>>();
  const tell = (imageId: string) => {
    for (const listener of listeners.get(imageId) ?? []) listener();
  };
  const set = (imageId: string, src: string, libraryFileId: string) => {
    sources.set(imageId, { src, libraryFileId });
    tell(imageId);
  };
  const take = ({ assets, resolvedAssets }: DocPictures) => {
    for (const { assetId, libraryFileId } of assets) {
      const held = sources.get(assetId);
      const dataUrl = resolvedAssets[assetId]?.dataUrl;
      if (dataUrl?.startsWith("data:") === true) {
        if (held?.src !== dataUrl) set(assetId, dataUrl, libraryFileId);
      } else if (held !== undefined && held.libraryFileId !== libraryFileId) {
        // The file it names now can't be read: better none than another one's picture.
        sources.delete(assetId);
        tell(assetId);
      }
    }
  };
  take(payload);
  return {
    src: (imageId) => sources.get(imageId)?.src ?? null,
    set,
    take,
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
  return { ydoc, images: createLocalImages(payload) };
};

export const StudioDocEditor = memo(function StudioDocEditor({
  payload,
  readOnly,
  scope,
  onPatchDocument,
  onImportImage,
  onTakeTitleFocus,
  onTakeTextFocus,
  onRefreshLatest,
  onReportUnsaved,
}: {
  readonly payload: StudioLibraryFileDocPreviewPayload;
  /** A copy that is no longer the latest: shown read-only until reloaded. */
  readonly readOnly: boolean;
  readonly scope: StudioScope | null;
  readonly onPatchDocument: StudioStoreActions["patchDocument"];
  readonly onImportImage: StudioStoreActions["importDocImage"];
  /** The doc New doc just made takes the caret into its title, once. */
  readonly onTakeTitleFocus: StudioStoreActions["takeTitleFocus"];
  /** The doc Edit just opened takes the caret into its text, once. */
  readonly onTakeTextFocus: StudioStoreActions["takeTextFocus"];
  /** Reads the latest saved version again, in place. */
  readonly onRefreshLatest: () => Promise<void>;
  /** Says what the closed doc could not save. */
  readonly onReportUnsaved: StudioStoreActions["reportUnsaved"];
}) {
  const fileId = payload.fileId;
  const [{ ydoc, images }, setOpened] = useState(() => openedFrom(payload));
  // The workspace the doc was opened in: its saves go there or nowhere.
  const [docScope] = useState(() => scope ?? undefined);
  const editorRef = useRef<DocEditorHandle>(null);
  const titleRef = useRef<HTMLTextAreaElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const agents = useStudioDocRuns(readOnly ? undefined : docScope, fileId, payload.versionId);
  const changeMarks = useMemo(() => studioDocChangeMarks(agents), [agents]);
  const publishNotes = useMemo(() => studioDocPublishNotes(agents), [agents]);
  /**
   * What the person reads stays where it is on the screen. At the very top it
   * may move down instead, or the bar would cover the title.
   */
  const keepPlace = useCallback((by: number) => {
    if (scroller.current !== null && scroller.current.scrollTop > 0) {
      scroller.current.scrollTop += by;
    }
  }, []);
  const scrollToChange = useCallback((runId: string) => {
    editorRef.current?.scrollToChange(runId);
  }, []);
  /** Typing puts the page back to normal: no earlier wording between the lines. */
  const hideEarlierWording = useCallback(() => {
    if (docScope !== undefined) openStudioDocRun(docScope, fileId, null);
  }, [docScope, fileId]);

  const [title, setTitle] = useState(payload.title);
  const [status, setStatus] = useState<SaveStatus>("idle");
  const [error, setError] = useState<string | null>(null);

  // What the next save sends and the saved version it builds on, kept out
  // of React state so a save never renders the editor.
  const callbacks = { onPatchDocument, onImportImage, onRefreshLatest, onReportUnsaved };
  const latest = useRef({ title, ...callbacks });
  useLayoutEffect(() => {
    latest.current = { title, ...callbacks };
  });
  const baseVersionNumber = useRef(payload.versionNumber);
  const savedTitle = useRef(payload.title);
  const savedSnapshot = useRef(payload.body.snapshot);
  const savedAssets = useRef(payload.assets);
  const newAssets = useRef<Array<StudioDocumentAssetRef>>([]);
  /** The last save taken over from one held, whose edits are in this doc by now. */
  const takenSave = useRef<StudioDocumentPatchRequest>(undefined);
  /** Whether what the last save could not send is held for the doc's own workspace. */
  const isHeld = useRef(false);
  const changes = useRef(0);
  const savedChanges = useRef(0);
  const chain = useRef<Promise<boolean>>(Promise.resolve(true));
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedYdoc = useRef<Y.Doc | null>(null);

  // `changed` saves later and a save may change the doc, so each needs the other.
  const saveLater = useRef<() => void>(() => undefined);
  const changed = useCallback(() => {
    if (readOnly) {
      return;
    }
    changes.current += 1;
    setStatus("saving");
    saveLater.current();
  }, [readOnly]);

  /** Merges a saved state into what is shown. What it had to put back itself is one more edit. */
  const mergeIn = useCallback(
    (snapshot: string) => {
      const update = base64ToBytes(snapshot);
      const editor = editorRef.current?.getEditor();
      // The last save of a doc that closed is answered with no editor left.
      const isRepaired =
        editor === undefined || editor.isDestroyed
          ? mergeIntoOpenDoc(ydoc, update, savedElsewhere)
          : mergeIntoEditor(editor, update, savedElsewhere);
      if (isRepaired) {
        changed();
      }
    },
    [changed, ydoc],
  );

  /** Shows `next` for a title the person has not changed since it was `known`. */
  const takeTitle = useCallback((next: string, known: string) => {
    if (studioDocTitleOf(latest.current.title) === studioDocTitleOf(known)) {
      latest.current = { ...latest.current, title: next };
      setTitle(next);
    }
  }, []);

  /**
   * Takes a held save, maybe of an editor of this doc that closed, into this
   * one's own next save. Answers it, to be held again when that one fails.
   */
  const takeHeldSave = useCallback(() => {
    const held = docScope === undefined ? undefined : takePendingDocSave(docScope, fileId);
    if (held === undefined || held === takenSave.current) {
      return held;
    }
    takenSave.current = held;
    for (const op of held.ops) {
      if (op.op === "merge_body") {
        const body = studioDocBodyOf(op.body);
        if (body !== null) mergeIn(body.snapshot);
      } else if (op.op === "upsert_asset") {
        if (!newAssets.current.some(({ assetId }) => assetId === op.asset.assetId)) {
          newAssets.current.push(op.asset);
        }
      }
    }
    // Of two, the one typed last.
    const heldTitle = held.ops.findLast((op) => op.op === "set_title");
    if (heldTitle !== undefined) takeTitle(heldTitle.title, savedTitle.current);
    return held;
  }, [docScope, fileId, mergeIn, takeTitle]);

  const runSave = useCallback(async (): Promise<boolean> => {
    if (readOnly || changes.current === savedChanges.current) {
      return true;
    }
    const held = takeHeldSave();
    const upTo = changes.current;
    const sentTitle = latest.current.title;
    const sentAssets = [...newAssets.current];
    const ops = studioDocSaveOps({
      title: sentTitle,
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
      const isTransient = isTransientPendingDocSaveError(answer.error) && docScope !== undefined;
      const holdsAll = isTransient && changes.current === upTo;
      if (!isTransient) {
        setError(answer.message);
      }
      // The workspace moved (or none is active for a moment) before this
      // save arrived: it is held and sent when the doc's own workspace is
      // active. When edits were made since, a newer save of the whole doc
      // follows on `chain` and holds them all. Until one is saved, what it
      // took over is held on its own: that may be saved though this never is.
      const toHold = holdsAll ? request : held;
      if (toHold !== undefined && docScope !== undefined) {
        stashPendingDocSave(docScope, toHold);
      }
      isHeld.current = holdsAll && isDocSaveHeld(docScope, fileId);
      setStatus("unsaved");
      return false;
    }
    const { version, document } = answer.data;
    const snapshot = studioDocBodyOf(document.body)?.snapshot;
    if (snapshot !== undefined) {
      // It holds what others had saved since, and anything Main put right.
      savedSnapshot.current = snapshot;
      mergeIn(snapshot);
    }
    if (latest.current.title === sentTitle) {
      takeTitle(document.title, savedTitle.current);
    }
    baseVersionNumber.current = version.versionNumber;
    savedTitle.current = document.title;
    newAssets.current = newAssets.current.filter((asset) => !sentAssets.includes(asset));
    savedChanges.current = upTo;
    const isOneOf = (
      assets: ReadonlyArray<StudioDocumentAssetRef>,
      asset: StudioDocumentAssetRef,
    ) =>
      assets.some(
        ({ assetId, libraryFileId }) =>
          assetId === asset.assetId && libraryFileId === asset.libraryFileId,
      );
    const known = savedAssets.current;
    savedAssets.current = document.assets;
    if (
      document.assets.some(
        (asset) =>
          !isOneOf(known, asset) &&
          (images.src(asset.assetId) === null || !isOneOf(sentAssets, asset)),
      )
    ) {
      // Another version, or the held save of an editor that closed, came with
      // a picture this window has not read.
      void latest.current.onRefreshLatest();
    }
    setError(null);
    setStatus(changes.current === upTo ? "saved" : "saving");
    return true;
  }, [docScope, fileId, images, mergeIn, readOnly, takeHeldSave, takeTitle, ydoc]);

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

  useLayoutEffect(() => {
    saveLater.current = () => {
      if (timer.current !== null) {
        clearTimeout(timer.current);
      }
      timer.current = setTimeout(() => {
        timer.current = null;
        void save();
      }, saveDelayMs);
    };
  }, [save]);

  useEffect(() => {
    const onUpdate = (_update: Uint8Array, origin: unknown) => {
      if (origin === savedElsewhere) return;
      hideEarlierWording();
      changed();
    };
    ydoc.on("update", onUpdate);
    return () => ydoc.off("update", onUpdate);
  }, [ydoc, changed, hideEarlierWording]);

  // Leaving the window, or the doc closing, saves what is left.
  useEffect(() => {
    const onBlur = () => void save();
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("blur", onBlur);
      const closing = save();
      waitForClosingSave(fileId, closing);
      void closing.then((isSaved) => {
        // Closed for good, not run again by StrictMode or for another `Y.Doc`.
        const isClosed = mountedYdoc.current === null;
        if (!isSaved && isClosed && docScope !== undefined && !isHeld.current) {
          const { title: unsaved, onReportUnsaved: report } = latest.current;
          report(studioDocTitleOf(unsaved) || "Untitled", docScope, "failed");
        }
      });
    };
  }, [docScope, fileId, save]);

  useEffect(() => saveBeforeWorkspaceSwitch(fileId, save), [fileId, save]);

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

  // Pictures read since, such as one that came with a version saved elsewhere,
  // or whose id a restore gave back to another file.
  useEffect(() => images.take(payload), [images, payload]);

  // A newer version saved elsewhere, once every save of ours has answered
  // (ours are never newer than the base they leave), is merged into what is
  // shown.
  useEffect(() => {
    if (readOnly) {
      return undefined;
    }
    let isOver = false;
    const consider = () => {
      const base = baseVersionNumber.current;
      if (
        isOver ||
        payload.versionNumber === null ||
        base === null ||
        payload.versionNumber <= base
      ) {
        return;
      }
      const { snapshot } = payload.body;
      const isAllSaved = changes.current === savedChanges.current;
      baseVersionNumber.current = payload.versionNumber;
      if (
        isAllSaved &&
        !docUpdateContains(base64ToBytes(snapshot), base64ToBytes(savedSnapshot.current))
      ) {
        // Not written on top of what is shown: another app put another file
        // in its place. Merging would bring back all that file left out, so
        // it is opened afresh. Over unsaved edits both are kept.
        newAssets.current = [];
        takenSave.current = undefined;
        latest.current = { ...latest.current, title: payload.title };
        setTitle(payload.title);
        setOpened(openedFrom(payload));
      } else {
        mergeIn(snapshot);
        takeTitle(payload.title, savedTitle.current);
      }
      savedSnapshot.current = snapshot;
      savedTitle.current = payload.title;
      savedAssets.current = payload.assets;
    };
    void chain.current.then(consider, consider);
    return () => {
      isOver = true;
    };
  }, [mergeIn, payload, readOnly, takeTitle]);

  useEffect(() => {
    if (!readOnly && onTakeTitleFocus(fileId)) {
      titleRef.current?.focus();
      titleRef.current?.select();
    }
  }, [fileId, readOnly, onTakeTitleFocus]);

  useEffect(() => {
    if (!readOnly && onTakeTextFocus(fileId)) {
      editorRef.current?.focus("start");
    }
  }, [fileId, readOnly, onTakeTextFocus]);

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
        images.set(assetId, dataUrlOf(mimeType, file.bytes), libraryFileId);
        return { id: assetId, width, height };
      },
    };
  }, [docScope, images, readOnly]);

  // Publishing sends this version or none: an agent may save another while the dialog is open.
  const sha256 = payload.version?.sha256;
  const shownContent = useMemo(
    () => (sha256 === undefined ? undefined : { sha256, refresh: onRefreshLatest }),
    [sha256, onRefreshLatest],
  );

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

  return (
    <div
      data-testid="studio-doc-editor"
      className="flex min-h-0 flex-1 flex-col"
      onKeyDown={onKeyDown}
    >
      <StudioDocumentHeader
        fileId={fileId}
        documentKind="doc"
        title={studioDocTitleOf(title) || "Untitled"}
        scope={scope}
        canPublish={!readOnly}
        saving={status === "idle" ? null : <SaveWord status={status} />}
        onBeforePublish={save}
        notes={publishNotes}
        content={shownContent}
      />
      {readOnly || docScope === undefined ? null : (
        <StudioDocAgentBar
          fileId={fileId}
          scope={docScope}
          view={agents}
          onResize={keepPlace}
          onScrollToChange={scrollToChange}
          onLeave={() => editorRef.current?.getEditor().view.focus()}
        />
      )}
      <StudioCopiedFromNote fileId={fileId} scope={scope} />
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
        <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto px-6 pt-7 pb-24">
          <article className="mx-auto flex w-full max-w-[680px] flex-col gap-4">
            {readOnly ? (
              <h1 className={studioDocTitleClass}>{studioDocTitleOf(title) || "Untitled"}</h1>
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
                    hideEarlierWording();
                    changed();
                  }}
                  onBlur={() => void save()}
                  onKeyDown={onTitleKeyDown}
                  className={cn(
                    studioDocTitleClass,
                    "resize-none overflow-hidden bg-transparent outline-none field-sizing-content placeholder:text-muted-foreground",
                  )}
                />
              </h1>
            )}
            <DocEditor
              key={ydoc.guid}
              ydoc={ydoc}
              mode={readOnly ? "view" : "edit"}
              editorRef={editorRef}
              onOpenLink={openStudioDocLink}
              showComments={false}
              changeMarks={changeMarks}
              imageAdapter={imageAdapter}
            />
          </article>
        </div>
      </div>
    </div>
  );
});

/** Saving, saved, or (E28b) the change Studio could not save. */
function SaveWord({ status }: { status: Exclude<SaveStatus, "idle"> }) {
  return (
    <span
      role="status"
      data-testid="studio-doc-save-word"
      className={cn("shrink-0", status === "unsaved" && "font-medium text-foreground")}
    >
      {status === "saving" ? "Saving…" : status === "saved" ? "Saved" : "Not saved"}
    </span>
  );
}
