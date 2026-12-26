import type { BoardEditorHandle, BoardPictureHost, BoardStatus } from "@zeke/board-editor";
import { whiteboardFromStudioBoard } from "@zeke/doc-format/whiteboardFile";
import type { StudioScope } from "@zeke/shared";
import { docImageMaxBytes } from "@zeke/shared/docImageRules";
import { studioMaxDocumentTitleLength } from "@zeke/shared/studioDocumentContracts";
import { EllipsisIcon, LockIcon, XIcon } from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { StudioLibraryFileBoardPreviewPayload } from "../../../studioIpc.ts";
import { useBoardCanvas } from "../../lib/boardCanvas.ts";
import { boardPublishKind, type BoardToPublish } from "../../lib/boardContents.ts";
import type { BoardExportFormat, BoardExportSource } from "../../lib/boardExport.ts";
import { StudioBoardCards } from "../../lib/studioBoardCards.ts";
import { StudioBoardSession } from "../../lib/studioBoardSession.ts";
import { studioDocTitleOf } from "../../lib/studioDocEditing.ts";
import type { StudioBoardFile, StudioStoreActions } from "../../lib/studioStoreTypes.ts";
import { useStudioBoardRuns } from "../../lib/useStudioBoardRuns.ts";
import { useStudioBoardAsking } from "../../lib/useStudioBoardAsking.ts";
import { useNarrowEditor } from "../../lib/useNarrowWindow.ts";
import { saveBeforeWorkspaceSwitch, waitForClosingSave } from "../../lib/studioWorkspaceSwitch.ts";
import { KindTile } from "../doc-kind-mark.tsx";
import { DownloadItems } from "../download-menu.tsx";
import { Button } from "../ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu.tsx";
import { WhiteboardExportDialog } from "../whiteboard-export-dialog.tsx";
import { BoardLookSwitch } from "../whiteboard-page-actions.tsx";
import { StudioBoardAskBox } from "./studio-board-ask.tsx";
import { StudioBoardRunsBar } from "./studio-board-runs-bar.tsx";
import { StudioCopiedFromNote } from "./studio-copied-from-note.tsx";
import { StudioErrorBanner } from "./studio-document-banners.tsx";
import {
  StudioPublishButton,
  StudioPublishedLine,
  useStudioPublish,
} from "./studio-publish-bar.tsx";

/**
 * A private whiteboard in Studio's preview pane: the canvas a Space's board
 * uses, over the file's own `Y.Doc` (`studioBoardSession.ts`). It is the
 * person's alone, and only a published copy ever leaves this computer, so
 * what a Space's board has for others is absent rather than off: no
 * comments, faces or cursors. Only their agents are on it too, shown by an
 * outline around what they change.
 * Its pictures are library files and its cards show what the file keeps, so
 * nothing here asks a server.
 */

type StudioBoardActions = Pick<
  StudioStoreActions,
  | "patchDocument"
  | "importDocImage"
  | "readBoardPicture"
  | "readLatestBoard"
  | "reportUnsaved"
  | "duplicateBoard"
  | "takeTitleFocus"
  | "askAboutBoard"
  | "openSourceChat"
  | "openFilePreview"
  | "openLibraryFile"
>;

export interface StudioBoardMenuItem {
  readonly label: string;
  readonly disabled?: boolean;
  readonly onSelect: () => void;
}

const fileOf = ({
  versionNumber,
  title,
  body,
  assets,
}: StudioLibraryFileBoardPreviewPayload): StudioBoardFile => ({
  versionNumber,
  title,
  body,
  assets,
});

const notAdded = "Zeke could not add that picture. Try again in a moment.";

const fullWords = {
  roomy: null,
  "nearly-full": "This whiteboard is nearly full. Deleting what you no longer need will make room.",
  full: "This whiteboard is full. Delete something to make room, or carry on in a new whiteboard.",
} as const;

