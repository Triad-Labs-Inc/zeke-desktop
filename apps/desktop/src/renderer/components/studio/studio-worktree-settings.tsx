import type { StudioProjectCodebase } from "@zeke/shared";
import type { StudioPrivateFilesFound } from "@zeke/shared/studioPrivateFiles";
import { resolveStudioSettings } from "@zeke/shared/studioTitles";
import { ChevronDownIcon } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { describePrivateFiles } from "../../lib/studioPrivateFileChoices.ts";
import { studioStore, useStudioStore } from "../../lib/studioStore.ts";
import { SettingsCard, SettingsGroup, SettingsRow } from "../settings-rows.tsx";
import { Button } from "../ui/button.tsx";
import { Switch } from "../ui/switch.tsx";
import { StudioAttachCodebaseDrawer } from "./studio-attach-codebase-drawer.tsx";

/** What a repo's folder holds now, or `"failed"`; missing while Zeke looks. */
type FoundByCodebase = Readonly<Record<string, StudioPrivateFilesFound | "failed">>;

/** Looks through each repo's folder, one at a time, and through one again on `lookAgain`. */
const usePrivateFilesOf = (
  repos: ReadonlyArray<StudioProjectCodebase>,
): { readonly found: FoundByCodebase; readonly lookAgain: (codebaseId: string) => void } => {
  const actions = useStudioStore((s) => s.actions);
  const [found, setFound] = useState<FoundByCodebase>({});
  // So that a repo joining or leaving the list doesn't have every other one searched again.
  const lookedAt = useRef(new Set<string>());
  const idsKey = repos.map((repo) => repo.codebaseId).join("\n");
  useEffect(() => {
    let isCurrent = true;
    void (async () => {
      for (const codebaseId of idsKey.split("\n").filter((id) => id !== "")) {
        if (lookedAt.current.has(codebaseId)) {
          continue;
        }
        const result = await actions.findPrivateFiles({ codebaseId });
        if (!isCurrent) {
          return;
        }
        lookedAt.current.add(codebaseId);
        setFound((prev) => ({ ...prev, [codebaseId]: result.ok ? result.data : "failed" }));
      }
    })();
    return () => {
      isCurrent = false;
    };
  }, [actions, idsKey]);
  const lookAgain = (codebaseId: string) => {
    void actions
      .findPrivateFiles({ codebaseId })
      .then((result) =>
        setFound((prev) => ({ ...prev, [codebaseId]: result.ok ? result.data : "failed" })),
      );
  };
  return { found, lookAgain };
};

function LinkedRepoRow({
  repo,
  projectName,
  found,
  setting,
  onChange,
}: {
  readonly repo: StudioProjectCodebase;
  /** Shown only to tell apart two repos of the same name. */
  readonly projectName: string | null;
  readonly found: StudioPrivateFilesFound | "failed" | undefined;
  readonly setting: boolean;
  readonly onChange: () => void;
}) {
  const titleId = useId();
  const descriptionId = useId();
  const changeId = useId();
  return (
    <SettingsRow
      titleId={titleId}
      descriptionId={descriptionId}
      title={projectName === null ? repo.name : `${repo.name} · ${projectName}`}
      description={
        <span role="status" className="wrap-anywhere">
          {found === undefined
            ? "Looking for private files…"
            : found === "failed"
              ? "Couldn't look for private files in this folder"
              : describePrivateFiles({ found, choice: repo.privateFiles ?? null, setting })}
        </span>
      }
    >
      <Button
        id={changeId}
        type="button"
        variant="outline"
        size="sm"
        aria-labelledby={`${changeId} ${titleId}`}
        aria-describedby={descriptionId}
        onClick={onChange}
      >
        Change
        <ChevronDownIcon aria-hidden="true" className="text-muted-foreground" />
      </Button>
    </SettingsRow>
  );
}

/** Settings › Studio: whether new worktrees get private files, and what each repo copies. */
export function StudioWorktreeSettings() {
  const setting = useStudioStore((s) => resolveStudioSettings(s.studioSettings).copyPrivateFiles);
  const codebases = useStudioStore((s) => s.codebases);
  const projects = useStudioStore((s) => s.projects);
  const busyAction = useStudioStore((s) => s.busyAction);
  const actions = useStudioStore((s) => s.actions);
  const titleId = useId();
  const descriptionId = useId();
  const [changing, setChanging] = useState<StudioProjectCodebase | null>(null);
  const repos = useMemo(() => codebases.filter((codebase) => codebase.isGitRepo), [codebases]);
  const { found, lookAgain } = usePrivateFilesOf(repos);

  const projectNameOf = (repo: StudioProjectCodebase): string =>
    projects.find((project) => project.projectId === repo.projectId)?.name ?? "Personal";
  const isNameShared = (repo: StudioProjectCodebase): boolean =>
    repos.some((other) => other.codebaseId !== repo.codebaseId && other.name === repo.name);

  return (
    <>
      <SettingsGroup label="New worktrees">
        <SettingsCard className="gap-0 py-0">
          <SettingsRow
            titleId={titleId}
            descriptionId={descriptionId}
            title="Always copy private files"
            description="Copies files Git leaves out, like .env, into each new worktree without asking. When this is off, Zeke asks once for each repo you link."
          >
            <Switch
              aria-labelledby={titleId}
              aria-describedby={descriptionId}
              checked={setting}
              disabled={busyAction}
              onCheckedChange={(checked) => {
                void actions.updateStudioSettings({ copyPrivateFiles: checked });
              }}
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsGroup>

      {repos.length > 0 ? (
        <SettingsGroup label="Linked repos">
          {/* `ph-no-capture`: repo and file names never reach session replay (`lib/analytics.ts`). */}
          <SettingsCard className="ph-no-capture gap-0 divide-y py-0">
            {repos.map((repo) => (
              <LinkedRepoRow
                key={repo.codebaseId}
                repo={repo}
                projectName={isNameShared(repo) ? projectNameOf(repo) : null}
                found={found[repo.codebaseId]}
                setting={setting}
                onChange={() => setChanging(repo)}
              />
            ))}
          </SettingsCard>
        </SettingsGroup>
      ) : null}

      {changing !== null ? (
        <StudioAttachCodebaseDrawer
          projectId={changing.projectId}
          projectName={projectNameOf(changing)}
          target={{ kind: "configure", codebase: changing }}
          onClose={() => {
            setChanging(null);
            const { codebases: left } = studioStore.getState();
            if (left.some((codebase) => codebase.codebaseId === changing.codebaseId)) {
              lookAgain(changing.codebaseId);
            }
          }}
        />
      ) : null}
    </>
  );
}
