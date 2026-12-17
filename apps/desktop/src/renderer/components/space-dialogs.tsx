import { spaceDescriptionMaxLength, spaceNameMaxLength } from "@zeke/shared/docRules";
import { EllipsisIcon } from "lucide-react";
import { type FormEvent, useId, useState } from "react";
import type { SpaceEdit } from "../../spacesIpc.ts";
import { useAfterMenuClose } from "../lib/useAfterMenuClose.ts";
import type { DocsController } from "../lib/useDocs.ts";
import { type Confirmation, ConfirmDialog } from "./confirm-dialog.tsx";
import { Notice } from "./notice.tsx";
import { Button } from "./ui/button.tsx";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";
import { Input } from "./ui/input.tsx";
import { Label } from "./ui/label.tsx";

/** What a Space's ⋯ needs of it: its name and description, and what the person may do. */
export interface SpaceMenuTarget {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  /** Who can edit renames and describes it. */
  readonly canEdit: boolean;
  /** The server's word (`canDelete`): its creator while a member, else any editor. */
  readonly canDelete: boolean;
}

type Editing = { readonly kind: "name" } | { readonly kind: "description" };

/**
 * The ⋯ on a Space's page bar: Rename and Edit description for who can
 * edit it, and Delete Space for who may delete it. Deleting asks once,
 * saying its documents are not deleted: each goes back to its owner's
 * Private docs, and everyone else loses access. Nothing shows for who may
 * do none of these.
 */
export function SpaceMenu({ docs, space }: { docs: DocsController; space: SpaceMenuTarget }) {
  const afterMenu = useAfterMenuClose();
  const [editing, setEditing] = useState<Editing | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  if (!space.canEdit && !space.canDelete) {
    return null;
  }
  const askDelete = () =>
    setConfirmation({
      title: `Delete ${space.name}?`,
      description:
        "Its documents are not deleted: each goes back to its owner's Private docs, and everyone else loses access.",
      confirmLabel: "Delete Space",
      onConfirm: async () => {
        const error = await docs.spaces.deleteSpace(space.id);
        // Not `useStillOnWorkspace`: the Space's page drops this menu once
        // main says the Space is gone, often before this answer. `docs` is
        // the workspace's the menu was opened in, so these change only its
        // page and docs, even after another workspace was selected.
        if (error === null) {
          docs.showSpaces({ kind: "overview" });
          docs.reload();
        }
        return error;
      },
    });
  return (
    <>
      <DropdownMenu
        onOpenChange={afterMenu.onOpenChange}
        onOpenChangeComplete={afterMenu.onOpenChangeComplete}
      >
        <DropdownMenuTrigger
          render={
            <Button
              ref={afterMenu.trigger}
              variant="ghost"
              size="icon"
              aria-label="Space options"
              className="size-7 text-muted-foreground [&_svg]:size-[18px]"
            />
          }
        >
          <EllipsisIcon aria-hidden="true" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-48">
          {space.canEdit ? (
            <>
              <DropdownMenuItem
                onSelect={() => afterMenu.afterClose(() => setEditing({ kind: "name" }))}
              >
                Rename
              </DropdownMenuItem>
              <DropdownMenuItem
                onSelect={() => afterMenu.afterClose(() => setEditing({ kind: "description" }))}
              >
                Edit description
              </DropdownMenuItem>
            </>
          ) : null}
          {space.canDelete ? (
            <>
              {space.canEdit ? <DropdownMenuSeparator /> : null}
              <DropdownMenuItem
                variant="destructive"
                onSelect={() => afterMenu.afterClose(askDelete)}
              >
                Delete Space
              </DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog
        open={editing !== null}
        onOpenChange={(open) => {
          if (!open) setEditing(null);
        }}
      >
        {editing === null ? null : (
          <SpaceEditForm
            key={editing.kind}
            editing={editing}
            space={space}
            onSave={(edit) => docs.spaces.updateSpace(space.id, edit)}
            onDone={() => setEditing(null)}
          />
        )}
      </Dialog>
      <ConfirmDialog confirmation={confirmation} onClose={() => setConfirmation(null)} />
    </>
  );
}

function SpaceEditForm({
  editing,
  space,
  onSave,
  onDone,
}: {
  editing: Editing;
  space: SpaceMenuTarget;
  onSave: (edit: SpaceEdit) => Promise<string | null>;
  onDone: () => void;
}) {
  const isName = editing.kind === "name";
  const [value, setValue] = useState(isName ? space.name : (space.description ?? ""));
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const fieldId = useId();
  // A Space needs a name; an empty description clears it.
  const blocked = pending || (isName && value.trim() === "");
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (blocked) {
      return;
    }
    setPending(true);
    setFailure(null);
    const error = await onSave(
      isName ? { name: value.trim() } : { description: value.trim() === "" ? null : value.trim() },
    );
    setPending(false);
    if (error === null) {
      onDone();
    } else {
      setFailure(error);
    }
  };
  return (
    <DialogContent className="sm:max-w-md">
      <DialogHeader>
        <DialogTitle>{isName ? "Rename Space" : "Edit description"}</DialogTitle>
        <DialogDescription>Everyone in this Space sees the change.</DialogDescription>
      </DialogHeader>
      <form onSubmit={(event) => void submit(event)} className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={fieldId}>{isName ? "Name" : "Description"}</Label>
          <Input
            id={fieldId}
            autoFocus
            value={value}
            placeholder={isName ? undefined : "What is this Space for?"}
            maxLength={isName ? spaceNameMaxLength : spaceDescriptionMaxLength}
            onValueChange={setValue}
          />
        </div>
        <Notice text={failure} />
        <DialogFooter>
          <DialogClose render={<Button variant="outline" type="button" />}>Cancel</DialogClose>
          <Button type="submit" disabled={blocked}>
            Save
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}