export default function StudioBoardEditor({
  payload,
  scope,
  actions,
  fileItems,
  headerControls,
  onClose,
}: {
  readonly payload: StudioLibraryFileBoardPreviewPayload;
  readonly scope: StudioScope | null;
  readonly actions: StudioBoardActions;
  /** What the pane can do with the file itself, at the end of the ⋯. */
  readonly fileItems: ReadonlyArray<StudioBoardMenuItem>;
  readonly headerControls?: ReactNode;
  readonly onClose: (() => void) | undefined;
}) {
  const { fileId } = payload;
  // The workspace the board was opened in: everything of it is read and saved there or nowhere.
  const [boardScope] = useState(() => scope ?? undefined);
  const board = useRef<BoardEditorHandle>(null);
  const titleField = useRef<HTMLInputElement>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [savedAs, setSavedAs] = useState<string | null>(null);
  const [status, setStatus] = useState<BoardStatus | null>(null);
  const isNarrow = useNarrowEditor();
  const [exportFormat, setExportFormat] = useState<BoardExportFormat | null>(null);
  const [isDuplicating, setIsDuplicating] = useState(false);

  const [session] = useState(
    () =>
      new StudioBoardSession({
        fileId,
        file: fileOf(payload),
        scope: boardScope,
        readOnly: !payload.isLatest,
        access: {
          patch: (request) => actions.patchDocument(request, boardScope),
          readLatest: () =>
            boardScope === undefined
              ? Promise.resolve(null)
              : actions.readLatestBoard(fileId, boardScope),
          onLeftUnsaved: (unsavedTitle) => {
            if (boardScope !== undefined) {
              actions.reportUnsaved(unsavedTitle, boardScope, "newer-app");
            }
          },
        },
      }),
  );
  const {
    title,
    status: saveStatus,
    error,
    canEdit: canWrite,
  } = useSyncExternalStore(session.subscribe, session.state);
  useEffect(() => {
    const close = session.open();
    return () => waitForClosingSave(fileId, close());
  }, [fileId, session]);
  useEffect(() => saveBeforeWorkspaceSwitch(fileId, session.save), [fileId, session]);
  useEffect(() => {
    const save = () => void session.save();
    window.addEventListener("blur", save);
    return () => window.removeEventListener("blur", save);
  }, [session]);
  // This window's own saves come back here too, no newer than what the session has.
  useEffect(() => {
    if (payload.isLatest) void session.takeSaved(fileOf(payload));
  }, [payload, session]);

  const { takeTitleFocus } = actions;
  useEffect(() => {
    if (!takeTitleFocus(fileId)) return;
    titleField.current?.focus();
    titleField.current?.select();
  }, [fileId, takeTitleFocus]);

  const pictures = useMemo<BoardPictureHost>(
    () => ({
      resolve: (assetId) => {
        const asset = session.assetOf(assetId);
        return asset === undefined || boardScope === undefined
          ? Promise.reject(new Error("The picture is gone."))
          : actions.readBoardPicture(asset.libraryFileId, boardScope);
      },
      upload: async (file) => {
        if (file.size > docImageMaxBytes) {
          setProblem("This picture is over 25 MB.");
          return null;
        }
        const answer = await file
          .arrayBuffer()
          .then((bytes) =>
            actions.importDocImage({ name: file.name, bytes: new Uint8Array(bytes) }, boardScope),
          )
          .catch(() => ({ ok: false, message: notAdded }) as const);
        if (!answer.ok) {
          setProblem(answer.message);
          return null;
        }
        setProblem(null);
        const { libraryFileId, mimeType, width, height } = answer.data;
        const assetId = crypto.randomUUID();
        session.addAsset({ assetId, libraryFileId, mimeType });
        return { assetId, width, height };
      },
    }),
    [session, boardScope, actions],
  );
  const cards = useMemo(
    () => new StudioBoardCards(session.ydoc, pictures.resolve),
    [session, pictures],
  );
  const exportSource = useMemo<BoardExportSource>(
    () => ({
      zeke: {
        saveBoardPicture: (request) => window.zeke.saveBoardPicture(request),
        readDeckPictures: async ({ imageIds }) => {
          const read = await Promise.all(
            imageIds.map(async (id) => {
              const dataUrl = await pictures.resolve(id).catch(() => null);
              return dataUrl === null ? [] : [[id, { dataUrl, mimeType: "" }] as const];
            }),
          );
          return Object.fromEntries(read.flat());
        },
      },
      cards: {
        // A copy's cards are kept in its own file: none is lost or loads later.
        heldLosses: 0,
        isWhole: () => true,
        loadAll: () => cards.loadAll(),
        releaseAll: () => undefined,
      },
    }),
    [pictures, cards],
  );

  const runs = useStudioBoardRuns({
    fileId,
    versionId: payload.versionId,
    scope: boardScope,
    isOn: payload.isLatest,
    save: session.save,
  });

  const asking = useStudioBoardAsking({ fileId, scope: boardScope, board, runs, session, actions });

  const publish = useStudioPublish({ fileId, documentKind: "whiteboard", scope });
  const isPublished = payload.isLatest && publish !== null && publish.latest !== undefined;
  const [toPublish, setToPublish] = useState<BoardToPublish | null>(null);
  /** Saves first; what the dialog says of the board is then true of what is sent. */
  const beforePublish = async () => {
    if (!(await session.save()) || !session.state().canEdit) return false;
    const { items, unreadable } = whiteboardFromStudioBoard(session.contents().body);
    const count = (type: string) => items.filter((item) => item.type === type).length;
    setToPublish({ cards: count("card"), pictures: count("picture"), unreadable });
    return true;
  };

  const shownTitle = studioDocTitleOf(title) || "Untitled whiteboard";
  const isOpen = status !== null;
  const canEdit = canWrite && status?.canEdit !== false;
  const canAsk = payload.isLatest && canEdit && boardScope !== undefined;
  const level = status?.fullness.level ?? "roomy";

  const duplicate = () => {
    setIsDuplicating(true);
    void actions
      .duplicateBoard(shownTitle, session.contents())
      .then(setProblem)
      .finally(() => setIsDuplicating(false));
  };
  const onTitleKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || (event.key !== "Enter" && event.key !== "Escape")) return;
    event.preventDefault();
    board.current?.focus();
  };

  return (
    <div
      data-testid="studio-board-editor"
      className="flex min-h-0 flex-1 flex-col"
      onKeyDown={(event) => {
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
          event.preventDefault();
          void session.save();
        }
      }}
    >
      <header className="flex h-[52px] shrink-0 items-center justify-between gap-2 border-b border-pane-border px-3.5">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <KindTile kind="whiteboard" size="header" />
          <div className="flex min-w-0 flex-1 flex-col">
            <h2 className="flex min-w-0 text-heading font-semibold text-foreground">
              {canWrite ? (
                <input
                  ref={titleField}
                  aria-label="Name"
                  value={title}
                  placeholder="Untitled whiteboard"
                  maxLength={studioMaxDocumentTitleLength}
                  spellCheck={false}
                  onChange={(event) => session.setTitle(event.target.value)}
                  onBlur={() => void session.save()}
                  onKeyDown={onTitleKey}
                  className="-mx-1 field-sizing-content max-w-full min-w-0 truncate rounded-sm bg-transparent px-1 placeholder:text-muted-foreground hover:bg-accent/60 focus-visible:outline-2 focus-visible:outline-ring"
                />
              ) : (
                <span className="truncate">{shownTitle}</span>
              )}
            </h2>
            <span className="flex min-w-0 items-center gap-[5px] text-xs text-muted-foreground">
              <LockIcon aria-hidden="true" className="size-[11px] shrink-0" />
              <span className={isPublished ? "shrink-0" : "truncate"}>Studio · Only you</span>
              {isPublished ? (
                <>
                  <span aria-hidden="true">·</span>
                  <StudioPublishedLine publish={publish} />
                </>
              ) : null}
              {saveStatus === "unsaved" ? (
                <span role="status" className="shrink-0 font-medium text-foreground">
                  Not saved
                </span>
              ) : null}
            </span>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {/* Publishing reads the latest saved version, and only in a format this app writes. */}
          {publish !== null && canWrite ? (
            <StudioPublishButton
              publish={
                toPublish === null
                  ? publish
                  : { ...publish, kind: boardPublishKind(publish.kind, toPublish) }
              }
              title={shownTitle}
              onBeforePublish={beforePublish}
              compact={isNarrow}
            />
          ) : null}
          {isOpen ? (
            <BoardLookSwitch
              look={status.look}
              canChange={canEdit}
              onChange={(look) => board.current?.setLook(look)}
            />
          ) : null}
          {headerControls}
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Whiteboard options"
                  className="text-muted-foreground"
                />
              }
            >
              <EllipsisIcon aria-hidden="true" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-52">
              <DownloadItems kind="whiteboard" disabled={!isOpen} onDownload={setExportFormat} />
              <DropdownMenuSeparator />
              <DropdownMenuItem disabled={!isOpen || isDuplicating} onSelect={duplicate}>
                Duplicate
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              {fileItems.map(({ label, disabled = false, onSelect }) => (
                <DropdownMenuItem key={label} disabled={disabled} onSelect={onSelect}>
                  {label}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
          {onClose === undefined ? null : (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Close"
              onClick={onClose}
              className="text-muted-foreground"
            >
              <XIcon aria-hidden="true" />
            </Button>
          )}
        </div>
      </header>
      <StudioCopiedFromNote fileId={fileId} scope={scope} />
      {error === null ? null : (
        <StudioErrorBanner
          documentNoun="whiteboard"
          message={error}
          onDismiss={() => session.dismissError()}
        />
      )}
      {problem === null ? null : (
        <StudioErrorBanner
          documentNoun="whiteboard"
          message={problem}
          onDismiss={() => setProblem(null)}
        />
      )}
      {savedAs === null ? null : (
        <div className="flex items-center gap-3 px-4 py-2 text-detail text-muted-foreground">
          <p role="status">Saved as {savedAs}.</p>
          <Button variant="ghost" size="sm" onClick={() => setSavedAs(null)}>
            Dismiss
          </Button>
        </div>
      )}
      {fullWords[level] === null ? null : (
        <p role="status" className="px-4 py-2 text-detail text-muted-foreground">
          {fullWords[level]}
        </p>
      )}
      <div
        ref={asking.area}
        className="relative flex min-h-0 flex-1 flex-col"
        onPointerDownCapture={asking.onUsed}
        onKeyDownCapture={asking.onUsed}
        onKeyDown={asking.onKeyDown}
      >
        <StudioBoardRunsBar
          runs={runs}
          chatBeside={asking.chatBeside}
          onShowChat={(chatId) => void actions.openSourceChat(chatId)}
          onOpenFile={asking.openMade}
        />
        <Canvas title={shownTitle}>
          {({ PrivateWhiteboardCanvas }) => (
            <PrivateWhiteboardCanvas
              ydoc={session.ydoc}
              fileId={fileId}
              canEdit={canWrite}
              pictures={pictures}
              cards={cards}
              people={runs.people}
              ask={canAsk ? asking.ask : undefined}
              board={board}
              onStatus={setStatus}
            />
          )}
        </Canvas>
        {canAsk && asking.isOpen ? (
          <StudioBoardAskBox
            selected={asking.selected}
            isEmpty={status?.itemCount === 0}
            style={asking.place}
            onAsk={asking.send}
            onClose={asking.close}
          />
        ) : null}
      </div>
      <WhiteboardExportDialog
        format={isOpen ? exportFormat : null}
        onClose={() => setExportFormat(null)}
        zeke={exportSource.zeke}
        cards={exportSource.cards}
        place={{
          accountId: boardScope?.accountId ?? "",
          workspaceId: boardScope?.workspaceId ?? "",
          docId: fileId,
        }}
        board={board}
        title={shownTitle}
        onSaved={setSavedAs}
      />
    </div>
  );
}

type CanvasModule = Exclude<ReturnType<typeof useBoardCanvas>, "failed" | null>;

function Canvas({
  title,
  children,
}: {
  readonly title: string;
  readonly children: (canvas: CanvasModule) => ReactNode;
}) {
  const canvas = useBoardCanvas();
  if (canvas !== null && canvas !== "failed") return children(canvas);
  return (
    <div role="status" className="flex min-h-0 flex-1 items-center justify-center">
      <p className="text-detail text-muted-foreground">
        {canvas === "failed" ? "Something went wrong while opening it." : `Opening ${title}…`}
      </p>
    </div>
  );
}
