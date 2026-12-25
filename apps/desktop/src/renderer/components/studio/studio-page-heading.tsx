import { ArrowLeftIcon, ChevronRightIcon } from "lucide-react";
import { useState } from "react";
import { activeProjectIdOf, studioThreadTitle } from "../../lib/studioProjects.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { returnToStudioThread } from "../../lib/studioThreadOpen.ts";
import { Button } from "../ui/button.tsx";
import { StudioInlineTitleInput } from "./studio-inline-title.tsx";
import { StudioProjectBadge } from "./studio-project-badge.tsx";

const titleClass = "text-heading font-semibold tracking-[-0.015em]";
const headingClass = `flex min-w-0 items-center gap-1.5 ${titleClass}`;

/**
 * "← Launch plan", in the header of a thread inside that one. A narrow
 * header leaves the arrow, before the thread's own title gives way.
 */
function StudioParentButton({
  chatId,
  title,
}: {
  readonly chatId: string;
  readonly title: string;
}) {
  return (
    <Button
      type="button"
      variant="outline"
      aria-label={`Back to ${title}`}
      title={`Back to ${title}`}
      data-studio-parent-button=""
      onClick={() => returnToStudioThread(chatId)}
      className="max-w-56 min-w-9 shrink-[3] justify-start gap-1.5 overflow-hidden px-2.5 text-detail"
    >
      <ArrowLeftIcon aria-hidden="true" className="size-[15px]" />
      <span className="min-w-0 truncate">{title}</span>
    </Button>
  );
}

/**
 * The Studio page's title. In a project it reads as a breadcrumb, the
 * project (to its home) then the thread; inside another thread, the way back
 * to that one takes the project's place. The thread's title renames in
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
  // The thread directly above, while it is in the list: a settled one is not there to go to.
  const parentId = useStudioStore((s) => {
    const parent =
      s.selectedChatId === null
        ? null
        : s.chats.find((entry) => entry.chat.chatId === s.selectedChatId)?.chat.parentChatId;
    return parent != null && s.chats.some((entry) => entry.chat.chatId === parent) ? parent : null;
  });
  const parentTitle = useStudioStore((s) => {
    const parent =
      parentId === null ? undefined : s.chats.find((entry) => entry.chat.chatId === parentId);
    return parent === undefined ? null : studioThreadTitle(parent.chat);
  });
  const actions = useStudioStore((s) => s.actions);
  const [renamingChatId, setRenamingChatId] = useState<string | null>(null);

  if (activeView === "files" || activeView === "codebases") {
    return (
      <h1 title={fallbackTitle} className={`truncate ${titleClass}`}>
        {fallbackTitle}
      </h1>
    );
  }

  const projectSegment =
    projectId !== null && projectName !== null ? (
      <button
        type="button"
        onClick={() => actions.openProjectHome(projectId)}
        // Gives way before the thread's own title does, down to a few letters, then altogether.
        className="-ml-1 h-6 max-w-64 min-w-10 shrink-[3] @max-[14rem]/page-header:hidden truncate rounded-sm px-1 text-sm font-medium tracking-normal text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
      >
        {projectName}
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
      <ChevronRightIcon
        aria-hidden="true"
        className="size-3.5 shrink-0 text-muted-foreground @max-[14rem]/page-header:hidden"
      />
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

  const isInside = parentId !== null && parentTitle !== null;
  const heading = (
    <h1 data-studio-heading="" className={headingClass}>
      {isInside ? null : projectSegment}
      {isInside ? null : separator}
      {renamingChatId === selectedChatId ? (
        <StudioInlineTitleInput
          initial={chatTitle}
          label={`Rename ${chatTitle}`}
          className={`w-96 font-sans ${titleClass}`}
          onCommit={(next) => actions.renameChat(selectedChatId, next)}
          onDone={() => setRenamingChatId(null)}
        />
      ) : (
        <button
          type="button"
          title="Rename thread"
          data-studio-thread-title=""
          onClick={() => setRenamingChatId(selectedChatId)}
          className="h-7 min-w-0 truncate rounded-sm px-1 text-left first:-ml-1 hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
        >
          {chatTitle}
        </button>
      )}
    </h1>
  );
  return isInside ? (
    <div data-studio-heading="" className="flex min-w-0 items-center gap-2">
      <StudioParentButton chatId={parentId} title={parentTitle} />
      {heading}
    </div>
  ) : (
    heading
  );
}
