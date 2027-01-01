import { type FormEvent, useId, useState } from "react";
import { useDialogSave } from "../../lib/useDialogSave.ts";
import type { Waiting } from "../../lib/useWaiting.ts";
import { Notice } from "../notice.tsx";
import { Button } from "../ui/button.tsx";
import { Checkbox } from "../ui/checkbox.tsx";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog.tsx";
import { SavingStatus } from "./saving-status.tsx";

export interface WorkspaceChoice {
  readonly id: string;
  readonly name: string;
}

/** In which of the account's workspaces agents may use the app. */
export function ConnectionWorkspacesDialog({
  open,
  name,
  workspaces,
  chosen,
  onOpenChange,
  onSave,
  onRefusedUnseen,
}: {
  open: boolean;
  name: string;
  workspaces: ReadonlyArray<WorkspaceChoice>;
  chosen: ReadonlyArray<string>;
  onOpenChange: (open: boolean) => void;
  /** `null` once saved, else why not. */
  onSave: (workspaceIds: ReadonlyArray<string>) => Promise<string | null>;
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
          <DialogTitle className="wrap-anywhere">Where {name} works</DialogTitle>
          <DialogDescription>
            Studio agents can use it in the workspaces you pick, always signed in as you.
          </DialogDescription>
        </DialogHeader>
        <WorkspacesForm
          workspaces={workspaces}
          chosen={chosen}
          waiting={waiting}
          notice={notice}
          onSave={save}
        />
      </DialogContent>
    </Dialog>
  );
}

function WorkspacesForm({
  workspaces,
  chosen,
  waiting,
  notice,
  onSave,
}: {
  workspaces: ReadonlyArray<WorkspaceChoice>;
  chosen: ReadonlyArray<string>;
  waiting: Waiting;
  notice: string | null;
  onSave: (workspaceIds: ReadonlyArray<string>) => Promise<void>;
}) {
  const [ticked, setTicked] = useState<ReadonlySet<string>>(() => new Set(chosen));
  const baseId = useId();
  // A workspace the person left is not theirs to choose any more.
  const picked = workspaces.filter((one) => ticked.has(one.id)).map((one) => one.id);

  const isSaving = waiting !== null;
  return (
    <form
      className="flex min-w-0 flex-col gap-5"
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        void onSave(picked);
      }}
    >
      <ul
        aria-label="Workspaces"
        className="flex max-h-[40vh] flex-col gap-3 overflow-y-auto py-0.5"
      >
        {workspaces.map(({ id, name }) => (
          <li key={id}>
            <label className="flex items-center gap-3 text-sm">
              <Checkbox
                aria-labelledby={`${baseId}-${id}`}
                checked={ticked.has(id)}
                disabled={isSaving}
                onCheckedChange={(checked) =>
                  setTicked((current) => {
                    const next = new Set(current);
                    if (checked === true) {
                      next.add(id);
                    } else {
                      next.delete(id);
                    }
                    return next;
                  })
                }
              />
              <span id={`${baseId}-${id}`} className="min-w-0 truncate">
                {name}
              </span>
            </label>
          </li>
        ))}
      </ul>
      <Notice text={notice} />
      {picked.length === 0 ? (
        <p className="text-detail text-muted-foreground">
          Pick at least one. To stop it everywhere, disconnect it.
        </p>
      ) : null}
      <SavingStatus waiting={waiting} isQuiet />
      <DialogFooter>
        <DialogClose
          render={<Button type="button" variant="outline" disabled={waiting === "saving"} />}
        >
          {waiting === "slow" ? "Close" : "Cancel"}
        </DialogClose>
        <Button type="submit" disabled={isSaving || picked.length === 0} focusableWhenDisabled>
          {isSaving ? "Saving…" : "Save"}
        </Button>
      </DialogFooter>
    </form>
  );
}
