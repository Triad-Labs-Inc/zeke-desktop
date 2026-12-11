import { docFolderNameMaxLength, docTitleMaxLength } from "@zeke/shared/docRules";
import { type FormEvent, useId, useState } from "react";
import { docTitleOf } from "../lib/docsSidebar.ts";
import type { DocsController } from "../lib/useDocs.ts";
import { Notice } from "./notice.tsx";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "./ui/alert-dialog.tsx";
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
import { Input } from "./ui/input.tsx";
import { Label } from "./ui/label.tsx";

/** A dialog the Docs sidebar or the page bar asks for. */
export type DocDialogRequest =
  | { readonly kind: "new-folder" }
  | { readonly kind: "rename-folder"; readonly folderId: string; readonly name: string }
  | { readonly kind: "delete-folder"; readonly folderId: string; readonly name: string }
  | { readonly kind: "rename-doc"; readonly docId: string; readonly title: string }
  | {
      readonly kind: "delete-doc";
      readonly docId: string;
      readonly title: string;
      readonly shared: boolean;
    };

/**
 * The one dialog open, as `request` says, over the Docs sidebar or the
 * page bar: naming a folder or a doc, or confirming a delete. It closes
 * itself (`onClose`) once the action is done; a failure keeps it open with
 * the sentence that says why.
 */
export function DocDialogs({
  request,
  docs,
  onClose,
}: {
  request: DocDialogRequest | null;
  docs: DocsController;
  onClose: () => void;
}) {
  const named = isNameRequest(request) ? request : null;
  return (
    <>
      <NameDialog
        // Afresh for each request, so its field starts from what it names.
        key={named === null ? "none" : dialogSpecOf(named).key}
        request={named}
        docs={docs}
        onClose={onClose}
      />
      <DeleteDialog request={request} docs={docs} onClose={onClose} />
    </>
  );
}

type NameRequest = Extract<
  DocDialogRequest,
  { readonly kind: "new-folder" | "rename-folder" | "rename-doc" }
>;

const isNameRequest = (request: DocDialogRequest | null): request is NameRequest =>
  request !== null &&
  (request.kind === "new-folder" ||
    request.kind === "rename-folder" ||
    request.kind === "rename-doc");

/** What a naming dialog shows for its request. */
function dialogSpecOf(request: NameRequest) {
  if (request.kind === "new-folder") {
    return {
      key: "new-folder",
      initial: "",
      title: "New folder",
      description: "Folders keep your Private docs together. Only you see them.",
      submitLabel: "Create folder",
    };
  }
  if (request.kind === "rename-folder") {
    return {
      key: `folder ${request.folderId}`,
      initial: request.name,
      title: "Rename folder",
      description: "Only you see your folders.",
      submitLabel: "Save",
    };
  }
  return {
    key: `doc ${request.docId}`,
    initial: request.title,
    title: "Rename doc",
    description: "Everyone who has this doc sees the new title.",
    submitLabel: "Save",
  };
}

function NameDialog({
  request,
  docs,
  onClose,
}: {
  request: NameRequest | null;
  docs: DocsController;
  onClose: () => void;
}) {
  const spec = request === null ? null : dialogSpecOf(request);
  const [value, setValue] = useState(spec?.initial ?? "");
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const fieldId = useId();
  const isDoc = request?.kind === "rename-doc";
  // A doc may be untitled; a folder needs a name.
  const blocked = pending || (!isDoc && value.trim() === "");

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (request === null || blocked) {
      return;
    }
    setPending(true);
    setFailure(null);
    const name = value.trim();
    const options = { showsOwnError: true };
    const error =
      request.kind === "new-folder"
        ? await docs.createFolder(name, options)
        : request.kind === "rename-folder"
          ? await docs.renameFolder(request.folderId, name, options)
          : await docs.renameDoc(request.docId, name, options);
    setPending(false);
    if (error === null) {
      onClose();
    } else {
      setFailure(error);
    }
  };

  return (
    <Dialog
      open={request !== null}
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{spec?.title}</DialogTitle>
          <DialogDescription>{spec?.description}</DialogDescription>
        </DialogHeader>
        <form onSubmit={(event) => void submit(event)} className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={fieldId}>{isDoc ? "Title" : "Name"}</Label>
            <Input
              id={fieldId}
              autoFocus
              value={value}
              placeholder={isDoc ? "Untitled" : undefined}
              maxLength={isDoc ? docTitleMaxLength : docFolderNameMaxLength}
              onValueChange={setValue}
            />
          </div>
          <Notice text={failure} />
          <DialogFooter>
            <DialogClose render={<Button variant="outline" type="button" />}>Cancel</DialogClose>
            <Button type="submit" disabled={blocked}>
              {spec?.submitLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

type DeleteRequest = Extract<DocDialogRequest, { readonly kind: "delete-doc" | "delete-folder" }>;

function DeleteDialog({
  request,
  docs,
  onClose,
}: {
  request: DocDialogRequest | null;
  docs: DocsController;
  onClose: () => void;
}) {
  const asked: DeleteRequest | null =
    request?.kind === "delete-doc" || request?.kind === "delete-folder" ? request : null;
  // Kept while the dialog closes, so its words never change under the animation.
  const [shown, setShown] = useState(asked);
  if (asked !== null && asked !== shown) {
    setShown(asked);
  }
  const target = asked ?? shown;
  const [failure, setFailure] = useState<{
    readonly for: DeleteRequest;
    readonly text: string;
  } | null>(null);
  return (
    <AlertDialog
      open={asked !== null}
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {target?.kind === "delete-folder"
              ? `Delete the folder “${target.name}”?`
              : `Delete “${docTitleOf(target?.title ?? "")}”?`}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {target?.kind === "delete-folder"
              ? "Its docs move to Private. No doc is deleted."
              : target?.shared === true
                ? "It is deleted for everyone who has it. This can't be undone."
                : "It is deleted for good. This can't be undone."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <Notice text={failure !== null && failure.for === target ? failure.text : null} />
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            action={async () => {
              if (target === null) {
                return;
              }
              setFailure(null);
              const options = { showsOwnError: true };
              const error =
                target.kind === "delete-folder"
                  ? await docs.deleteFolder(target.folderId, options)
                  : await docs.deleteDoc(target.docId, options);
              if (error !== null) {
                setFailure({ for: target, text: error });
                // A rejected action keeps the dialog open, its sentence showing.
                throw new Error(error);
              }
            }}
          >
            {target?.kind === "delete-folder" ? "Delete folder" : "Delete doc"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
