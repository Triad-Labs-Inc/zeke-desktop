import { useCallback, useEffect, useState } from "react";
import type { SlidesExportFormat, SlidesOutput } from "../../lib/slidesOutput.ts";
import {
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuShortcut,
} from "../ui/dropdown-menu.tsx";

/** How long the confirmation stays, unless the keys are in it. */
const toastMs = 10_000;

interface SavedExport {
  /** Counts the exports, so each one's confirmation starts its own time. */
  readonly serial: number;
  readonly fileName: string;
  readonly folderName: string;
  readonly show: () => void;
}

/**
 * Export from the ⋯ menu: the output waits for every change to save and
 * exports the version that holds them; this confirms with the file's name
 * and Show in Finder.
 */
export const useSlidesExport = (args: {
  readonly output: SlidesOutput;
  readonly onNotice: (message: string) => void;
}) => {
  const { output, onNotice } = args;
  const [saved, setSaved] = useState<SavedExport | null>(null);

  const exportDeck = useCallback(
    async (format: SlidesExportFormat) => {
      const answer = await output.exportDeck(format);
      if (answer.ok) {
        const { fileName, folderName, show } = answer;
        setSaved((before) => ({ serial: (before?.serial ?? 0) + 1, fileName, folderName, show }));
      } else {
        onNotice(answer.message);
      }
    },
    [onNotice, output],
  );

  return { exportDeck, saved, dismiss: useCallback(() => setSaved(null), []) };
};

/** The ⋯ menu's Export group. */
export function SlidesExportItems({
  busy,
  onExport,
}: {
  /** The host is busy with an action, such as an export: Export waits. */
  readonly busy: boolean;
  readonly onExport: (format: SlidesExportFormat) => void;
}) {
  return (
    <DropdownMenuGroup>
      <DropdownMenuLabel>Export</DropdownMenuLabel>
      <DropdownMenuItem disabled={busy} onSelect={() => onExport("pdf")}>
        PDF
        <DropdownMenuShortcut>.pdf</DropdownMenuShortcut>
      </DropdownMenuItem>
      <DropdownMenuItem disabled={busy} onSelect={() => onExport("pptx")}>
        PowerPoint
        <DropdownMenuShortcut>.pptx</DropdownMenuShortcut>
      </DropdownMenuItem>
    </DropdownMenuGroup>
  );
}

/**
 * The dark confirmation at the editor's bottom left once a file is saved.
 * Give it the export's `serial` as its key, so a new export starts its time
 * again; `onDismiss` must keep its identity.
 */
export function SlidesExportToast({
  saved,
  onDismiss,
}: {
  readonly saved: SavedExport;
  readonly onDismiss: () => void;
}) {
  const [holding, setHolding] = useState(false);

  useEffect(() => {
    if (holding) {
      return undefined;
    }
    const timer = window.setTimeout(onDismiss, toastMs);
    return () => window.clearTimeout(timer);
  }, [holding, onDismiss]);

  return (
    <div
      role="status"
      onFocus={() => setHolding(true)}
      onBlur={() => setHolding(false)}
      onPointerEnter={() => setHolding(true)}
      onPointerLeave={() => setHolding(false)}
      className="absolute bottom-4 left-4 z-30 flex w-[300px] flex-col gap-0.5 rounded-[10px] bg-toast px-3 py-2.5 shadow-lg"
    >
      <p className="truncate text-[13px]/[18px] font-semibold text-toast-foreground">
        {saved.fileName} saved
      </p>
      <p className="text-[12px]/4 text-toast-muted-foreground">
        In {saved.folderName} ·{" "}
        <button
          type="button"
          onClick={saved.show}
          className="rounded-xs underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-white/60"
        >
          Show in Finder
        </button>
      </p>
    </div>
  );
}
