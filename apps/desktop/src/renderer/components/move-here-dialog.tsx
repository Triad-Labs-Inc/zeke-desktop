import { useId, useState } from "react";
import type { DocEncoded } from "../../docsIpc.ts";
import { docTitleOf } from "../lib/docsSidebar.ts";
import { docKindOf, kindLabel } from "../lib/spaces.ts";
import type { DocsController } from "../lib/useDocs.ts";
import { cn } from "../lib/utils.ts";
import { DocPlaceDialogs } from "./doc-place-dialogs.tsx";
import { KindTile } from "./doc-kind-mark.tsx";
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
import { RadioGroup, RadioGroupItem } from "./ui/radio-group.tsx";

/**
 * "Move a document here…" from a Space's New menu or its empty state (A2,
 * A3): pick one of the person's own documents that is not in this Space,
 * then the move dialog (A6a, `doc-place-dialogs.tsx`) opens with this
 * Space chosen and says who loses access before anything moves. Only a
 * document's owner moves it, so only theirs are offered.
 */

/** The documents the person may move into `spaceId`: their own, from anywhere else. */
export const movableIntoSpace = (docs: ReadonlyArray<DocEncoded>, spaceId: string) =>
  docs.filter((doc) => doc.isOwner && (doc.spaceId ?? null) !== spaceId);

export function MoveHereDialog({
  docs,
  spaceId,
  spaceName,
  open,
  onClose,
}: {
  docs: DocsController;
  spaceId: string;
  spaceName: string;
  open: boolean;
  onClose: () => void;
}) {
  // The document picked: its move dialog shows in place of the picker.
  const [moving, setMoving] = useState<string | null>(null);
  return (
    <>
      <Dialog
        open={open && moving === null}
        onOpenChange={(next) => {
          if (!next) onClose();
        }}
      >
        {open && moving === null ? (
          <PickForm
            candidates={movableIntoSpace(docs.workspace?.docs ?? [], spaceId)}
            spaceName={spaceName}
            onPick={setMoving}
          />
        ) : null}
      </Dialog>
      <DocPlaceDialogs
        request={moving === null ? null : { kind: "move-to-space", docId: moving, spaceId }}
        docs={docs}
        onClose={() => {
          setMoving(null);
          onClose();
        }}
      />
    </>
  );
}

function PickForm({
  candidates,
  spaceName,
  onPick,
}: {
  candidates: ReadonlyArray<DocEncoded>;
  spaceName: string;
  onPick: (docId: string) => void;
}) {
  const [chosen, setChosen] = useState<string | null>(candidates[0]?.id ?? null);
  const labelId = useId();
  return (
    <DialogContent className="gap-0 p-0 sm:max-w-[480px]">
      <DialogHeader className="gap-1 px-6 pt-5 pb-3">
        <DialogTitle className="font-display text-xl/7 font-bold tracking-[-0.01em]">
          Move a document here
        </DialogTitle>
        <DialogDescription id={labelId} className="text-sm/5">
          {candidates.length === 0
            ? "You have no documents of your own outside this Space."
            : `Choose one of your documents to move into ${spaceName}.`}
        </DialogDescription>
      </DialogHeader>
      {candidates.length === 0 ? null : (
        <RadioGroup
          aria-labelledby={labelId}
          value={chosen}
          onValueChange={(value) => setChosen(typeof value === "string" ? value : null)}
          className="flex max-h-80 flex-col gap-0 overflow-y-auto px-4"
        >
          {candidates.map((doc) => {
            const kind = docKindOf(doc);
            return (
              <label
                key={doc.id}
                className={cn(
                  "flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-2",
                  doc.id === chosen && "bg-accent",
                )}
              >
                <RadioGroupItem value={doc.id} />
                <KindTile kind={kind} />
                <span className="min-w-0 flex-1 truncate text-sm/5 font-medium text-foreground">
                  {docTitleOf(doc.title)}
                </span>
                <span className="text-[13px]/[18px] text-muted-foreground">{kindLabel(kind)}</span>
              </label>
            );
          })}
        </RadioGroup>
      )}
      <DialogFooter className="px-6 pt-4 pb-5">
        <DialogClose render={<Button variant="outline" type="button" />}>Cancel</DialogClose>
        <Button disabled={chosen === null} onClick={() => chosen !== null && onPick(chosen)}>
          Continue
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}
