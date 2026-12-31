import { type FormEvent, useId, useState } from "react";
import type { ConnectedAgentEncoded } from "../../../connectedAgentsIpc.ts";
import { useMounted } from "../../lib/useMounted.ts";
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
import { RadioGroup, RadioGroupItem } from "../ui/radio-group.tsx";

/** A choice of workspaces, made from what `agent` was when it was shown. */
export interface WorkspacesChoice {
  readonly agent: ConnectedAgentEncoded;
  readonly workspaces?: "all" | ReadonlyArray<string>;
  readonly allowAgain: ReadonlyArray<string>;
}

/** `null` once saved. `fresh` is the agent as it is now, when what was shown is out of date. */
export type SaveWorkspaces = (choice: WorkspacesChoice) => Promise<{
  readonly message: string;
  readonly fresh?: ConnectedAgentEncoded | undefined;
} | null>;

/** Where the agent works: only the workspaces picked, or all of them (as the approval page asks). */
export function AgentWorkspacesDialog({
  open,
  agent,
  onOpenChange,
  onSave,
}: {
  open: boolean;
  agent: ConnectedAgentEncoded;
  onOpenChange: (open: boolean) => void;
  onSave: SaveWorkspaces;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[440px]">
        <DialogHeader>
          <DialogTitle className="wrap-anywhere">Where {agent.name} works</DialogTitle>
          <DialogDescription>In a workspace, it sees only what you can see.</DialogDescription>
        </DialogHeader>
        <WorkspacesForm agent={agent} onSave={onSave} onClose={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

const workingIn = (agent: ConnectedAgentEncoded): ReadonlySet<string> =>
  new Set(agent.workspaces.filter((one) => one.allowed && !one.turnedOff).map((one) => one.id));

function WorkspacesForm({
  agent,
  onSave,
  onClose,
}: {
  agent: ConnectedAgentEncoded;
  onSave: SaveWorkspaces;
  onClose: () => void;
}) {
  // What the choice is made from: it stays as it was shown while the page behind reads again.
  const [shown, setShown] = useState(agent);
  const [all, setAll] = useState(agent.allWorkspaces);
  const [ticked, setTicked] = useState(() => workingIn(agent));
  const [notice, setNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const mounted = useMounted();
  const baseId = useId();

  const tick = (id: string, on: boolean) =>
    setTicked((current) => {
      const next = new Set(current);
      if (on) {
        next.add(id);
      } else {
        next.delete(id);
      }
      return next;
    });

  const save = async (event: FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setNotice(null);
    const refused = await onSave({
      agent: shown,
      workspaces: all ? "all" : [...ticked],
      allowAgain: shown.workspaces
        .filter((one) => one.mustAllowAgain && ticked.has(one.id))
        .map((one) => one.id),
    });
    if (!mounted.current) {
      return;
    }
    setSaving(false);
    if (refused === null) {
      onClose();
      return;
    }
    setNotice(refused.message);
    if (refused.fresh !== undefined) {
      setShown(refused.fresh);
      setAll(refused.fresh.allWorkspaces);
      setTicked(workingIn(refused.fresh));
    }
  };

  // With all of them, only those that wait for the person are still a question.
  const asked = shown.workspaces.filter((one) => !all || (one.mustAllowAgain && !one.turnedOff));
  const choices =
    asked.length === 0 ? null : (
      <ul className="flex max-h-[40vh] flex-col gap-3 overflow-y-auto py-0.5 pl-7">
        {asked.map(({ id, name, turnedOff, mustAllowAgain }) => {
          const why = turnedOff
            ? "An admin turned off connected agents here."
            : mustAllowAgain
              ? "Agents were turned off and on again here. Tick it to allow it again."
              : null;
          return (
            <li key={id} className="flex items-start gap-3">
              <Checkbox
                className="mt-0.5"
                aria-labelledby={`${baseId}-${id}`}
                {...(why === null ? {} : { "aria-describedby": `${baseId}-${id}-why` })}
                checked={ticked.has(id)}
                disabled={turnedOff}
                onCheckedChange={(checked) => tick(id, checked === true)}
              />
              <div className="min-w-0">
                <button
                  type="button"
                  tabIndex={-1}
                  id={`${baseId}-${id}`}
                  disabled={turnedOff}
                  onClick={() => tick(id, !ticked.has(id))}
                  className="block max-w-full truncate text-left text-sm disabled:text-muted-foreground"
                >
                  {name}
                </button>
                {why === null ? null : (
                  <p id={`${baseId}-${id}-why`} className="text-detail text-muted-foreground">
                    {why}
                  </p>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    );
  return (
    <form className="flex min-w-0 flex-col gap-5" onSubmit={(event) => void save(event)}>
      <RadioGroup
        aria-label="Workspaces"
        value={all ? "all" : "these"}
        onValueChange={(value) => setAll(value === "all")}
        className="gap-3"
      >
        <label className="flex items-center gap-3 text-sm font-medium">
          <RadioGroupItem value="these" />
          Only these workspaces
        </label>
        {all ? null : choices}
        <label className="flex items-start gap-3 text-sm font-medium">
          <RadioGroupItem value="all" className="mt-0.5" />
          <span className="flex flex-col">
            All my workspaces
            <span className="text-detail font-normal text-muted-foreground">
              Including any you join later.
            </span>
          </span>
        </label>
        {all ? choices : null}
      </RadioGroup>
      <Notice text={notice} />
      {!all && ticked.size === 0 ? (
        <p className="text-detail text-muted-foreground">
          Pick at least one. To stop it everywhere, disconnect it.
        </p>
      ) : null}
      <DialogFooter>
        <DialogClose render={<Button type="button" variant="outline" />}>Cancel</DialogClose>
        <Button type="submit" disabled={saving || (!all && ticked.size === 0)}>
          Save
        </Button>
      </DialogFooter>
    </form>
  );
}
