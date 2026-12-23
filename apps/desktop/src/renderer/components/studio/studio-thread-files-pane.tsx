import type {
  StudioLibraryFile,
  StudioMessage,
  StudioProject,
  StudioProjectCodebase,
} from "@zeke/shared";
import { formatFileSize } from "@zeke/shared/fileSizes";
import { isNativeStudioDocumentPath, studioDisplayTitle } from "@zeke/shared/studioDisplayNames";
import {
  FileTextIcon,
  FolderIcon,
  GitBranchIcon,
  MessageSquarePlusIcon,
  XIcon,
} from "lucide-react";
import { memo, useMemo, useState } from "react";
import type { StudioChatPage } from "../../../studioIpc.ts";
import { activeProjectIdOf } from "../../lib/studioProjects.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import { studioUpdatedLabel } from "./studio-file-card.tsx";
import {
  StudioFileKindTile,
  studioFileDisplayKind,
  studioFileKindLabel,
} from "./studio-file-kind.tsx";
import { StudioSidePane } from "./studio-side-pane.tsx";

const newestFirst = (a: StudioLibraryFile, b: StudioLibraryFile) => {
  const cmp = b.updatedAt.localeCompare(a.updatedAt);
  return cmp !== 0 ? cmp : a.fileId.localeCompare(b.fileId);
};

const oldestCodebaseFirst = (a: StudioProjectCodebase, b: StudioProjectCodebase) => {
  const cmp = a.createdAt.localeCompare(b.createdAt);
  return cmp !== 0 ? cmp : a.codebaseId.localeCompare(b.codebaseId);
};

const codebaseLocationLabel = (
  codebase: StudioProjectCodebase,
  projects: ReadonlyArray<StudioProject>,
): string => {
  const activeId = activeProjectIdOf(codebase.projectId, projects);
  if (activeId !== null) {
    const project = projects.find((entry) => entry.projectId === activeId);
    if (project !== undefined) {
      return project.name;
    }
  }
  return codebase.projectId === null ? "Personal" : "Codebases";
};

/**
 * Codebases tied to this thread: its bound codebase (if any) first, followed by
 * any Studio-managed codebases created or cloned in this thread, deduplicated.
 */
const collectThreadCodebases = (
  chatId: string,
  boundCodebaseId: string | null,
  codebases: ReadonlyArray<StudioProjectCodebase>,
): ReadonlyArray<StudioProjectCodebase> => {
  const result: Array<StudioProjectCodebase> = [];
  const seen = new Set<string>();
  if (boundCodebaseId !== null) {
    const bound = codebases.find((cb) => cb.codebaseId === boundCodebaseId);
    if (bound !== undefined) {
      seen.add(bound.codebaseId);
      result.push(bound);
    }
  }
  const authored = codebases
    .filter((cb) => cb.sourceChatId === chatId && !seen.has(cb.codebaseId))
    .toSorted(oldestCodebaseFirst);
  for (const cb of authored) {
    result.push(cb);
  }
  return result;
};

/**
 * Stable primitive key of all message attachment `fileId`s in a chat page.
 * Returns a string so Zustand's `Object.is` check skips re-renders during
 * assistant `text_delta` streaming when no attachments change.
 */
const messageAttachmentKey = (messages: ReadonlyArray<StudioMessage> | undefined): string => {
  if (messages === undefined || messages.length === 0) {
    return "";
  }
  let key = "";
  for (const message of messages) {
    for (const attachment of message.attachments) {
      if (attachment.fileId !== undefined && attachment.fileId.length > 0) {
        key = key.length === 0 ? attachment.fileId : `${key}\0${attachment.fileId}`;
      }
    }
  }
  return key;
};

interface ThreadFilesInput {
  readonly libraryFiles?: StudioChatPage["libraryFiles"] | undefined;
  readonly filesByRun?: StudioChatPage["filesByRun"] | undefined;
  readonly attachmentKey: string;
  readonly scopeLibraryFiles?: ReadonlyArray<StudioLibraryFile> | undefined;
}

