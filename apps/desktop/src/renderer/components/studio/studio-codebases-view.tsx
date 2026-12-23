import type { StudioProject, StudioProjectCodebase } from "@zeke/shared";
import { FolderGit2Icon, PlusIcon } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { StudioCodebaseStorageUsage } from "../../../studioIpc.ts";
import { studioCodebasesIn, studioPersonalCodebases } from "../../lib/studioProjects.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { Button } from "../ui/button.tsx";
import {
  StudioAttachCodebaseDrawer,
  type StudioCodebaseDrawerTarget,
} from "./studio-attach-codebase-drawer.tsx";
import { StudioCodebaseRow } from "./studio-codebase-row.tsx";
import { StudioProjectBadge } from "./studio-project-badge.tsx";
import { StudioRemoveCodebaseDialog } from "./studio-remove-codebase-dialog.tsx";

/**
 * All-projects Codebases view (board 04, R1, R6): surfaces Personal (No project)
 * codebases alongside each project's codebases so repos cloned outside a project
 * are always easy to find, move into a project, or remove safely.
 */
export function StudioCodebasesView() {
  const scope = useStudioStore((s) => s.scope);
  const codebases = useStudioStore((s) => s.codebases);
  const projects = useStudioStore((s) => s.projects);
  const actions = useStudioStore((s) => s.actions);

  const [drawer, setDrawer] = useState<{
    readonly projectId: string | null;
    readonly projectName: string;
    readonly target: StudioCodebaseDrawerTarget;
  } | null>(null);
  const [removing, setRemoving] = useState<StudioProjectCodebase | null>(null);
  const [removeOpen, setRemoveOpen] = useState(false);
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [usage, setUsage] = useState<StudioCodebaseStorageUsage | null>(null);

  const personalCodebases = useMemo(() => studioPersonalCodebases(codebases), [codebases]);
  const projectGroups = useMemo<
    ReadonlyArray<{
      readonly project: StudioProject;
      readonly items: ReadonlyArray<StudioProjectCodebase>;
    }>
  >(
    () =>
      projects
        .map((project) => ({
          project,
          items: studioCodebasesIn(codebases, project.projectId),
        }))
        .filter((group) => group.items.length > 0),
    [projects, codebases],
  );

  const managedIdsKey = useMemo(() => codebases.map((c) => c.codebaseId).join(","), [codebases]);

  useEffect(() => {
    if (scope === null || managedIdsKey.length === 0) {
      return undefined;
    }
    let cancelled = false;
    void actions.getCodebaseStorageUsage().then((result) => {
      if (!cancelled && result.ok) {
        setUsage(result.data);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [scope, managedIdsKey, actions]);

  const addPersonalFolder = async () => {
    setError(null);
    setPicking(true);
    const picked = await actions.pickCodebaseFolder();
    setPicking(false);
    if (!picked.ok) {
      setError(picked.message);
      return;
    }
    if (picked.data !== null) {
      setDrawer({
        projectId: null,
        projectName: "Personal",
        target: { kind: "attach", folder: picked.data },
      });
    }
  };

  const askRemove = (codebase: StudioProjectCodebase) => {
    setRemoving(codebase);
    setRemoveOpen(true);
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 py-6 sm:px-6">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-col gap-0.5">
              <p className="text-[13px]/5 text-muted-foreground">
                Attached folders stay untouched on disk when detached. Repositories cloned or
                created by Studio can be moved to Trash here.
              </p>
            </div>
            <Button
              type="button"
              variant="outline"
              size="md"
              disabled={picking}
              onClick={() => {
                void addPersonalFolder();
              }}
              className="shrink-0 gap-1.5 text-[12px]/4"
            >
              <PlusIcon aria-hidden="true" className="size-3.5" />
              Add folder
            </Button>
          </div>

          {error !== null ? (
            <p role="alert" className="text-[12px]/4 text-destructive">
              {error}
            </p>
          ) : null}

          {codebases.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border py-12 text-center">
              <FolderGit2Icon aria-hidden="true" className="size-6 text-muted-foreground" />
              <p className="text-[14px]/5 font-medium text-foreground">No codebases yet</p>
              <p className="max-w-sm text-[12.5px]/5 text-muted-foreground">
                Attach a local folder or ask an agent to clone a repository in any thread.
              </p>
            </div>
          ) : null}

          {personalCodebases.length > 0 ? (
            <section aria-label="Personal codebases" className="flex flex-col gap-2">
              <h3 className="font-mono text-[11px]/4 font-medium tracking-wide text-muted-foreground uppercase">
                Personal (No project) · {personalCodebases.length}
              </h3>
              <ul className="flex flex-col gap-1.5">
                {personalCodebases.map((codebase) => (
                  <StudioCodebaseRow
                    key={codebase.codebaseId}
                    codebase={codebase}
                    projects={projects}
                    sizeBytes={usage?.byCodebaseId[codebase.codebaseId]}
                    onConfigure={() =>
                      setDrawer({
                        projectId: null,
                        projectName: "Personal",
                        target: { kind: "configure", codebase },
                      })
                    }
                    onRemove={() => askRemove(codebase)}
                    onMoveError={setError}
                  />
                ))}
              </ul>
            </section>
          ) : null}

          {projectGroups.map(({ project, items }) => (
            <section
              key={project.projectId}
              aria-label={`${project.name} codebases`}
              className="flex flex-col gap-2"
            >
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => actions.openProjectHome(project.projectId)}
                  className="inline-flex items-center gap-2 text-left hover:underline focus-visible:outline-2 focus-visible:outline-ring"
                >
                  <StudioProjectBadge name={project.name} tintIndex={project.tintIndex} />
                  <span className="font-mono text-[11px]/4 font-medium tracking-wide text-muted-foreground uppercase">
                    {project.name} · {items.length}
                  </span>
                </button>
              </div>
              <ul className="flex flex-col gap-1.5">
                {items.map((codebase) => (
                  <StudioCodebaseRow
                    key={codebase.codebaseId}
                    codebase={codebase}
                    projects={projects}
                    sizeBytes={usage?.byCodebaseId[codebase.codebaseId]}
                    onConfigure={() =>
                      setDrawer({
                        projectId: project.projectId,
                        projectName: project.name,
                        target: { kind: "configure", codebase },
                      })
                    }
                    onRemove={() => askRemove(codebase)}
                    onMoveError={setError}
                  />
                ))}
              </ul>
            </section>
          ))}
        </div>
      </div>

      {drawer !== null ? (
        <StudioAttachCodebaseDrawer
          projectId={drawer.projectId}
          projectName={drawer.projectName}
          target={drawer.target}
          onClose={() => setDrawer(null)}
        />
      ) : null}

      <StudioRemoveCodebaseDialog
        open={removeOpen}
        onOpenChange={setRemoveOpen}
        codebase={removing}
      />
    </div>
  );
}
