import { useMemo } from "react";
import { MarkdownContent } from "./markdown-content.tsx";

/**
 * Safe, plain-React read-only viewers for Markdown, CSV/TSV, Code, and Plain Text.
 * Never uses `dangerouslySetInnerHTML`, never executes HTML/script tags, and caps
 * rendered CSV rows/columns so large text exports stay responsive.
 */

const maxCsvRows = 1_000;
const maxCsvCols = 100;
const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

const parseDelimitedTable = (
  text: string,
  delimiter: "," | "\t",
): { readonly rows: ReadonlyArray<ReadonlyArray<string>>; readonly truncated: boolean } => {
  const rows: Array<Array<string>> = [];
  let currentRow: Array<string> = [];
  let field = "";
  let inQuotes = false;
  let truncated = false;

  const pushField = () => {
    if (currentRow.length < maxCsvCols) {
      currentRow.push(field);
    }
    field = "";
  };

  const pushRow = () => {
    if (currentRow.length > 0 || field.length > 0) {
      pushField();
      if (rows.length < maxCsvRows) {
        rows.push(currentRow);
      } else {
        truncated = true;
      }
      currentRow = [];
    }
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      pushField();
    } else if (ch === "\r") {
      if (text[i + 1] === "\n") {
        i += 1;
      }
      pushRow();
      if (truncated) {
        break;
      }
    } else if (ch === "\n") {
      pushRow();
      if (truncated) {
        break;
      }
    } else {
      field += ch;
    }
  }

  if (!truncated && (currentRow.length > 0 || field.length > 0)) {
    pushRow();
  }

  return { rows, truncated };
};

export function TextPreview({
  bytes,
  mode,
  relativePath,
}: {
  readonly bytes: Uint8Array;
  readonly mode: "markdown" | "csv" | "code" | "text";
  readonly relativePath: string;
}) {
  const decoded = useMemo(() => utf8Decoder.decode(bytes), [bytes]);

  const csvData = useMemo(() => {
    if (mode !== "csv") {
      return null;
    }
    const delimiter = relativePath.toLowerCase().endsWith(".tsv") ? "\t" : ",";
    return parseDelimitedTable(decoded, delimiter);
  }, [decoded, mode, relativePath]);

  if (mode === "csv" && csvData !== null) {
    const headerRow = csvData.rows[0] ?? [];
    const bodyRows = csvData.rows.slice(1);
    const colCount = csvData.rows.reduce((max, row) => Math.max(max, row.length), headerRow.length);
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-auto bg-background">
        {csvData.truncated ? (
          <div className="border-b border-border bg-muted/40 px-3 py-1.5 text-[12px]/4 text-muted-foreground">
            Showing first {maxCsvRows.toLocaleString()} rows. Use Open externally for the complete
            file.
          </div>
        ) : null}
        <table className="w-full border-collapse text-left text-[12px]/5">
          <thead className="sticky top-0 z-10 bg-muted/70">
            <tr>
              <th className="w-10 border-r border-b border-border px-2 py-1.5 text-right font-mono text-[11px] font-normal text-muted-foreground">
                #
              </th>
              {Array.from({ length: colCount }, (_unused, idx) => (
                <th
                  key={idx}
                  className="border-r border-b border-border px-2.5 py-1.5 font-medium whitespace-nowrap text-foreground"
                >
                  {headerRow[idx] ?? ""}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {bodyRows.map((row, rowIdx) => (
              <tr key={rowIdx} className="hover:bg-muted/20">
                <td className="border-r border-b border-border/60 bg-muted/20 px-2 py-1 text-right font-mono text-[11px] text-muted-foreground">
                  {rowIdx + 2}
                </td>
                {Array.from({ length: colCount }, (_unused, colIdx) => (
                  <td
                    key={colIdx}
                    className="max-w-[280px] truncate border-r border-b border-border/60 px-2.5 py-1 text-foreground"
                    title={row[colIdx] ?? ""}
                  >
                    {row[colIdx] ?? ""}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  if (mode === "markdown") {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
        <article className="mx-auto max-w-2xl">
          <MarkdownContent text={decoded} className="text-[13.5px]/6" />
        </article>
      </div>
    );
  }

  return (
    <div className="min-h-0 flex-1 overflow-auto bg-background p-4">
      <pre className="font-mono text-[12px]/5 whitespace-pre text-foreground">{decoded}</pre>
    </div>
  );
}