const resolveReusedAttachments = (
  attachmentKey: string,
  scopeLibraryFiles: ReadonlyArray<StudioLibraryFile> | undefined,
  excludeIds: ReadonlySet<string>,
): ReadonlyArray<StudioLibraryFile> => {
  if (
    attachmentKey.length === 0 ||
    scopeLibraryFiles === undefined ||
    scopeLibraryFiles.length === 0
  ) {
    return [];
  }
  const wanted = new Set<string>();
  for (const fileId of attachmentKey.split("\0")) {
    if (fileId.length > 0 && !excludeIds.has(fileId)) {
      wanted.add(fileId);
    }
  }
  if (wanted.size === 0) {
    return [];
  }
  const resolved: Array<StudioLibraryFile> = [];
  for (const file of scopeLibraryFiles) {
    if (file.deletedAt === null && wanted.has(file.fileId)) {
      resolved.push(file);
      wanted.delete(file.fileId);
      if (wanted.size === 0) {
        break;
      }
    }
  }
  return resolved;
};

/**
 * Counts unique live library files created, edited, or attached in a thread
 * without building or sorting display arrays.
 */
const countThreadFiles = ({
  libraryFiles,
  filesByRun,
  attachmentKey,
  scopeLibraryFiles,
}: ThreadFilesInput): number => {
  const seen = new Set<string>();
  if (filesByRun !== undefined) {
    for (const runFiles of Object.values(filesByRun)) {
      for (const file of runFiles) {
        if (file.deletedAt === null) {
          seen.add(file.fileId);
        }
      }
    }
  }
  if (libraryFiles !== undefined) {
    for (const file of libraryFiles) {
      if (file.deletedAt === null) {
        seen.add(file.fileId);
      }
    }
  }
  if (attachmentKey.length > 0 && scopeLibraryFiles !== undefined) {
    for (const file of resolveReusedAttachments(attachmentKey, scopeLibraryFiles, seen)) {
      seen.add(file.fileId);
    }
  }
  return seen.size;
};

/**
 * All live library files created, edited, or attached in a thread, unioning
 * `page.libraryFiles` (files whose `sourceChatId === chatId`), `page.filesByRun`
 * (including existing library files edited in this thread), and reused library
 * files referenced by `page.messages[].attachments` (e.g. via
 * `startNewChatWithFile`), deduplicated by `fileId` and newest first.
 */
const collectThreadFiles = ({
  libraryFiles,
  filesByRun,
  attachmentKey,
  scopeLibraryFiles,
}: ThreadFilesInput): {
  readonly outputs: ReadonlyArray<StudioLibraryFile>;
  readonly attachments: ReadonlyArray<StudioLibraryFile>;
  readonly total: number;
} => {
  const byId = new Map<string, StudioLibraryFile>();
  const touchedByRun = new Set<string>();
  if (filesByRun !== undefined) {
    for (const runFiles of Object.values(filesByRun)) {
      for (const file of runFiles) {
        if (file.deletedAt === null) {
          touchedByRun.add(file.fileId);
          byId.set(file.fileId, file);
        }
      }
    }
  }
  if (libraryFiles !== undefined) {
    for (const file of libraryFiles) {
      if (file.deletedAt === null && !byId.has(file.fileId)) {
        byId.set(file.fileId, file);
      }
    }
  }
  const outputs: Array<StudioLibraryFile> = [];
  const attachments: Array<StudioLibraryFile> = [];
  for (const file of byId.values()) {
    if (file.origin === "attachment" && !touchedByRun.has(file.fileId)) {
      attachments.push(file);
    } else {
      outputs.push(file);
    }
  }
  // Reused attachments from other threads (e.g. `startNewChatWithFile`) stay in
  // Attached until a run in this thread edits them, even if their original
  // library `origin` was `"generated"`.
  const existingIds = new Set(byId.keys());
  for (const file of resolveReusedAttachments(attachmentKey, scopeLibraryFiles, existingIds)) {
    attachments.push(file);
  }
  outputs.sort(newestFirst);
  attachments.sort(newestFirst);
  return { outputs, attachments, total: outputs.length + attachments.length };
};

