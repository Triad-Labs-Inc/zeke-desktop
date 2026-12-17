import type { StudioActivityItem, StudioRun } from "@zeke/shared";

/**
 * Pure sanitization, length-bounding, and metadata formatting helpers for
 * Studio cross-provider and resume-fallback context handoffs.
 */

export const maxHandoffMessages = 24;
export const maxHandoffChars = 24_000;
export const maxHandoffMessageChars = 4_000;
export const maxHandoffMetadataChars = 1_200;
export const maxAttachmentsSectionChars = 400;
const maxHandoffHeaderValueChars = 160;
const maxWorkItemLabelChars = 80;
const maxActionsSectionChars = 420;
const maxArtifactsSectionChars = 480;
const maxStudioDocumentsSectionChars = 600;
const maxPlanSectionChars = 300;
const maxActivitiesPerRun = 6;
const maxArtifactsPerRun = 6;
const maxStudioDocuments = 8;
const maxPlanStepsPerRun = 5;

export type StudioHandoffArtifactRef =
  string | { readonly label: string; readonly fileId?: string | null };

export interface StudioHandoffDocumentRef {
  readonly fileId: string;
  readonly displayName: string;
  readonly relativePath?: string;
}

const neutralizeHistoryMarkers = (raw: string): string =>
  raw.replace(/---\s*(BEGIN|END)\s+CONVERSATION\s+HISTORY\s*---/gi, "[history-marker]");

/**
 * Idempotently inserts a U+2060 word joiner after leading/whitespace-preceded `/cmd`
 * tokens so harnesses like `agy acp` do not interpret quoted history lines as live slash commands.
 */
export const quoteSlashCommands = (raw: string): string =>
  raw.replace(/(?<=^|\s)\/(?!\u2060)(?=[^\s/]+(?:\s|$))/gu, "/\u2060");

export const sanitizeInlineLabel = (raw: string, maxChars = maxHandoffHeaderValueChars): string =>
  quoteSlashCommands(
    neutralizeHistoryMarkers(raw.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " "))
      .replaceAll("[", "(")
      .replaceAll("]", ")"),
  )
    .trim()
    .slice(0, maxChars);

const shortenPathLabelKeepingTail = (fullLabel: string, maxChars: number): string => {
  if (fullLabel.length <= maxChars) {
    return fullLabel;
  }
  const tailBudget = Math.max(16, maxChars - 1);
  const rawTail = fullLabel.slice(-tailBudget);
  const slashIdx = rawTail.indexOf("/");
  if (slashIdx > 0 && slashIdx < rawTail.length - 1) {
    return `…${rawTail.slice(slashIdx)}`;
  }
  return `…${rawTail}`;
};

export const formatBoundedMetadataLine = (
  prefix: string,
  entries: ReadonlyArray<string>,
  separator: string,
  maxLineChars: number,
  keep: "first" | "last" = "first",
): string | null => {
  if (entries.length === 0) {
    return null;
  }
  const ordered = keep === "last" ? entries.toReversed() : entries;
  const ellipsisMarker = keep === "last" ? `…${separator}` : `${separator}…`;
  const kept: Array<string> = [];
  let used = prefix.length + 1;
  let truncated = false;

  for (let i = 0; i < ordered.length; i += 1) {
    const entry = ordered[i];
    if (entry === undefined) {
      continue;
    }
    const hasMoreAfter = i < ordered.length - 1;
    const reserve = hasMoreAfter ? ellipsisMarker.length : 0;
    const cost = entry.length + (kept.length > 0 ? separator.length : 0);
    if (kept.length > 0 && used + cost + reserve > maxLineChars) {
      truncated = true;
      break;
    }
    if (kept.length === 0 && used + cost + reserve > maxLineChars) {
      const lead = keep === "last" && hasMoreAfter ? ellipsisMarker : "";
      const avail = Math.max(16, maxLineChars - used - lead.length - 1);
      return `${prefix}${lead}${entry.slice(0, avail)}…]`;
    }
    kept.push(entry);
    used += cost;
  }

  if (keep === "last") {
    kept.reverse();
    return `${prefix}${truncated ? ellipsisMarker : ""}${kept.join(separator)}]`;
  }
  return `${prefix}${kept.join(separator)}${truncated ? ellipsisMarker : ""}]`;
};

const stripUnsafeControlChars = (raw: string): string =>
  // Preserve `\n` and `\t` for readable transcripts while removing NUL, CR, ANSI ESC,
  // and all other C0/C1 control characters before delimiter/slash-command neutralization.
  raw.replace(/\r\n?/g, "\n").replace(/\p{Cc}/gu, (ch) => (ch === "\n" || ch === "\t" ? ch : ""));

const truncationSuffix = "\n[truncated]";

export const sanitizeTranscriptText = (
  raw: string,
  maxChars = maxHandoffMessageChars,
): { readonly text: string; readonly truncated: boolean } => {
  const normalized = quoteSlashCommands(
    neutralizeHistoryMarkers(stripUnsafeControlChars(raw).trim()),
  );
  if (normalized.length <= maxChars) {
    return { text: normalized, truncated: false };
  }
  if (maxChars <= truncationSuffix.length) {
    return { text: normalized.slice(0, Math.max(0, maxChars)), truncated: true };
  }
  return {
    text: `${normalized.slice(0, maxChars - truncationSuffix.length)}${truncationSuffix}`,
    truncated: true,
  };
};

