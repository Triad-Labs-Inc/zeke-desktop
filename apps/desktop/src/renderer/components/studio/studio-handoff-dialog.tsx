import type {
  RunnerProviderCapability,
  StudioHandoffPreview,
  StudioHandoffReceipt,
  StudioPermissionMode,
} from "@zeke/shared";
import { ArrowRightLeftIcon, ChevronRightIcon, ShieldCheckIcon } from "lucide-react";
import { memo, useState } from "react";
import {
  modelLabelFor,
  studioPermissionChoices,
  studioProviderLabels,
} from "../../lib/studioModels.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { cn } from "../../lib/utils.ts";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../ui/alert-dialog.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible.tsx";

const permissionLabelFor = (mode: StudioPermissionMode): string =>
  studioPermissionChoices.find((choice) => choice.value === mode)?.label ?? mode;

const formatCharCount = (chars: number): string => {
  if (chars < 1_000) {
    return `${chars} chars`;
  }
  return `${(chars / 1_000).toFixed(1)}k chars`;
};

const formatPermissionSummary = (
  previous: StudioPermissionMode | null,
  effective: StudioPermissionMode,
  narrowed: boolean,
): string => {
  const effectiveLabel = permissionLabelFor(effective);
  if (narrowed) {
    return `Access stays ${effectiveLabel} (cannot widen during handoff)`;
  }
  if (previous !== null && previous !== effective) {
    return `Access narrowed from ${permissionLabelFor(previous)} to ${effectiveLabel}`;
  }
  return `Access stays ${effectiveLabel}`;
};

