import { docFormatVersion } from "@zeke/shared/docRules";
import type { EditorConfig, EditorTheme } from "./docEditorBridge.ts";
import { docDayLabel, docTitleOf } from "./docsListModel.ts";
import { timeLabel } from "./messageModel.ts";
import type { DocVersionDetail, DocVersionSummary } from "./wire.ts";

/**
 * What a doc's Version history shows (Paper M17, M18), as pure functions
 * so Vitest checks them without React Native. Versions live in memory
 * only, never in the cache.
 */

export const docHistoryCopy = {
  loading: "Loading history…",
  empty: "No older versions yet.",
  listFailed: "Zeke could not load this doc's history.",
  readFailed: "Zeke could not open this version.",
  unreadable: "This version can't be shown.",
  tooNew: "This version was saved by a newer version of Zeke. Update Zeke to view it.",
  copyFailed: "Zeke could not open this version as a new doc. Try again in a moment.",
  opening: "Opening this version…",
} as const;

const dayKeyOf = (date: Date) => `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;

/**
 * When a version was kept, as the list and the preview's header say it
 * (Paper M17, M18): "Today, 9:12 AM", "Yesterday, 5:40 PM", "9 Dec,
 * 2:03 PM", with the year when it is not this year's.
 */
export const versionTimeLabel = (iso: string, now: number): string => {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) {
    return "Saved";
  }
  const date = new Date(at);
  const today = new Date(now);
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  const time = timeLabel(at);
  if (dayKeyOf(date) === dayKeyOf(today)) {
    return `Today, ${time}`;
  }
  if (dayKeyOf(date) === dayKeyOf(yesterday)) {
    return `Yesterday, ${time}`;
  }
  return `${docDayLabel(date, now)}, ${time}`;
};

/**
 * The quiet line under a version: its number, and its title when the doc
 * was called something else then. The server keeps no author per version.
 */
export const versionDetailLine = (
  version: Pick<DocVersionSummary, "versionNumber" | "title">,
  currentTitle: string,
): string =>
  version.title === currentTitle
    ? `Version ${version.versionNumber}`
    : `Version ${version.versionNumber} · ${docTitleOf(version.title)}`;

/** "Now" in the list: whoever else is in the doc, by name; empty with nobody. */
export const versionNowLine = (names: ReadonlyArray<string>): string => names.join(", ");

/** Whether a version's Yjs state can be shown here, or why not. */
export const versionProblemOf = (detail: Pick<DocVersionDetail, "formatVersion">): string | null =>
  detail.formatVersion > docFormatVersion ? docHistoryCopy.tooNew : null;

/**
 * How the preview's page shows a version (Paper M18): read only, no
 * comments, no cursors, and its own title with "· Read only" after where
 * the doc lives. Nothing it shows can be typed into.
 */
export const versionPreviewConfig = (input: {
  readonly title: string;
  readonly place: string;
  readonly theme: EditorTheme;
}): EditorConfig => ({
  mode: "view",
  showComments: false,
  theme: input.theme,
  placeholder: "",
  title: input.title,
  meta: [input.place, "Read only"].filter(Boolean).join(" · "),
});
