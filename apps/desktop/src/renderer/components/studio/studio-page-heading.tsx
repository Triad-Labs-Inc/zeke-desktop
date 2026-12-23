import { useState } from "react";
import { activeProjectIdOf, studioThreadTitle } from "../../lib/studioProjects.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { StudioInlineTitleInput } from "./studio-inline-title.tsx";
import { StudioProjectBadge } from "./studio-project-badge.tsx";

const headingClass = "flex min-w-0 items-center gap-1.5 font-display text-base/5 font-bold";

/**
 * The Studio page's title. In a project it reads as a breadcrumb, the
 * project (to its home) then the thread; the thread's title renames in
 * place when clicked (Enter saves, Escape keeps it). Reads only the
 * strings it shows, so streaming text never re-renders it.
 */
export function StudioPageHeading({ fallbackTitle }: { readonly fallbackTitle: string }) {
  const activeView = useStudioStore((s) => s.activeView);
  const selectedChatId = useStudioStore((s) => s.selectedChatId);
  const chatTitle = useStudioStore((s) => {
    if (s.selectedChatId === null) {
      return null;
    }
    const chat =
      s.chats.find((entry) => entry.chat.chatId === s.selectedChatId)?.chat ??
      s.chatPages[s.selectedChatId]?.chat;
    return chat === undefined ? null : studioThreadTitle(chat);
  });
  const projectId = useStudioStore((s) => {
    if (s.activeView === "project") {
      return s.selectedProjectId;
    }
    if (s.activeView !== "chats") {
      return null;
    }
    if (s.selectedChatId === null) {
      return activeProjectIdOf(s.newChatProjectId, s.projects);
    }
    const chat =
      s.chats.find((entry) => entry.chat.chatId === s.selectedChatId)?.chat ??
      s.chatPages[s.selectedChatId]?.chat;
    return activeProjectIdOf(chat?.projectId ?? null, s.projects);
  });
  const projectName = useStudioStore(
    (s) => s.projects.find((project) => project.projectId === projectId)?.name ?? null,
  );
  const projectTint = useStudioStore(
    (s) => s.projects.find((project) => project.projectId === projectId)?.tintIndex ?? 0,
  );
  const actions = useStudioStore((s) => s.actions);
  const [renamingChatId, setRenamingChatId] = useState<string | null>(null);

  if (activeView === "files" || activeView === "codebases") {
    return (
      <h1 title={fallbackTitle} className="truncate font-display text-base/5 font-bold">
        {fallbackTitle}
      </h1>
    );
  }

  const projectSegment =
    projectId !== null && projectName !== null ? (
      <button
        type="button"
        onClick={() => actions.openProjectHome(projectId)}
        className="flex min-w-0 shrink items-center gap-1.5 rounded-sm px-0.5 text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
      >
        <StudioProjectBadge name={projectName} tintIndex={projectTint} />
        <span className="truncate">{projectName}</span>
      </button>
    ) : null;

  if (activeView === "project") {
    return projectName === null ? (
      <h1 className={headingClass}>Studio</h1>
    ) : (
      <h1 className={headingClass}>
        <StudioProjectBadge name={projectName} tintIndex={projectTint} />
        <span className="truncate">{projectName}</span>
      </h1>
    );
  }

  const separator =
    projectSegment !== null ? (
      <span aria-hidden="true" className="shrink-0 font-normal text-muted-foreground">
        /
      </span>
    ) : null;

  if (selectedChatId === null || chatTitle === null) {
    return (
      <h1 className={headingClass}>
        {projectSegment}
        {separator}
        <span className="truncate">{projectSegment !== null ? "New thread" : fallbackTitle}</span>
      </h1>
    );
  }

  return (
    <h1 className={headingClass}>
      {projectSegment}
      {separator}
      {renamingChatId === selectedChatId ? (
        <StudioInlineTitleInput
          initial={chatTitle}
          label={`Rename ${chatTitle}`}
          className="max-w-96 font-sans text-[14px] font-semibold"
          onCommit={(next) => actions.renameChat(selectedChatId, next)}
          onDone={() => setRenamingChatId(null)}
        />
      ) : (
        <button
          type="button"
          title="Rename thread"
          onClick={() => setRenamingChatId(selectedChatId)}
          className="min-w-0 truncate rounded-sm px-0.5 text-left hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
        >
          {chatTitle}
        </button>
      )}
    </h1>
  );
}