function HandoffDialogBody({
  fromLabel,
  toProviderLabel,
  toLabel,
  preview,
  onConfirm,
}: {
  readonly fromLabel: string;
  readonly toProviderLabel: string;
  readonly toLabel: string;
  readonly preview: StudioHandoffPreview;
  readonly onConfirm: () => Promise<boolean>;
}) {
  const [excerptOpen, setExcerptOpen] = useState(false);

  return (
    <AlertDialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
      <AlertDialogHeader>
        <AlertDialogTitle>Switch to {toProviderLabel}?</AlertDialogTitle>
        <AlertDialogDescription>
          Switching from {fromLabel} to {toLabel} starts a separate provider session and sends
          bounded context from this conversation.
        </AlertDialogDescription>
      </AlertDialogHeader>

      <div className="flex min-w-0 flex-col gap-3 text-[13px]/5">
        <section
          aria-label="What transfers"
          className="flex min-w-0 flex-col gap-1.5 rounded-lg border border-border bg-muted/30 p-3"
        >
          <h3 className="text-[11px]/4 font-medium tracking-[0.04em] text-muted-foreground uppercase">
            What transfers
          </h3>
          <p className="min-w-0 wrap-anywhere text-foreground">
            {preview.includedMessageCount} of {preview.totalMessageCount}{" "}
            {preview.totalMessageCount === 1 ? "message" : "messages"} (~
            {formatCharCount(preview.includedCharCount)})
          </p>
          {preview.includedActivityRunCount > 0 ? (
            <p className="min-w-0 text-[12px]/4 wrap-anywhere text-muted-foreground">
              Includes compact tool and plan summaries from {preview.includedActivityRunCount} prior{" "}
              {preview.includedActivityRunCount === 1 ? "turn" : "turns"}.
            </p>
          ) : null}
          {preview.summaryExcerpt.length > 0 ? (
            <Collapsible open={excerptOpen} onOpenChange={setExcerptOpen}>
              <CollapsibleTrigger className="mt-1 inline-flex items-center gap-1 rounded-xs text-[12px]/4 text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
                <ChevronRightIcon
                  aria-hidden="true"
                  className={cn("size-3 transition-transform", excerptOpen && "rotate-90")}
                />
                Preview transferred excerpt
              </CollapsibleTrigger>
              <CollapsiblePanel>
                <pre className="mt-1.5 max-h-36 overflow-y-auto rounded-md border border-border bg-background p-2.5 font-mono text-[11px]/4 wrap-anywhere whitespace-pre-wrap text-muted-foreground">
                  {preview.summaryExcerpt}
                </pre>
              </CollapsiblePanel>
            </Collapsible>
          ) : null}
        </section>

        {preview.omittedDetails.length > 0 ? (
          <section
            aria-label="What is omitted"
            className="flex min-w-0 flex-col gap-1.5 rounded-lg border border-border bg-card p-3"
          >
            <h3 className="text-[11px]/4 font-medium tracking-[0.04em] text-muted-foreground uppercase">
              What is omitted
            </h3>
            <ul className="flex list-disc flex-col gap-1 pl-4 text-[12px]/4 text-muted-foreground">
              {preview.omittedDetails.map((detail) => (
                <li key={detail} className="wrap-anywhere">
                  {detail}
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        <div className="flex min-w-0 items-start gap-2 rounded-lg border border-border bg-card px-3 py-2 text-[12px]/4 text-foreground">
          <ShieldCheckIcon
            aria-hidden="true"
            className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
          />
          <span className="min-w-0 flex-1 wrap-anywhere">
            {formatPermissionSummary(
              preview.previousPermissionMode,
              preview.effectivePermissionMode,
              preview.permissionNarrowed,
            )}
          </span>
        </div>
      </div>

      <AlertDialogFooter>
        <AlertDialogCancel>Cancel</AlertDialogCancel>
        <AlertDialogAction
          action={async () => {
            await onConfirm();
          }}
        >
          Continue with {toProviderLabel}
        </AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  );
}

/**
 * Confirmation dialog previewing what context transfers, what is omitted, and
 * what permission ceiling applies when switching providers mid-chat.
 * Self-subscribed to `pendingHandoff` so streaming deltas never re-render it.
 */
export const StudioHandoffDialog = memo(function StudioHandoffDialog() {
  const pendingHandoff = useStudioStore((s) => s.pendingHandoff);
  const capabilities = useStudioStore((s) => s.capabilities);
  const actions = useStudioStore((s) => s.actions);

  const open = pendingHandoff !== null;
  const preview = pendingHandoff?.preview ?? null;

  const fromLabel =
    preview !== null && preview.fromProvider !== null
      ? `${studioProviderLabels[preview.fromProvider]}${
          preview.fromModel !== null
            ? ` · ${modelLabelFor(preview.fromProvider, preview.fromModel, capabilities)}`
            : ""
        }`
      : "Previous provider";
  const toProviderLabel =
    preview !== null ? studioProviderLabels[preview.toProvider] : "new provider";
  const toLabel =
    preview !== null
      ? `${toProviderLabel} · ${modelLabelFor(preview.toProvider, preview.toModel, capabilities)}`
      : "";
  const dialogKey =
    pendingHandoff !== null
      ? `${pendingHandoff.chatId}:${pendingHandoff.target.provider}:${pendingHandoff.target.model}:${pendingHandoff.prompt}`
      : "closed";

  return (
    <AlertDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          actions.cancelHandoff();
        }
      }}
    >
      {preview !== null ? (
        <HandoffDialogBody
          key={dialogKey}
          fromLabel={fromLabel}
          toProviderLabel={toProviderLabel}
          toLabel={toLabel}
          preview={preview}
          onConfirm={actions.confirmHandoff}
        />
      ) : null}
    </AlertDialog>
  );
});

/**
 * Compact, expandable durable handoff/fallback receipt persisted in SQLite
 * (`run_events`) so users can inspect what context transferred and what access
 * level applied even after reloading the app.
 */
export function StudioHandoffReceiptCard({
  receipt,
  capabilities,
}: {
  readonly receipt: StudioHandoffReceipt;
  readonly capabilities: ReadonlyArray<RunnerProviderCapability>;
}) {
  const [open, setOpen] = useState(false);
  const titlePrefix =
    receipt.kind === "cross_provider_handoff" ? "Context handoff" : "Resume fallback";
  const countLabel = `${receipt.includedMessageCount} ${
    receipt.includedMessageCount === 1 ? "message" : "messages"
  } transferred`;
  const effectiveLabel = permissionLabelFor(receipt.effectivePermissionMode);
  const fromLabel =
    receipt.fromProvider !== null
      ? `${studioProviderLabels[receipt.fromProvider]}${
          receipt.fromModel !== null
            ? ` · ${modelLabelFor(receipt.fromProvider, receipt.fromModel, capabilities)}`
            : ""
        }`
      : null;
  const toLabel = `${studioProviderLabels[receipt.toProvider]} · ${modelLabelFor(
    receipt.toProvider,
    receipt.toModel,
    capabilities,
  )}`;

  return (
    <div
      data-studio-handoff-receipt={receipt.kind}
      className="flex min-w-0 flex-col rounded-lg border border-border bg-muted/25 px-3 py-1.5 text-[12px]/4 text-muted-foreground"
    >
      <Collapsible open={open} onOpenChange={setOpen}>
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <ArrowRightLeftIcon aria-hidden="true" className="size-3 shrink-0" />
          <span className="min-w-0 font-medium text-foreground/85">{titlePrefix}</span>
          <span className="min-w-0 truncate">
            {countLabel} · Access: {effectiveLabel}
          </span>
          <CollapsibleTrigger className="ml-auto inline-flex shrink-0 items-center gap-1 rounded-xs px-1.5 py-0.5 text-[11px]/4 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
            <ChevronRightIcon
              aria-hidden="true"
              className={cn("size-3 transition-transform", open && "rotate-90")}
            />
            Details
          </CollapsibleTrigger>
        </div>

        <CollapsiblePanel>
          <div className="mt-2 flex min-w-0 flex-col gap-1.5 border-t border-border/70 pt-2 text-[11px]/4">
            {fromLabel !== null ? (
              <p className="min-w-0 wrap-anywhere text-foreground/85">
                {fromLabel} → {toLabel}
              </p>
            ) : (
              <p className="min-w-0 wrap-anywhere text-foreground/85">Fresh session on {toLabel}</p>
            )}
            <p className="min-w-0 wrap-anywhere">
              Transferred {receipt.includedMessageCount}{" "}
              {receipt.includedMessageCount === 1 ? "message" : "messages"} (~
              {formatCharCount(receipt.includedCharCount)})
              {receipt.omittedMessageCount > 0 ? ` · ${receipt.omittedMessageCount} omitted` : ""}
              {receipt.truncatedMessageCount > 0
                ? ` · ${receipt.truncatedMessageCount} shortened`
                : ""}
            </p>
            <p className="min-w-0 wrap-anywhere">
              {formatPermissionSummary(
                receipt.previousPermissionMode,
                receipt.effectivePermissionMode,
                receipt.permissionNarrowed,
              )}
            </p>
            {receipt.omittedDetails.length > 0 ? (
              <ul className="flex list-disc flex-col gap-0.5 pl-4">
                {receipt.omittedDetails.map((detail) => (
                  <li key={detail} className="wrap-anywhere">
                    {detail}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </div>
  );
}
