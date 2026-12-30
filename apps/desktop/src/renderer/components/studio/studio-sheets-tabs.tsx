import type { DocAgentChangedSheets } from "@zeke/shared/docAgentPlaces";
import {
  isValidSheetName,
  studioMaxSheetNameLength,
  type StudioSheetDefinition,
} from "@zeke/shared/studioSheets";
import { PencilIcon, PlusIcon, XIcon } from "lucide-react";
import { type KeyboardEvent, memo, useEffect, useRef, useState } from "react";
import type { SheetPresencePerson } from "../../lib/sheetsPresence.ts";
import type { SheetSelectionStats } from "../../lib/studioSheetsGridModel.ts";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import { SheetTabChange } from "./studio-sheets-changes.tsx";
import { SheetTabPresenceDots } from "./studio-sheets-presence.tsx";
import { StudioSheetsSelectionSum } from "./studio-sheets-status.tsx";

export interface StudioSheetsTabsProps {
  readonly sheets: ReadonlyArray<StudioSheetDefinition>;
  readonly activeSheetId: string;
  readonly readOnly: boolean;
  readonly onSelectSheet: (sheetId: string) => void;
  readonly onAddSheet: () => void;
  readonly onRenameSheet: (sheetId: string, nextName: string) => void;
  readonly onDeleteSheet: (sheetId: string) => void;
  /** Who else is on each sheet, by sheet id (board D23): dots on its tab. */
  readonly presence?: ReadonlyMap<string, ReadonlyArray<SheetPresencePerson>> | undefined;
  /** What an agent changed, by sheet id, while someone looks at it. */
  readonly changes?: DocAgentChangedSheets | undefined;
  /** The selection's numbers, for the status bar's Sum at the right of the tabs. */
  readonly selectionStats?: SheetSelectionStats | undefined;
}

export const StudioSheetsTabs = memo(function StudioSheetsTabs({
  sheets,
  activeSheetId,
  readOnly,
  onSelectSheet,
  onAddSheet,
  onRenameSheet,
  onDeleteSheet,
  presence,
  changes,
  selectionStats,
}: StudioSheetsTabsProps) {
  const [renamingSheetId, setRenamingSheetId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [renameError, setRenameError] = useState<string | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (renamingSheetId !== null) {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }
  }, [renamingSheetId]);

  const startRename = (sheet: StudioSheetDefinition) => {
    if (readOnly) {
      return;
    }
    setRenamingSheetId(sheet.sheetId);
    setRenameDraft(sheet.name);
    setRenameError(null);
  };

  const commitRename = (sheet: StudioSheetDefinition) => {
    const trimmed = renameDraft.trim();
    if (trimmed === sheet.name) {
      setRenamingSheetId(null);
      setRenameError(null);
      return;
    }
    if (!isValidSheetName(trimmed)) {
      setRenameError("Sheet name must be 1–31 chars without : \\ / ? * [ ]");
      return;
    }
    const duplicate = sheets.some(
      (s) => s.sheetId !== sheet.sheetId && s.name.toLowerCase() === trimmed.toLowerCase(),
    );
    if (duplicate) {
      setRenameError("A sheet with that name already exists.");
      return;
    }
    setRenamingSheetId(null);
    setRenameError(null);
    onRenameSheet(sheet.sheetId, trimmed);
  };

  const cancelRename = () => {
    setRenamingSheetId(null);
    setRenameError(null);
  };

  const handleRenameKeyDown = (
    event: KeyboardEvent<HTMLInputElement>,
    sheet: StudioSheetDefinition,
  ) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      if (event.key === "Escape") {
        event.stopPropagation();
      }
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      commitRename(sheet);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      cancelRename();
    }
  };

  return (
    <div className="flex shrink-0 flex-col border-t border-border bg-background">
      {renameError !== null ? (
        <div
          role="alert"
          className="border-b border-border bg-destructive/10 px-2.5 py-1 text-xs text-destructive"
        >
          {renameError}
        </div>
      ) : null}
      <div className="flex min-w-0 items-center">
        <div
          role="tablist"
          aria-label="Worksheets"
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto px-2 py-1.5"
        >
          {sheets.map((sheet) => {
            const active = sheet.sheetId === activeSheetId;
            const isRenaming = renamingSheetId === sheet.sheetId;

            if (isRenaming) {
              return (
                <div
                  key={sheet.sheetId}
                  className="inline-flex shrink-0 items-center rounded-md border border-ring bg-background px-1.5 py-0.5"
                >
                  <input
                    ref={renameInputRef}
                    type="text"
                    aria-label="Rename sheet"
                    maxLength={studioMaxSheetNameLength}
                    value={renameDraft}
                    onChange={(e) => {
                      setRenameDraft(e.target.value);
                      setRenameError(null);
                    }}
                    onKeyDown={(e) => handleRenameKeyDown(e, sheet)}
                    onBlur={() => commitRename(sheet)}
                    className="w-28 bg-transparent text-xs font-medium text-foreground outline-none"
                  />
                </div>
              );
            }

            return (
              <div
                key={sheet.sheetId}
                className={cn(
                  "group relative inline-flex shrink-0 items-center gap-0.5 rounded-md transition-colors",
                  active
                    ? "bg-muted text-foreground"
                    : "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
                )}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => onSelectSheet(sheet.sheetId)}
                  onDoubleClick={() => startRename(sheet)}
                  className="px-2.5 py-1 text-xs font-medium focus-visible:outline-2 focus-visible:outline-ring"
                >
                  {sheet.name}
                  <SheetTabChange change={changes?.get(sheet.sheetId)} />
                </button>
                <SheetTabPresenceDots people={presence?.get(sheet.sheetId)} />
                {!readOnly && active ? (
                  <div className="mr-1 inline-flex items-center gap-0.5">
                    <button
                      type="button"
                      aria-label={`Rename sheet ${sheet.name}`}
                      onClick={() => startRename(sheet)}
                      className="rounded-xs p-0.5 text-muted-foreground hover:bg-background/60 hover:text-foreground"
                    >
                      <PencilIcon aria-hidden="true" className="size-2.5" />
                    </button>
                    {sheets.length > 1 ? (
                      <button
                        type="button"
                        aria-label={`Delete sheet ${sheet.name}`}
                        onClick={() => onDeleteSheet(sheet.sheetId)}
                        className="rounded-xs p-0.5 text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
                      >
                        <XIcon aria-hidden="true" className="size-3" />
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          })}

          {!readOnly ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Add sheet"
              onClick={onAddSheet}
              className="shrink-0 [&_svg]:size-3.5"
            >
              <PlusIcon aria-hidden="true" />
            </Button>
          ) : null}
        </div>
        {selectionStats === undefined ? null : <StudioSheetsSelectionSum stats={selectionStats} />}
      </div>
    </div>
  );
});