export const formatMessageBodyWithMetadata = (
  rawContent: string,
  metadataLines: ReadonlyArray<string>,
): { readonly text: string; readonly truncated: boolean } => {
  const safeMetadata =
    metadataLines.length > 0
      ? sanitizeTranscriptText(metadataLines.join("\n"), maxHandoffMetadataChars)
      : { text: "", truncated: false };
  const trimmed = rawContent.trim();
  if (trimmed.length === 0) {
    return safeMetadata;
  }
  if (safeMetadata.text.length === 0) {
    return sanitizeTranscriptText(trimmed, maxHandoffMessageChars);
  }
  const proseBudget = Math.max(0, maxHandoffMessageChars - safeMetadata.text.length - 1);
  const safeProse = sanitizeTranscriptText(trimmed, proseBudget);
  return {
    text: safeProse.text.length > 0 ? `${safeProse.text}\n${safeMetadata.text}` : safeMetadata.text,
    truncated: safeProse.truncated || safeMetadata.truncated,
  };
};

const safeHandoffFileIdRegex = /^[A-Za-z0-9_-]{1,128}$/;

const formatArtifactEntry = (
  rawLabel: string,
  rawFileId?: string | null,
): { readonly dedupeKey: string; readonly text: string } | null => {
  const safeLabel = sanitizeInlineLabel(rawLabel, 512);
  if (safeLabel.length === 0) return null;
  const trimmedId = typeof rawFileId === "string" ? rawFileId.trim() : "";
  const safeId = safeHandoffFileIdRegex.test(trimmedId) ? trimmedId : "";
  const labelBudget =
    safeId.length > 0 ? Math.max(24, maxWorkItemLabelChars - 12) : maxWorkItemLabelChars;
  const shortLabel = shortenPathLabelKeepingTail(safeLabel, labelBudget);
  return safeId.length > 0
    ? { dedupeKey: `id:${safeId}`, text: `${shortLabel} (fileId: ${safeId})` }
    : { dedupeKey: `label:${safeLabel}`, text: shortLabel };
};

export const formatStudioDocumentsLine = (
  documents: ReadonlyArray<StudioHandoffDocumentRef> | undefined,
): string | null => {
  if (documents === undefined || documents.length === 0) return null;
  const entries: Array<string> = [];
  const seen = new Set<string>();
  for (const doc of documents) {
    if (entries.length >= maxStudioDocuments) break;
    const formatted = formatArtifactEntry(doc.relativePath || doc.displayName, doc.fileId);
    if (formatted !== null && !seen.has(formatted.dedupeKey)) {
      seen.add(formatted.dedupeKey);
      entries.push(formatted.text);
    }
  }
  return formatBoundedMetadataLine(
    "[Studio documents: ",
    entries,
    ", ",
    maxStudioDocumentsSectionChars,
  );
};

export const summarizeRunWork = (
  run: StudioRun,
  activities: ReadonlyArray<StudioActivityItem> | undefined,
  artifacts: ReadonlyArray<StudioHandoffArtifactRef> | undefined,
): ReadonlyArray<string> => {
  const lines: Array<string> = [];

  if (activities !== undefined && activities.length > 0) {
    const seen = new Set<string>();
    const compact: Array<string> = [];
    for (let i = activities.length - 1; i >= 0 && compact.length < maxActivitiesPerRun; i -= 1) {
      const item = activities[i];
      if (item === undefined) {
        continue;
      }
      const title = sanitizeInlineLabel(item.title, maxWorkItemLabelChars);
      if (title.length === 0) {
        continue;
      }
      const key = `${item.kind}:${title}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      compact.push(`${item.kind}: ${title} (${item.status})`);
    }
    if (compact.length > 0) {
      compact.reverse();
      const line = formatBoundedMetadataLine(
        "[Actions: ",
        compact,
        "; ",
        maxActionsSectionChars,
        "last",
      );
      if (line !== null) {
        lines.push(line);
      }
    }
  }

  if (artifacts !== undefined && artifacts.length > 0) {
    const safeArtifacts: Array<string> = [];
    const seen = new Set<string>();
    for (const rawEntry of artifacts) {
      if (safeArtifacts.length >= maxArtifactsPerRun) {
        break;
      }
      const formatted =
        typeof rawEntry === "string"
          ? formatArtifactEntry(rawEntry)
          : formatArtifactEntry(rawEntry.label, rawEntry.fileId);
      if (formatted !== null && !seen.has(formatted.dedupeKey)) {
        seen.add(formatted.dedupeKey);
        safeArtifacts.push(formatted.text);
      }
    }
    const line = formatBoundedMetadataLine(
      "[Files updated: ",
      safeArtifacts,
      ", ",
      maxArtifactsSectionChars,
    );
    if (line !== null) {
      lines.push(line);
    }
  }

  if (run.plan !== null && run.plan.steps.length > 0) {
    const stepSummary = run.plan.steps
      .slice(0, maxPlanStepsPerRun)
      .map((step) => {
        const mark = step.status === "completed" ? "x" : step.status === "in_progress" ? "~" : " ";
        return `[${mark}] ${sanitizeInlineLabel(step.label, maxWorkItemLabelChars)}`;
      })
      .filter((s) => s.length > 4);
    const line = formatBoundedMetadataLine("[Plan: ", stepSummary, "; ", maxPlanSectionChars);
    if (line !== null) {
      lines.push(line);
    }
  }

  return lines;
};
