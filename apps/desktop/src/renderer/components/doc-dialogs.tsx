import { docFolderNameMaxLength, docTitleMaxLength } from "@zeke/shared/docRules";
import { type FormEvent, useId, useState } from "react";
import { docTitleOf } from "../lib/docsSidebar.ts";
import type { DocsController } from "../lib/useDocs.ts";
import { type Confirmation, ConfirmDialog } from "./confirm-dialog.tsx";
import { DocPlaceDialogs, type DocPlaceRequest } from "./doc-place-dialogs.tsx";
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
import { Input } from "./ui/input.tsx";
import { Label } from "./ui/label.tsx";

/** The Space a folder is in; one of the person's own in Personal without one. */
interface FolderHome {
  readonly space?: { readonly id: string; readonly name: string };
}

/** A dialog the Docs sidebar or the page bar asks for. */
export type DocDialogRequest =
  | ({ readonly kind: "new-folder" } & FolderHome)
  | ({
      readonly kind: "rename-folder";
      readonly folderId: string;
      readonly name: string;
    } & FolderHome)
  | ({
      readonly kind: "delete-folder";
      readonly folderId: string;
      readonly name: string;
    } & FolderHome)
  | { readonly kind: "rename-doc"; readonly docId: string; readonly title: string }
  | {
      readonly kind: "delete-doc";
      readonly docId: string;
      readonly title: string;
      readonly shared: boolean;
    }
  | DocPlaceRequest;

/**
 * The one dialog open, as `request` says, over the Docs sidebar or the
 * page bar: naming a folder or a doc, confirming a delete, or moving a doc
 * into a Space or out of one (`doc-place-dialogs.tsx`). It closes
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
      <DocPlaceDialogs
        request={
          request?.kind === "move-to-space" || request?.kind === "make-private" ? request : null
        }
        docs={docs}
        onClose={onClose}
      />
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
      key: `new-folder ${request.space?.id}`,
      initial: "",
      title: "New folder",
      description:
        request.space === undefined
          ? "Folders keep your docs in Personal together. Only you see them."
          : `Everyone in ${request.space.name} sees its folders.`,
      submitLabel: "Create folder",
    };
  }
  if (request.kind === "rename-folder") {
    return {
      key: `folder ${request.folderId}`,
      initial: request.name,
      title: "Rename folder",
      description:
        request.space === undefined
          ? "Only you see your folders."
          : `Everyone in ${request.space.name} sees the new name.`,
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
      request.kind === "rename-doc"
        ? await docs.renameDoc(request.docId, name, options)
        : request.kind === "new-folder"
          ? request.space === undefined
            ? await docs.createFolder(name, options)
            : await docs.spaces.createFolder(request.space.id, name)
          : request.space === undefined
            ? await docs.renameFolder(request.folderId, name, options)
            : await docs.spaces.renameFolder(request.space.id, request.folderId, name);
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
  return (
    <ConfirmDialog
      confirmation={asked === null ? null : deleteConfirmationOf(asked, docs)}
      onClose={onClose}
    />
  );
}

function deleteConfirmationOf(target: DeleteRequest, docs: DocsController): Confirmation {
  const options = { showsOwnError: true };
  if (target.kind === "delete-folder") {
    const { space } = target;
    return {
      title: `Delete the folder “${target.name}”?`,
      description: `Its docs stay in ${space?.name ?? "Personal"}, outside any folder. No doc is deleted.`,
      confirmLabel: "Delete folder",
      onConfirm: () =>
        space === undefined
          ? docs.deleteFolder(target.folderId, options)
          : docs.spaces.deleteFolder(space.id, target.folderId),
    };
  }
  return {
    title: `Delete “${docTitleOf(target.title)}”?`,
    description: target.shared
      ? "It is deleted for everyone who has it. This can't be undone."
      : "It is deleted for good. This can't be undone.",
    confirmLabel: "Delete doc",
    onConfirm: () => docs.deleteDoc(target.docId, options),
  };
}
