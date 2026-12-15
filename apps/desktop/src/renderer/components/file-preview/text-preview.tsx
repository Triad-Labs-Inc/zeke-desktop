import { type ReactNode, useMemo } from "react";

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

/**
 * Strict O(n) single-pass inline Markdown scanner (code, bold, italic, and
 * non-navigating underlined links). Monotonic cursor indices guarantee that
 * repeated unclosed delimiters (e.g. `[a](` repeated thousands of times)
 * never re-scan the remaining paragraph.
 */
const renderInlineMarkdown = (text: string): ReadonlyArray<ReactNode> => {
  const nodes: Array<ReactNode> = [];
  const len = text.length;
  let plainStart = 0;
  let i = 0;
  let key = 0;

  let nextBacktick = -2;
  let nextBold = -2;
  let nextItalic = -2;
  let nextOpenBracket = -2;
  let nextCloseBracket = -2;
  let nextOpenParen = -2;
  let nextCloseParen = -2;

  const findNext = (cached: number, needle: string, from: number): number =>
    cached === -1 || cached >= from ? cached : text.indexOf(needle, from);

  const flushPlain = (end: number) => {
    if (end > plainStart) {
      nodes.push(text.slice(plainStart, end));
    }
  };

  while (i < len) {
    const ch = text[i];

    if (ch === "`") {
      nextBacktick = findNext(nextBacktick, "`", i + 1);
      if (nextBacktick > i + 1) {
        flushPlain(i);
        key += 1;
        nodes.push(
          <code
            key={key}
            className="rounded bg-muted px-1 py-0.5 font-mono text-[12px]/4 text-foreground"
          >
            {text.slice(i + 1, nextBacktick)}
          </code>,
        );
        i = nextBacktick + 1;
        plainStart = i;
        continue;
      }
      i += 1;
      continue;
    }

    if (ch === "*" && text[i + 1] === "*") {
      nextBold = findNext(nextBold, "**", i + 2);
      if (nextBold > i + 2) {
        flushPlain(i);
        key += 1;
        nodes.push(
          <strong key={key} className="font-semibold text-foreground">
            {text.slice(i + 2, nextBold)}
          </strong>,
        );
        i = nextBold + 2;
        plainStart = i;
        continue;
      }
      i += 1;
      continue;
    }

    if (ch === "*") {
      nextItalic = findNext(nextItalic, "*", i + 1);
      if (nextItalic > i + 1) {
        flushPlain(i);
        key += 1;
        nodes.push(
          <em key={key} className="italic">
            {text.slice(i + 1, nextItalic)}
          </em>,
        );
        i = nextItalic + 1;
        plainStart = i;
        continue;
      }
      i += 1;
      continue;
    }

    if (ch === "[") {
      nextCloseBracket = findNext(nextCloseBracket, "]", i + 1);
      if (nextCloseBracket > i + 1 && text[nextCloseBracket + 1] === "(") {
        nextOpenBracket = findNext(nextOpenBracket, "[", i + 1);
        const labelHasNestedOpen = nextOpenBracket !== -1 && nextOpenBracket < nextCloseBracket;
        if (!labelHasNestedOpen) {
          nextCloseParen = findNext(nextCloseParen, ")", nextCloseBracket + 2);
          if (nextCloseParen > nextCloseBracket + 2) {
            nextOpenParen = findNext(nextOpenParen, "(", nextCloseBracket + 2);
            const urlHasNestedOpen = nextOpenParen !== -1 && nextOpenParen < nextCloseParen;
            if (!urlHasNestedOpen) {
              flushPlain(i);
              key += 1;
              // Render links as calm non-navigating underlined text (never auto-navigate on preview click).
              nodes.push(
                <span
                  key={key}
                  className="underline decoration-muted-foreground/60 underline-offset-2"
                >
                  {text.slice(i + 1, nextCloseBracket)}
                </span>,
              );
              i = nextCloseParen + 1;
              plainStart = i;
              continue;
            }
          }
        }
      }
      i += 1;
      continue;
    }

    i += 1;
  }

  flushPlain(len);
  return nodes;
};

type MarkdownBlock =
  | { readonly kind: "heading"; readonly level: number; readonly text: string }
  | { readonly kind: "code"; readonly code: string }
  | { readonly kind: "quote"; readonly text: string }
  | { readonly kind: "list"; readonly ordered: boolean; readonly items: ReadonlyArray<string> }
  | { readonly kind: "hr" }
  | { readonly kind: "paragraph"; readonly text: string };

