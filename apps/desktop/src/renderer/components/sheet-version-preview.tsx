import { useMemo } from "react";
import type * as Y from "yjs";
import { docTitleOf } from "../lib/docsSidebar.ts";
import type { DocVersionPreview } from "../lib/useDocVersions.ts";
import { makeUseSpaceSheetsSession } from "../lib/useSpaceSheetsSession.ts";
import { useSpaceWorkbook, useWorkbookValues } from "../lib/useSpaceWorkbook.ts";
import { VersionPreviewFrame } from "./doc-history-panel.tsx";
import { StudioSheetsViewer } from "./studio/studio-sheets-viewer.tsx";

/**
 * A workbook's selected version in place of its grid (AC6): the History's
 * strip (Back to current, Open as a new sheet), then the same grid,
 * read-only, over the version's own `Y.Doc` (`useDocVersions`), never the
 * open workbook's: nothing syncs it and nothing is written to it. Its
 * values are worked out by main's IronCalc like the live grid's.
 */
export function SheetVersionPreview({
  preview,
  onBack,
  onOpenAsNewSheet,
}: {
  preview: DocVersionPreview;
  onBack: () => void;
  /** Makes the new private sheet and opens it; answers why not, or `null`. */
  onOpenAsNewSheet: (versionId: string) => Promise<string | null>;
}) {
  return (
    <VersionPreviewFrame
      preview={preview}
      kind="sheets"
      onBack={onBack}
      onOpenAsNew={onOpenAsNewSheet}
    >
      {(ready) => (
        <SheetVersionGrid
          key={ready.versionId}
          ydoc={ready.ydoc}
          versionId={ready.versionId}
          title={docTitleOf(ready.version.title)}
        />
      )}
    </VersionPreviewFrame>
  );
}

function SheetVersionGrid({
  ydoc,
  versionId,
  title,
}: {
  ydoc: Y.Doc;
  versionId: string;
  title: string;
}) {
  const workbook = useSpaceWorkbook(ydoc);
  return workbook === null ? null : (
    <ReadOnlyGrid workbook={workbook} versionId={versionId} title={title} />
  );
}

function ReadOnlyGrid({
  workbook,
  versionId,
  title,
}: {
  workbook: NonNullable<ReturnType<typeof useSpaceWorkbook>>;
  versionId: string;
  title: string;
}) {
  const { shown, charts } = useWorkbookValues(workbook);
  // Never edits: the grid's session refuses every write.
  const useSheetsSession = useMemo(
    () => makeUseSpaceSheetsSession(workbook, () => false),
    [workbook],
  );
  if (shown.sheets.length === 0) {
    return (
      <p className="px-6 pt-7 text-[13px]/5 text-muted-foreground">
        This version has nothing in it.
      </p>
    );
  }
  return (
    <div role="region" aria-label={`Version of ${title}`} className="flex min-h-0 flex-1 flex-col">
      <StudioSheetsViewer
        fileId={`version:${versionId}`}
        workbook={shown}
        charts={charts}
        title={title}
        readOnly
        useSheetsSession={useSheetsSession}
      />
    </div>
  );
}
