import { type FormEvent, useId, useState } from "react";
import type { ConnectionProject } from "../../../localServersIpc.ts";
import { useDialogSave } from "../../lib/useDialogSave.ts";
import type { Waiting } from "../../lib/useWaiting.ts";
import { Notice } from "../notice.tsx";
import { Button } from "../ui/button.tsx";
import { Checkbox } from "../ui/checkbox.tsx";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog.tsx";
import { RadioGroup, RadioGroupItem } from "../ui/radio-group.tsx";
import { SavingStatus } from "./saving-status.tsx";

interface Choice {
  readonly projects: ReadonlyArray<ConnectionProject>;
  /** `null` for all; empty when it is used nowhere. */
  readonly chosen: ReadonlyArray<string> | null;
}

/** In which of the open workspace's projects agents may use the app (board b19G). */
export function ConnectionProjectsDialog({
  open,
  name,
  onOpenChange,
  onSave,
  onRefusedUnseen,
  ...choice
}: Choice & {
  open: boolean;
  name: string;
  onOpenChange: (open: boolean) => void;
  /** `null` once saved, else why not. */
  onSave: (projectIds: ReadonlyArray<string> | null) => Promise<string | null>;
  /** Refused after the dialog was closed. */
  onRefusedUnseen: (message: string) => void;
}) {
  const { waiting, notice, changeOpen, save } = useDialogSave({
    open,
    onOpenChange,
    onSave,
    onRefusedUnseen,
  });
  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogContent className="sm:max-w-[440px]" showCloseButton={waiting !== "saving"}>
        <DialogHeader>
          <DialogTitle className="wrap-anywhere">Where can agents use {name}?</DialogTitle>
        </DialogHeader>
        <ProjectsForm {...choice} name={name} waiting={waiting} notice={notice} onSave={save} />
      </DialogContent>
    </Dialog>
  );
}

function ProjectsForm({
  name,
  projects,
  chosen,
  waiting,
  notice,
  onSave,
}: Choice & {
  name: string;
  waiting: Waiting;
  notice: string | null;
  onSave: (projectIds: ReadonlyArray<string> | null) => Promise<void>;
}) {
  const [isEvery, setEvery] = useState(chosen === null);
  const [ticked, setTicked] = useState<ReadonlySet<string>>(() => new Set(chosen ?? []));
  const isSaving = waiting !== null;
  const baseId = useId();
  const picked = projects.flatMap(({ projectId }) => (ticked.has(projectId) ? [projectId] : []));
  const isEmpty = !isEvery && picked.length === 0;
  const save = (event: FormEvent) => {
    event.preventDefault();
    if (!isEmpty) {
      void onSave(isEvery ? null : picked);
    }
  };
  return (
    <form className="flex min-w-0 flex-col gap-5" onSubmit={save}>
      <div className="flex flex-col gap-4">
        <RadioGroup
          aria-label="Projects"
          disabled={isSaving}
          value={isEvery ? "every" : "some"}
          onValueChange={(next) => setEvery(next === "every")}
          className="gap-4"
        >
          <label className="flex items-center gap-3 text-sm">
            <RadioGroupItem value="every" aria-labelledby={`${baseId}-every`} />
            <span id={`${baseId}-every`}>Every project, and threads without one</span>
          </label>
          {projects.length === 0 ? null : (
            <label className="flex items-center gap-3 text-sm">
              <RadioGroupItem value="some" aria-labelledby={`${baseId}-some`} />
              <span id={`${baseId}-some`}>Only these projects</span>
            </label>
          )}
        </RadioGroup>
        {isEvery || projects.length === 0 ? null : (
          <ul
            aria-label="Only these projects"
            className="flex max-h-[40vh] flex-col gap-4 overflow-y-auto py-0.5 pl-7"
          >
            {projects.map(({ projectId, name: project }) => (
              <li key={projectId}>
                <label className="flex items-center gap-3 text-sm">
                  <Checkbox
                    aria-labelledby={`${baseId}-${projectId}`}
                    checked={ticked.has(projectId)}
                    disabled={isSaving}
                    onCheckedChange={(checked) =>
                      setTicked((current) => {
                        const next = new Set(current);
                        if (checked === true) {
                          next.add(projectId);
                        } else {
                          next.delete(projectId);
                        }
                        return next;
                      })
                    }
                  />
                  <span id={`${baseId}-${projectId}`} className="min-w-0 truncate">
                    {project}
                  </span>
                </label>
              </li>
            ))}
          </ul>
        )}
      </div>
      <Notice text={notice} />
      {isEvery ? null : (
        <p className="text-detail leading-5 text-muted-foreground">
          {projects.length === 0
            ? "There are no projects here to pick from yet."
            : isEmpty
              ? "Pick at least one."
              : `Threads at work in other projects lose ${name} now.`}
        </p>
      )}
      <SavingStatus waiting={waiting} isQuiet />
      <DialogFooter>
        <DialogClose
          render={<Button type="button" variant="outline" disabled={waiting === "saving"} />}
        >
          {waiting === "slow" ? "Close" : "Cancel"}
        </DialogClose>
        <Button type="submit" disabled={isSaving || isEmpty} focusableWhenDisabled>
          {isSaving ? "Saving…" : "Save"}
        </Button>
      </DialogFooter>
    </form>
  );
}