const parseMarkdownBlocks = (text: string): ReadonlyArray<MarkdownBlock> => {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const blocks: Array<MarkdownBlock> = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      i += 1;
      continue;
    }

    if (trimmed.startsWith("```")) {
      const codeLines: Array<string> = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? "").trim().startsWith("```")) {
        codeLines.push(lines[i] ?? "");
        i += 1;
      }
      if (i < lines.length) {
        i += 1;
      }
      blocks.push({ kind: "code", code: codeLines.join("\n") });
      continue;
    }

    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (headingMatch !== null) {
      blocks.push({
        kind: "heading",
        level: headingMatch[1]!.length,
        text: headingMatch[2]!.trim(),
      });
      i += 1;
      continue;
    }

    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({ kind: "hr" });
      i += 1;
      continue;
    }

    if (trimmed.startsWith(">")) {
      const quoteLines: Array<string> = [];
      while (i < lines.length && (lines[i] ?? "").trim().startsWith(">")) {
        quoteLines.push((lines[i] ?? "").trim().replace(/^>\s?/, ""));
        i += 1;
      }
      blocks.push({ kind: "quote", text: quoteLines.join(" ") });
      continue;
    }

    if (/^[-*+]\s+/.test(trimmed)) {
      const items: Array<string> = [];
      while (i < lines.length && /^[-*+]\s+/.test((lines[i] ?? "").trim())) {
        items.push((lines[i] ?? "").trim().replace(/^[-*+]\s+/, ""));
        i += 1;
      }
      blocks.push({ kind: "list", ordered: false, items });
      continue;
    }

    if (/^\d+\.\s+/.test(trimmed)) {
      const items: Array<string> = [];
      while (i < lines.length && /^\d+\.\s+/.test((lines[i] ?? "").trim())) {
        items.push((lines[i] ?? "").trim().replace(/^\d+\.\s+/, ""));
        i += 1;
      }
      blocks.push({ kind: "list", ordered: true, items });
      continue;
    }

    const paraLines: Array<string> = [trimmed];
    i += 1;
    while (i < lines.length) {
      const next = (lines[i] ?? "").trim();
      if (
        next.length === 0 ||
        next.startsWith("#") ||
        next.startsWith("```") ||
        next.startsWith(">") ||
        /^[-*+]\s+/.test(next) ||
        /^\d+\.\s+/.test(next)
      ) {
        break;
      }
      paraLines.push(next);
      i += 1;
    }
    blocks.push({ kind: "paragraph", text: paraLines.join(" ") });
  }

  return blocks;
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

  const markdownBlocks = useMemo(
    () => (mode === "markdown" ? parseMarkdownBlocks(decoded) : []),
    [decoded, mode],
  );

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
        <article className="mx-auto flex max-w-2xl flex-col gap-3 text-[13.5px]/6 text-foreground">
          {markdownBlocks.map((block, idx) => {
            if (block.kind === "heading") {
              const sizeClass =
                block.level === 1
                  ? "text-[20px]/7 font-semibold mt-2"
                  : block.level === 2
                    ? "text-[16px]/6 font-semibold mt-2"
                    : "text-[14px]/5 font-semibold mt-1";
              return (
                <h2 key={idx} className={sizeClass}>
                  {renderInlineMarkdown(block.text)}
                </h2>
              );
            }
            if (block.kind === "code") {
              return (
                <pre
                  key={idx}
                  className="overflow-x-auto rounded-lg border border-border bg-muted/40 p-3 font-mono text-[12px]/5 text-foreground"
                >
                  <code>{block.code}</code>
                </pre>
              );
            }
            if (block.kind === "quote") {
              return (
                <blockquote
                  key={idx}
                  className="rounded-md border border-border bg-muted/30 px-3.5 py-2 text-muted-foreground italic"
                >
                  {renderInlineMarkdown(block.text)}
                </blockquote>
              );
            }
            if (block.kind === "list") {
              const ListTag = block.ordered ? "ol" : "ul";
              return (
                <ListTag
                  key={idx}
                  className={
                    block.ordered ? "list-decimal space-y-1 pl-5" : "list-disc space-y-1 pl-5"
                  }
                >
                  {block.items.map((item, itemIdx) => (
                    <li key={itemIdx}>{renderInlineMarkdown(item)}</li>
                  ))}
                </ListTag>
              );
            }
            if (block.kind === "hr") {
              return <hr key={idx} className="my-2 border-border" />;
            }
            return <p key={idx}>{renderInlineMarkdown(block.text)}</p>;
          })}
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