/**
 * Quiet `Files · N` toggle in a thread's header (boards 02, 03, R5). Counts
 * real thread files only (never codebases) and stays hidden when a thread has
 * none. Subscribes only to narrow file slices so streaming text never triggers
 * file collection or re-renders.
 */
export const StudioThreadFilesButton = memo(function StudioThreadFilesButton() {
  const chatId = useStudioStore((s) => (s.activeView === "chats" ? s.selectedChatId : null));
  const pageLibraryFiles = useStudioStore((s) =>
    chatId !== null ? s.chatPages[chatId]?.libraryFiles : undefined,
  );
  const pageFilesByRun = useStudioStore((s) =>
    chatId !== null ? s.chatPages[chatId]?.filesByRun : undefined,
  );
  const attachmentKey = useStudioStore((s) =>
    chatId !== null ? messageAttachmentKey(s.chatPages[chatId]?.messages) : "",
  );
  const scopeLibraryFiles = useStudioStore((s) =>
    attachmentKey.length > 0 ? s.libraryFiles : undefined,
  );
  const open = useStudioStore(
    (s) =>
      s.activeView === "chats" &&
      s.selectedChatId !== null &&
      s.filesDrawerChatId === s.selectedChatId,
  );
  const actions = useStudioStore((s) => s.actions);
  const fileCount = useMemo(
    () =>
      chatId === null
        ? 0
        : countThreadFiles({
            libraryFiles: pageLibraryFiles,
            filesByRun: pageFilesByRun,
            attachmentKey,
            scopeLibraryFiles,
          }),
    [chatId, pageLibraryFiles, pageFilesByRun, attachmentKey, scopeLibraryFiles],
  );

  if (chatId === null || fileCount === 0) {
    return null;
  }

  return (
    <Button
      type="button"
      variant="ghost"
      size="md"
      aria-pressed={open}
      aria-label={`Thread files (${fileCount})`}
      onClick={() => (open ? actions.closeFilesDrawer() : actions.openFilesDrawer(chatId))}
      className={cn(
        "h-7 gap-1.5 rounded-full border border-border px-2.5 text-[12px]/4",
        open ? "bg-accent text-foreground" : "text-muted-foreground hover:text-foreground",
      )}
    >
      <FileTextIcon aria-hidden="true" className="size-3.5" />
      <span>Files · {fileCount}</span>
    </Button>
  );
});

function ThreadFileList({
  label,
  files,
  busyAction,
  onOpen,
  onStartNewChatWithFile,
}: {
  readonly label: string;
  readonly files: ReadonlyArray<StudioLibraryFile>;
  readonly busyAction: boolean;
  readonly onOpen: (fileId: string) => void;
  readonly onStartNewChatWithFile: (fileId: string) => void;
}) {
  return (
    <ul aria-label={label} className="flex flex-col gap-1.5">
      {files.map((file) => {
        const kind = studioFileDisplayKind(file);
        const title = studioDisplayTitle(file);
        const updated = studioUpdatedLabel(file.updatedAt);
        return (
          <li
            key={file.fileId}
            className="group/item flex items-center gap-2 rounded-lg border border-border bg-card px-2.5 py-2 transition-colors hover:bg-accent/40"
          >
            <button
              type="button"
              aria-label={`Open ${title}`}
              onClick={() => onOpen(file.fileId)}
              className="flex min-w-0 flex-1 items-center gap-2.5 text-left focus-visible:outline-2 focus-visible:outline-ring"
            >
              <StudioFileKindTile kind={kind} />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-[13px]/4.5 font-medium text-foreground">
                  {title}
                </span>
                <span className="truncate text-[11.5px]/4 text-muted-foreground">
                  {studioFileKindLabel[kind]}
                  {updated.length > 0 ? ` · ${updated}` : ""}
                  {isNativeStudioDocumentPath(file.relativePath)
                    ? ""
                    : ` · ${formatFileSize(file.sizeBytes)}`}
                </span>
              </span>
            </button>
            <Button
              type="button"
              variant="ghost"
              size="md"
              disabled={busyAction}
              aria-label={`Start new chat with ${title}`}
              title="Start new chat with file"
              onClick={() => onStartNewChatWithFile(file.fileId)}
              className="h-7 shrink-0 gap-1 px-2 text-[11.5px]/4 text-muted-foreground opacity-0 transition-opacity group-focus-within/item:opacity-100 group-hover/item:opacity-100 hover:text-foreground focus-visible:opacity-100"
            >
              <MessageSquarePlusIcon aria-hidden="true" className="size-3.5" />
              <span>New chat</span>
            </Button>
          </li>
        );
      })}
    </ul>
  );
}

