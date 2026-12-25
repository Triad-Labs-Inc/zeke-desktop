import type { StudioThreadMessage } from "@zeke/shared";
import { studioRepositoryQuestionText } from "@zeke/shared/studioQuestions";
import { FolderIcon, GitBranchIcon, LinkIcon, PlusIcon } from "lucide-react";
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import type { StudioQuestionReply } from "../../../studioIpc.ts";
import { activeProjectIdOf } from "../../lib/studioProjects.ts";
import { type StudioRepoChoice, studioRepoChoices } from "../../lib/studioRepoChoices.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import {
  StudioAttachCodebaseDrawer,
  type StudioCodebaseDrawerTarget,
} from "./studio-attach-codebase-drawer.tsx";
import { studioCardTitleClass } from "./studio-card.tsx";
import { StudioNewRepoDialog } from "./studio-new-repo-dialog.tsx";

/**
 * "Which repo is this for?", which an agent can ask for but neither word nor
 * draw. Its last two rows lead to Zeke's own drawer and dialog, and closing
 * either without finishing leaves the question open.
 */

function ChoiceRow({
  icon,
  name,
  detail,
  path,
  disabled,
  onChoose,
}: {
  readonly icon: ReactNode;
  readonly name: string;
  readonly detail?: string;
  /** Where it is, for when the row is too narrow to say which one it is. */
  readonly path?: string;
  readonly disabled: boolean;
  readonly onChoose: () => void;
}) {
  return (
    // Not `disabled`, which would drop the focus while the system's folder dialog is open.
    <button
      type="button"
      aria-label={detail === undefined ? undefined : `${name}, ${detail}`}
      title={path}
      aria-disabled={disabled}
      onClick={() => {
        if (!disabled) onChoose();
      }}
      className="flex h-11 w-full shrink-0 items-center gap-3 rounded-lg px-2.5 text-left not-aria-disabled:hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring aria-disabled:opacity-50 [&>svg]:size-4 [&>svg]:shrink-0 [&>svg]:text-muted-foreground"
    >
      {icon}
      <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">{name}</span>
      {detail === undefined ? null : (
        <span className="max-w-1/2 truncate text-detail text-muted-foreground">{detail}</span>
      )}
    </button>
  );
}

function RepoRow({
  choice: { codebase, detail },
  disabled,
  onChoose,
}: {
  readonly choice: StudioRepoChoice;
  readonly disabled: boolean;
  readonly onChoose: () => void;
}) {
  const Icon = codebase.isGitRepo ? GitBranchIcon : FolderIcon;
  return (
    <li>
      <ChoiceRow
        icon={<Icon aria-hidden="true" />}
        name={codebase.name}
        detail={detail}
        path={codebase.rootPath}
        disabled={disabled}
        onChoose={onChoose}
      />
    </li>
  );
}

export function StudioRepoQuestion({
  question,
  disabled = false,
  onReply,
}: {
  readonly question: Pick<StudioThreadMessage, "fromChatId">;
  /** While an answer is on its way. */
  readonly disabled?: boolean;
  readonly onReply: (reply: StudioQuestionReply) => void;
}) {
  const actions = useStudioStore((s) => s.actions);
  const projects = useStudioStore((s) => s.projects);
  const codebases = useStudioStore((s) => s.codebases);
  const threadProjectId = useStudioStore(
    (s) =>
      s.chats.find(({ chat }) => chat.chatId === question.fromChatId)?.chat.projectId ??
      (question.fromChatId === null
        ? null
        : (s.chatPages[question.fromChatId]?.chat.projectId ?? null)),
  );
  const projectId = activeProjectIdOf(threadProjectId, projects);
  const project = projects.find((entry) => entry.projectId === projectId);
  const { linked, elsewhere } = useMemo(
    () => studioRepoChoices(codebases, projects, projectId),
    [codebases, projects, projectId],
  );
  const [picking, setPicking] = useState(false);
  const [drawer, setDrawer] = useState<StudioCodebaseDrawerTarget | null>(null);
  const [isCreating, setIsCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const titleId = useId();
  const isLocked = disabled || picking;

  const isShownRef = useRef(true);
  useEffect(() => {
    isShownRef.current = true;
    return () => {
      isShownRef.current = false;
    };
  }, []);

  /** Not once this is gone: a repo linked meanwhile is there to pick if the question still is. */
  const choose = (codebaseId: string) => {
    if (isShownRef.current) onReply({ kind: "repository", codebaseId });
  };

  /** Only the person's Trust and link opens a folder to agents, also one another project has. */
  const link = async (linkedCodebaseId?: string) => {
    setError(null);
    setPicking(true);
    const picked = await actions.pickCodebaseFolder(linkedCodebaseId);
    setPicking(false);
    if (!picked.ok) {
      setError(picked.message);
    } else if (picked.data !== null) {
      const { rootPath } = picked.data;
      const already = linked.find(({ codebase }) => codebase.rootPath === rootPath);
      if (already === undefined) {
        setDrawer({ kind: "attach", folder: picked.data });
      } else {
        choose(already.codebase.codebaseId);
      }
    }
  };

  const count = linked.length + elsewhere.length;

  return (
    // `ph-no-capture`: names and paths of repos never reach session replay.
    <div
      role="group"
      aria-labelledby={titleId}
      className="ph-no-capture flex flex-col px-2 pt-1 pb-2"
    >
      <p id={titleId} className={cn("px-2.5 pt-2 pb-2.5", studioCardTitleClass)}>
        {studioRepositoryQuestionText}
      </p>
      {count === 0 ? null : (
        <>
          <ul className="flex max-h-88 flex-col overflow-y-auto">
            {linked.map((choice) => (
              <RepoRow
                key={choice.codebase.codebaseId}
                choice={choice}
                disabled={isLocked}
                onChoose={() => choose(choice.codebase.codebaseId)}
              />
            ))}
            {elsewhere.map((choice) => (
              <RepoRow
                key={choice.codebase.codebaseId}
                choice={choice}
                disabled={isLocked}
                onChoose={() => {
                  void link(choice.codebase.codebaseId);
                }}
              />
            ))}
          </ul>
          <div role="separator" className="mx-2.5 my-2 h-px bg-border" />
        </>
      )}
      <ChoiceRow
        icon={<LinkIcon aria-hidden="true" />}
        name="Link an existing repo…"
        disabled={isLocked}
        onChoose={() => {
          void link();
        }}
      />
      <ChoiceRow
        icon={<PlusIcon aria-hidden="true" />}
        name="Create a new repo…"
        disabled={isLocked}
        onChoose={() => {
          setError(null);
          setIsCreating(true);
        }}
      />
      <div className="pt-1">
        <Button
          variant="ghost"
          disabled={isLocked}
          onClick={() => onReply({ kind: "skip" })}
          className="-ml-0.75 text-muted-foreground"
        >
          Skip
        </Button>
      </div>
      {error === null ? null : (
        <p role="alert" className="px-2.5 py-2 text-detail wrap-anywhere text-destructive">
          {error}
        </p>
      )}
      {drawer === null ? null : (
        <StudioAttachCodebaseDrawer
          projectId={projectId}
          projectName={project?.name ?? "Personal"}
          target={drawer}
          onLinked={({ codebaseId }) => choose(codebaseId)}
          onClose={() => setDrawer(null)}
        />
      )}
      {isCreating ? (
        <StudioNewRepoDialog
          projectId={projectId}
          projectName={project?.name ?? "Personal"}
          onCreated={({ codebaseId }) => choose(codebaseId)}
          onClose={() => setIsCreating(false)}
        />
      ) : null}
    </div>
  );
}
