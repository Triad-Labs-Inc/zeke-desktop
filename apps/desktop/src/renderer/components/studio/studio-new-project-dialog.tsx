import { type FormEvent, useId, useState } from "react";
import { useStudioStore } from "../../lib/studioStore.ts";
import { studioProjectTintClass, studioProjectTintCount } from "../../lib/studioProjects.ts";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog.tsx";
import { Input } from "../ui/input.tsx";
import { Label } from "../ui/label.tsx";
import { Textarea } from "../ui/textarea.tsx";
import { StudioProjectBadge } from "./studio-project-badge.tsx";

const tintIndexes = Array.from({ length: studioProjectTintCount }, (_, index) => index);

/**
 * New project: a name, one of the six warm tints, and optional
 * instructions every thread in it follows. Opens the project's home once made.
 */
export function StudioNewProjectDialog({
  open,
  onOpenChange,
  defaultTintIndex,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly defaultTintIndex: number;
}) {
  const actions = useStudioStore((s) => s.actions);
  const [name, setName] = useState("");
  const [tintIndex, setTintIndex] = useState(defaultTintIndex);
  const [instructions, setInstructions] = useState("");
  const [pending, setPending] = useState(false);
  const nameId = useId();
  const instructionsId = useId();
  const tintLabelId = useId();
  const blocked = pending || name.trim().length === 0;

  const reset = () => {
    setName("");
    setInstructions("");
    setTintIndex(defaultTintIndex);
    setPending(false);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (blocked) {
      return;
    }
    setPending(true);
    const project = await actions.createProject({
      name: name.trim(),
      tintIndex,
      ...(instructions.trim().length > 0 ? { instructions: instructions.trim() } : {}),
    });
    setPending(false);
    if (project !== null) {
      reset();
      onOpenChange(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          reset();
        }
        onOpenChange(next);
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>New project</DialogTitle>
          <DialogDescription>
            Group threads and files. Projects stay private on this computer.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={(event) => void submit(event)} className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={nameId}>Name</Label>
            <div className="flex items-center gap-2">
              <StudioProjectBadge name={name || "?"} tintIndex={tintIndex} size="md" />
              <Input
                id={nameId}
                autoFocus
                value={name}
                maxLength={120}
                placeholder="Q3 Board Prep"
                onValueChange={setName}
              />
            </div>
          </div>
          <div className="flex flex-col gap-1.5">
            <span id={tintLabelId} className="text-[13px]/4 font-medium">
              Colour
            </span>
            <div role="radiogroup" aria-labelledby={tintLabelId} className="flex gap-1.5">
              {tintIndexes.map((index) => (
                <button
                  key={index}
                  type="button"
                  role="radio"
                  aria-checked={tintIndex === index}
                  aria-label={`Colour ${index + 1}`}
                  onClick={() => setTintIndex(index)}
                  className={cn(
                    "size-6 rounded-md border border-transparent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                    studioProjectTintClass(index),
                    tintIndex === index && "border-foreground/60",
                  )}
                />
              ))}
            </div>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={instructionsId}>Instructions (optional)</Label>
            <Textarea
              id={instructionsId}
              value={instructions}
              maxLength={8_000}
              placeholder="How every thread in this project should work."
              className="min-h-20"
              onValueChange={setInstructions}
            />
          </div>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" type="button" />}>Cancel</DialogClose>
            <Button type="submit" disabled={blocked}>
              Create project
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
