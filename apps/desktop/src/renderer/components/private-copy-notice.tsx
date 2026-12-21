import type { DocKind } from "@zeke/shared/docRules";
import { XIcon } from "lucide-react";
import { use, useId, useState } from "react";
import { studioPrivateCopyTextMaxLength } from "../../studioPrivateCopyIpc.ts";
import {
  studioPrivateCopyDefaultName,
  studioPrivateCopyKindOf,
  studioPrivateCopyNotices,
} from "../../studioPrivateCopyKinds.ts";
import { OpenStudioFileContext, type PrivateCopyController } from "../lib/studioPrivateCopy.ts";
import { Button } from "./ui/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog.tsx";
import { Input } from "./ui/input.tsx";

/**
 * What a Space document's page shows of a private copy (`usePrivateCopy`),
 * for this person alone, as board E30 draws it: the confirmation, where
 * the copy is named, then a dark toast at the bottom left while it saves,
 * once it is saved (with Open, which shows it in Studio without starting
 * a chat), or when it was not (with Try again where that can help).
 * Nothing when no copy was asked for. Kind-neutral: sheets, docs and decks
 * say the same, with their own words from `studioPrivateCopyKinds.ts`.
 * Place it inside a `relative` container: the toast sits at its bottom left.
 */
export function PrivateCopyNotice({
  copy,
  docKind,
  title,
  spaceName,
  count,
}: {
  copy: PrivateCopyController;
  docKind: DocKind;
  /** The document's title, as its page names it. */
  title: string;
  /** Its Space's name; `null` for a document in no Space. */
  spaceName: string | null;
  /** How many parts it has, for a kind whose confirmation counts them (a deck's slides). */
  count?: number;
}) {
  const status = copy.status;
  if (status.step === "idle") {
    return null;
  }
  if (status.step === "confirming") {
    return (
      <PrivateCopyDialog
        copy={copy}
        docKind={docKind}
        title={title}
        spaceName={spaceName}
        count={count}
      />
    );
  }
  return <PrivateCopyToast copy={copy} />;
}

function PrivateCopyDialog({
  copy,
  docKind,
  title,
  spaceName,
  count,
}: {
  copy: PrivateCopyController;
  docKind: DocKind;
  title: string;
  spaceName: string | null;
  count: number | undefined;
}) {
  const kind = studioPrivateCopyKindOf(docKind);
  const copied =
    kind?.copiedCount !== undefined && count !== undefined ? kind.copiedCount(count) : kind?.copied;
  const [name, setName] = useState(() => studioPrivateCopyDefaultName(title));
  const nameId = useId();
  const shown = title.trim() === "" ? "Untitled" : title.trim();
  const take = () => {
    copy.take(name.trim() === "" ? studioPrivateCopyDefaultName(title) : name);
  };
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) copy.dismiss();
      }}
    >
      <DialogContent
        className="gap-0 rounded-xl p-0 shadow-dialog sm:max-w-[500px]"
        initialFocus="[data-private-copy-name]"
      >
        <DialogHeader className="gap-1 px-6 pt-5 pb-3">
          <DialogTitle className="font-display text-lg/6 font-bold tracking-[-0.01em]">
            Take a private copy
          </DialogTitle>
          <DialogDescription className="text-sm/5">
            {kind?.agentsCanEdit === true
              ? `A copy of “${shown}” goes to your Studio. Only you can open it, and your agents can work on it there.`
              : `A copy of “${shown}” goes to your Studio. Only you can open it there.`}
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-4 px-6 pb-2"
          onSubmit={(event) => {
            event.preventDefault();
            take();
          }}
        >
          <section className="flex flex-col gap-1.5">
            <label htmlFor={nameId} className="text-[13px]/4 font-medium text-foreground">
              Name in Studio
            </label>
            <Input
              id={nameId}
              value={name}
              data-private-copy-name=""
              maxLength={studioPrivateCopyTextMaxLength}
              onValueChange={(value) => setName(value)}
            />
          </section>
          <ul aria-label="What the copy holds" className="flex flex-col gap-1 text-[13px]/5">
            {copied === undefined ? null : <SummaryLine mark="✓" text={copied} />}
            <SummaryLine
              mark="–"
              text={`Comments and version history stay in ${spaceName ?? "the original"}`}
            />
            <SummaryLine mark="–" text="The two copies don't sync after this" />
          </ul>
          <DialogFooter className="px-0 pt-3 pb-5">
            <Button variant="outline" type="button" onClick={copy.dismiss}>
              Cancel
            </Button>
            <Button type="submit">Take a copy</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function SummaryLine({ mark, text }: { mark: "✓" | "–"; text: string }) {
  return (
    <li className="flex items-start gap-1.5 text-foreground/80">
      <span aria-hidden="true" className="w-3 shrink-0 text-muted-foreground">
        {mark}
      </span>
      {text}
    </li>
  );
}

/** The dark toast at the bottom left (board E30): saving, saved with Open, or failed. */
function PrivateCopyToast({ copy }: { copy: PrivateCopyController }) {
  const openStudioFile = use(OpenStudioFileContext);
  const status = copy.status;
  if (status.step === "idle" || status.step === "confirming") {
    return null;
  }
  const heading =
    status.step === "saving"
      ? studioPrivateCopyNotices.saving
      : status.step === "saved"
        ? studioPrivateCopyNotices.saved
        : studioPrivateCopyNotices.failedTitle;
  const detail =
    status.step === "saved"
      ? status.displayName
      : status.step === "failed"
        ? status.canTryAgain
          ? studioPrivateCopyNotices.tryAgain
          : status.message
        : null;
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="private-copy-toast"
      // `ph-no-capture`: outside Studio's page and names a file (`lib/noCapture.ts`).
      className="ph-no-capture absolute bottom-4 left-4 z-30 flex w-[360px] max-w-[calc(100%-2rem)] items-center gap-3 rounded-[10px] bg-toast py-2.5 pr-2 pl-3.5 shadow-lg"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <p className="truncate text-[13px]/[18px] font-semibold text-toast-foreground">{heading}</p>
        {detail === null ? null : (
          <p className="truncate text-[12px]/4 text-toast-muted-foreground">{detail}</p>
        )}
      </div>
      {status.step === "saved" && openStudioFile !== null ? (
        <ToastButton onClick={() => openStudioFile(status.fileId)}>Open</ToastButton>
      ) : null}
      {status.step === "failed" && status.canTryAgain ? (
        <ToastButton onClick={() => copy.take()}>Try again</ToastButton>
      ) : null}
      {status.step === "saving" ? null : (
        <button
          type="button"
          aria-label="Dismiss"
          onClick={copy.dismiss}
          className="flex size-6 shrink-0 items-center justify-center rounded-md text-toast-muted-foreground outline-none hover:bg-white/10 focus-visible:ring-2 focus-visible:ring-white/60"
        >
          <XIcon aria-hidden="true" className="size-3.5" />
        </button>
      )}
    </div>
  );
}

function ToastButton({ onClick, children }: { onClick: () => void; children: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="shrink-0 rounded-md border border-toast-border px-2.5 py-1 text-[12px]/4 font-medium text-toast-foreground outline-none hover:bg-white/10 focus-visible:ring-2 focus-visible:ring-white/60"
    >
      {children}
    </button>
  );
}
