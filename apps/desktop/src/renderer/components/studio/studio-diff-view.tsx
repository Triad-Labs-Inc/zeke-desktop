import {
  buildStudioSplitRows,
  type StudioDiffHunk,
  type StudioDiffLine,
} from "@zeke/shared/studioDiff";
import { memo } from "react";
import { cn } from "../../lib/utils.ts";

export type StudioDiffViewMode = "unified" | "split";

const lineTint = (line: StudioDiffLine | null): string =>
  line === null
    ? "bg-muted/40"
    : line.kind === "add"
      ? "bg-diff-add"
      : line.kind === "del"
        ? "bg-diff-del"
        : "";

const gutterTint = (line: StudioDiffLine | null): string =>
  line === null
    ? "bg-muted/40"
    : line.kind === "add"
      ? "bg-diff-add-strong"
      : line.kind === "del"
        ? "bg-diff-del-strong"
        : "";

const markerOf = (line: StudioDiffLine): string =>
  line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ";

const numberCell =
  "border-r border-border/60 px-2 text-right align-top whitespace-nowrap text-muted-foreground select-none";
const textCell = "px-2 align-top whitespace-pre-wrap [overflow-wrap:anywhere]";

function HunkHeaderRow({ header, colSpan }: { readonly header: string; readonly colSpan: number }) {
  return (
    <tr data-diff-hunk="">
      <td
        colSpan={colSpan}
        className="border-y border-border/60 bg-muted/50 px-3 py-1 text-[11.5px] text-muted-foreground"
      >
        {header}
      </td>
    </tr>
  );
}

function UnifiedHunk({ hunk }: { readonly hunk: StudioDiffHunk }) {
  return (
    <>
      <HunkHeaderRow header={hunk.header} colSpan={4} />
      {hunk.lines.map((line, index) => (
        <tr key={index} data-diff-line={line.kind}>
          <td className={cn(numberCell, gutterTint(line))}>{line.oldLine ?? ""}</td>
          <td className={cn(numberCell, gutterTint(line))}>{line.newLine ?? ""}</td>
          <td
            aria-hidden="true"
            className={cn(
              "w-4 pl-2 align-top select-none",
              lineTint(line),
              line.kind === "add"
                ? "text-diff-add-foreground"
                : line.kind === "del"
                  ? "text-diff-del-foreground"
                  : "text-muted-foreground",
            )}
          >
            {markerOf(line)}
          </td>
          <td className={cn(textCell, lineTint(line))}>{line.text}</td>
        </tr>
      ))}
    </>
  );
}

function SplitHunk({ hunk }: { readonly hunk: StudioDiffHunk }) {
  const rows = buildStudioSplitRows(hunk);
  return (
    <>
      <HunkHeaderRow header={hunk.header} colSpan={4} />
      {rows.map((row, index) => (
        <tr key={index} data-diff-split-row="">
          <td className={cn(numberCell, gutterTint(row.left))}>{row.left?.oldLine ?? ""}</td>
          <td
            data-diff-side="old"
            className={cn(textCell, "w-1/2 border-r border-border/60", lineTint(row.left))}
          >
            {row.left?.text ?? ""}
          </td>
          <td className={cn(numberCell, gutterTint(row.right))}>{row.right?.newLine ?? ""}</td>
          <td data-diff-side="new" className={cn(textCell, "w-1/2", lineTint(row.right))}>
            {row.right?.text ?? ""}
          </td>
        </tr>
      ))}
    </>
  );
}

/**
 * One file's hunks as a quiet monospace table: Unified with old and new line
 * numbers, or Split with the old file on the left and the new on the right.
 * Added and removed lines take faint green and clay tints; no stripes.
 */
export const StudioDiffTable = memo(function StudioDiffTable({
  hunks,
  mode,
  label,
}: {
  readonly hunks: ReadonlyArray<StudioDiffHunk>;
  readonly mode: StudioDiffViewMode;
  readonly label: string;
}) {
  return (
    <table
      aria-label={label}
      data-diff-mode={mode}
      className="w-full table-fixed border-collapse font-mono text-[12px]/5 text-foreground"
    >
      <colgroup>
        {mode === "unified" ? (
          <>
            <col className="w-12" />
            <col className="w-12" />
            <col className="w-5" />
            <col />
          </>
        ) : (
          <>
            <col className="w-12" />
            <col />
            <col className="w-12" />
            <col />
          </>
        )}
      </colgroup>
      <tbody>
        {hunks.map((hunk, index) =>
          mode === "unified" ? (
            <UnifiedHunk key={index} hunk={hunk} />
          ) : (
            <SplitHunk key={index} hunk={hunk} />
          ),
        )}
      </tbody>
    </table>
  );
});