function ThreadCodebaseList({
  codebases,
  projects,
  busyAction,
  onOpenFolder,
  onStartCodingThread,
}: {
  readonly codebases: ReadonlyArray<StudioProjectCodebase>;
  readonly projects: ReadonlyArray<StudioProject>;
  readonly busyAction: boolean;
  readonly onOpenFolder: (codebaseId: string) => void;
  readonly onStartCodingThread: (codebase: StudioProjectCodebase) => void;
}) {
  return (
    <ul aria-label="Thread codebases" className="flex flex-col gap-1.5">
      {codebases.map((codebase) => {
        const Icon = codebase.isGitRepo ? GitBranchIcon : FolderIcon;
        const location = codebaseLocationLabel(codebase, projects);
        const subtitle =
          codebase.isGitRepo && codebase.defaultBranch !== null
            ? `${location} · ${codebase.defaultBranch}`
            : location;
        return (
          <li
            key={codebase.codebaseId}
            data-studio-thread-codebase={codebase.codebaseId}
            className="group/item flex items-center gap-2 rounded-lg border border-border bg-card px-2.5 py-2 transition-colors hover:bg-accent/40"
          >
            <button
              type="button"
              aria-label={`Open ${codebase.name} folder`}
              onClick={() => onOpenFolder(codebase.codebaseId)}
              className="flex min-w-0 flex-1 items-center gap-2.5 text-left focus-visible:outline-2 focus-visible:outline-ring"
            >
              <span
                aria-hidden="true"
                className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground"
              >
                <Icon className="size-4" />
              </span>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-[13px]/4.5 font-medium text-foreground">
                  {codebase.name}
                </span>
                <span className="truncate text-[11.5px]/4 text-muted-foreground">{subtitle}</span>
              </span>
            </button>
            <Button
              type="button"
              variant="ghost"
              size="md"
              disabled={busyAction}
              aria-label={`New thread in ${codebase.name}`}
              title="Start coding thread"
              onClick={() => onStartCodingThread(codebase)}
              className="h-7 shrink-0 gap-1 px-2 text-[11.5px]/4 text-muted-foreground opacity-0 transition-opacity group-focus-within/item:opacity-100 group-hover/item:opacity-100 hover:text-foreground focus-visible:opacity-100"
            >
              <MessageSquarePlusIcon aria-hidden="true" className="size-3.5" />
              <span>New thread</span>
            </Button>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * Right-side drawer listing the outputs, attached files, and codebases used in
 * the open thread (board 03). Replaces the bottom chat files strip so nothing
 * ever sits under a live turn.
 */
export const StudioThreadFilesPane = memo(function StudioThreadFilesPane() {
  const chatId = useStudioStore((s) =>
    s.activeView === "chats" &&
    s.selectedChatId !== null &&
    s.filesDrawerChatId === s.selectedChatId
      ? s.selectedChatId
      : null,
  );
  return chatId === null ? null : <StudioThreadFilesPaneBody key={chatId} chatId={chatId} />;
});

function StudioThreadFilesPaneBody({ chatId }: { readonly chatId: string }) {
  const pageLibraryFiles = useStudioStore((s) => s.chatPages[chatId]?.libraryFiles);
  const pageFilesByRun = useStudioStore((s) => s.chatPages[chatId]?.filesByRun);
  const attachmentKey = useStudioStore((s) => messageAttachmentKey(s.chatPages[chatId]?.messages));
  const scopeLibraryFiles = useStudioStore((s) =>
    attachmentKey.length > 0 ? s.libraryFiles : undefined,
  );
  const boundCodebaseId = useStudioStore((s) => {
    const chat =
      s.chatPages[chatId]?.chat ?? s.chats.find((entry) => entry.chat.chatId === chatId)?.chat;
    return chat?.codebaseId ?? null;
  });
  const codebases = useStudioStore((s) => s.codebases);
  const projects = useStudioStore((s) => s.projects);
  const busyAction = useStudioStore((s) => s.busyAction);
  const actions = useStudioStore((s) => s.actions);
  const [codebaseError, setCodebaseError] = useState<string | null>(null);
  const { outputs, attachments, total } = useMemo(
    () =>
      collectThreadFiles({
        libraryFiles: pageLibraryFiles,
        filesByRun: pageFilesByRun,
        attachmentKey,
        scopeLibraryFiles,
      }),
    [pageLibraryFiles, pageFilesByRun, attachmentKey, scopeLibraryFiles],
  );
  const threadCodebases = useMemo(
    () => collectThreadCodebases(chatId, boundCodebaseId, codebases),
    [chatId, boundCodebaseId, codebases],
  );

  const openPreview = (fileId: string) => {
    void actions.openFilePreview(fileId, null);
  };
  const startNewChatWithFile = (fileId: string) => {
    void actions.startNewChatWithFile(fileId);
  };
  const openCodebaseFolder = (codebaseId: string) => {
    setCodebaseError(null);
    void actions.revealCodebaseFolder(codebaseId).then((result) => {
      if (!result.ok) {
        setCodebaseError(result.message);
      }
    });
  };
  const startCodingThread = (codebase: StudioProjectCodebase) => {
    actions.startNewChat(activeProjectIdOf(codebase.projectId, projects), {
      codebaseId: codebase.codebaseId,
      executionMode: codebase.defaultMode,
    });
  };

  return (
    <StudioSidePane label="Thread files" defaultWidthPx={360} onClose={actions.closeFilesDrawer}>
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="truncate text-[13px]/5 font-semibold text-foreground">Thread files</h2>
          {total > 0 ? (
            <span className="font-mono text-[11px]/4 text-muted-foreground">{total}</span>
          ) : null}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="md"
          aria-label="Close thread files"
          onClick={actions.closeFilesDrawer}
          className="size-7 p-0 text-muted-foreground hover:text-foreground"
        >
          <XIcon aria-hidden="true" className="size-4" />
        </Button>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-3.5 py-3">
        <section aria-label="Outputs" className="flex flex-col gap-2">
          <h3 className="font-mono text-[11px]/4 font-medium tracking-wide text-muted-foreground uppercase">
            Outputs{outputs.length > 0 ? ` · ${outputs.length}` : ""}
          </h3>
          {outputs.length === 0 ? (
            <p className="text-[12.5px]/5 text-muted-foreground">No outputs in this thread yet.</p>
          ) : (
            <ThreadFileList
              label="Thread outputs"
              files={outputs}
              busyAction={busyAction}
              onOpen={openPreview}
              onStartNewChatWithFile={startNewChatWithFile}
            />
          )}
        </section>

        {attachments.length > 0 ? (
          <section aria-label="Attached files" className="flex flex-col gap-2">
            <h3 className="font-mono text-[11px]/4 font-medium tracking-wide text-muted-foreground uppercase">
              Attached · {attachments.length}
            </h3>
            <ThreadFileList
              label="Thread attachments"
              files={attachments}
              busyAction={busyAction}
              onOpen={openPreview}
              onStartNewChatWithFile={startNewChatWithFile}
            />
          </section>
        ) : null}

        {threadCodebases.length > 0 ? (
          <section aria-label="Codebases used" className="flex flex-col gap-2">
            <h3 className="font-mono text-[11px]/4 font-medium tracking-wide text-muted-foreground uppercase">
              Codebases used · {threadCodebases.length}
            </h3>
            <ThreadCodebaseList
              codebases={threadCodebases}
              projects={projects}
              busyAction={busyAction}
              onOpenFolder={openCodebaseFolder}
              onStartCodingThread={startCodingThread}
            />
            {codebaseError !== null ? (
              <p role="alert" className="text-[12px]/4 text-destructive">
                {codebaseError}
              </p>
            ) : null}
          </section>
        ) : null}
      </div>
    </StudioSidePane>
  );
}
