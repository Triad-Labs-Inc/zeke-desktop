import type { DocKind } from "@zeke/shared/docRules";
import { XIcon } from "lucide-react";
import { use, useId, useState } from "react";
import { studioPrivateCopyTextMaxLength } from "../../studioPrivateCopyIpc.ts";
import {
  studioPrivateCopyDefaultName,
  studioPrivateCopyKindOf,
  studioPrivateCopyNotices,
} from "../../studioPrivateCopyKinds.ts";
import { leftOutLine } from "../lib/boardContents.ts";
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
import { Progress } from "./ui/progress.tsx";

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
  cards = 0,
  leftOut = 0,
}: {
  copy: PrivateCopyController;
  docKind: DocKind;
  /** The document's title, as its page names it. */
  title: string;
  /** Its Space's name; `null` for a document in no Space. */
  spaceName: string | null;
  /** How many parts it has, for a kind whose confirmation counts them (a deck's slides). */
  count?: number;
  /** How many cards a whiteboard has, which its copy keeps the content of. */
  cards?: number;
  /** How many of its items this app cannot read, which stay behind. */
  leftOut?: number;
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
        cards={cards}
        leftOut={leftOut}
      />
    );
  }
  if (status.step === "loading" || status.step === "incomplete") {
    return <PrivateCopyCardsDialog copy={copy} cards={cards} />;
  }
  return <PrivateCopyToast copy={copy} />;
}

function PrivateCopyDialog({
  copy,
  docKind,
  title,
  spaceName,
  count,
  cards,
  leftOut,
}: {
  copy: PrivateCopyController;
  docKind: DocKind;
  title: string;
  spaceName: string | null;
  count: number | undefined;
  cards: number;
  leftOut: number;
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
              ? `A copy of “${shown}” goes to your Studio. Only you can open it, and your agents can work on it there.${kind.agentsNote === undefined ? "" : ` ${kind.agentsNote}`}`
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
            {cards === 0 ? null : <SummaryLine mark="✓" text={cardsCopied(cards)} />}
            {leftOut === 0 ? null : <SummaryLine mark="–" text={leftOutLine(leftOut)} />}
            <SummaryLine
              mark="–"
              text={`Comments and version history stay in ${spaceName ?? "the original"}`}
            />
            <SummaryLine mark="–" text="The two copies don't sync after this" />
          </ul>
          {cards === 0 ? null : (
            <p className="rounded-lg bg-muted px-3 py-2.5 text-[13px]/5 text-foreground/80">
              Cards keep what you can see today. That text stays in your copy, even if the original
              is deleted or you lose access to it.
            </p>
          )}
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

const cardsCopied = (count: number) => {
  if (count === 1) return "The card, as it looks to you today";
  return `${count === 2 ? "Both" : `All ${count}`} cards, as they look to you today`;
};

const cardsWord = (count: number) => (count === 1 ? "1 card" : `${count} cards`);

/** While a whiteboard's cards load, and when some could not be. Nothing is in Studio yet. */
function PrivateCopyCardsDialog({ copy, cards }: { copy: PrivateCopyController; cards: number }) {
  const { status } = copy;
  if (status.step !== "loading" && status.step !== "incomplete") return null;
  const isLoading = status.step === "loading";
  const none = !isLoading && status.failed >= cards;
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) copy.dismiss();
      }}
    >
      <DialogContent
        className="gap-0 rounded-xl p-0 shadow-dialog sm:max-w-[500px]"
        showCloseButton={!isLoading}
      >
        <DialogHeader className="gap-1 px-6 pt-5 pb-3">
          <DialogTitle className="font-display text-lg/6 font-bold tracking-[-0.01em]">
            {isLoading
              ? "Copying what the cards show…"
              : `Couldn't load ${cardsWord(status.failed)}`}
          </DialogTitle>
          {isLoading ? (
            <DialogDescription className="sr-only">
              Each card is loaded as you can see it now. Nothing is saved yet.
            </DialogDescription>
          ) : (
            <DialogDescription role="alert" className="text-sm/5">
              {`Check your connection and try again. ${
                none
                  ? "Without them, the cards say they couldn't be loaded."
                  : status.failed === 1
                    ? "Without it, that card says it couldn't be loaded."
                    : "Without them, those cards say they couldn't be loaded."
              } Nothing is saved yet.`}
            </DialogDescription>
          )}
        </DialogHeader>
        {isLoading ? (
          <div className="flex flex-col gap-2 px-6 pt-1 pb-5">
            <Progress
              value={Math.round(status.share * 100)}
              aria-label="Copying what the cards show"
              size="lg"
            />
            <div className="flex items-center justify-between gap-3 text-[13px]/5">
              <p role="status" className="min-w-0 truncate text-muted-foreground">
                {`Loading ${cardsWord(cards)}`}
              </p>
              <button
                type="button"
                onClick={copy.dismiss}
                className="shrink-0 rounded-sm font-medium text-foreground underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
              >
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <DialogFooter className="px-6 pt-3 pb-5">
            <Button variant="outline" type="button" onClick={copy.dismiss}>
              Cancel
            </Button>
            <Button variant="outline" type="button" onClick={copy.takeWithout}>
              {status.failed === 1 ? "Copy without it" : "Copy without them"}
            </Button>
            <Button type="button" onClick={() => copy.take()}>
              Try again
            </Button>
          </DialogFooter>
        )}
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
  if (status.step !== "saving" && status.step !== "saved" && status.step !== "failed") {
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
