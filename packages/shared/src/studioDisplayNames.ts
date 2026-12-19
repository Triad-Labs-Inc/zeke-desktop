import {
  defaultExtensionForDocumentKind,
  type StudioDocumentKind,
  studioDocumentKinds,
} from "./studioDocumentContracts.ts";

/**
 * Pure, Effect-free names Studio shows for library files. Studio's own
 * documents keep `.slides.json`, `.sheets.json` and `.doc.json` on disk and in
 * `relativePath` (Main reads a file's kind from that suffix), but the window
 * never shows those suffixes: it shows the document's human title instead.
 */

const nativeSuffixes: ReadonlyArray<{
  readonly kind: StudioDocumentKind;
  readonly suffix: string;
}> = studioDocumentKinds.map((kind) => ({
  kind,
  suffix: defaultExtensionForDocumentKind(kind).toLowerCase(),
}));

const baseNameOf = (pathOrName: string): string => {
  const parts = pathOrName.split(/[/\\]/);
  return parts.at(-1) ?? pathOrName;
};

/** The Studio document kind a path or name ends with (`deck.slides.json` → `slides`), or `null`. */
export const nativeStudioDocumentKindOf = (pathOrName: string): StudioDocumentKind | null => {
  const lower = pathOrName.trim().toLowerCase();
  return nativeSuffixes.find((entry) => lower.endsWith(entry.suffix))?.kind ?? null;
};

/** Whether a path or name is one of Studio's own documents (`.slides.json`, `.sheets.json`, `.doc.json`). */
export const isNativeStudioDocumentPath = (pathOrName: string): boolean =>
  nativeStudioDocumentKindOf(pathOrName) !== null;

/** Words kept in capitals when a file slug becomes a title. */
const acronyms: ReadonlyMap<string, string> = new Map(
  [
    "AI",
    "API",
    "APAC",
    "ARR",
    "B2B",
    "B2C",
    "CAC",
    "CEO",
    "CFO",
    "COO",
    "CRM",
    "CSV",
    "CTO",
    "EBITDA",
    "EMEA",
    "EU",
    "FAQ",
    "GTM",
    "HR",
    "ID",
    "KPI",
    "KPIs",
    "LATAM",
    "LTV",
    "ML",
    "MRR",
    "NPS",
    "OKR",
    "OKRs",
    "PDF",
    "PR",
    "QA",
    "QoQ",
    "ROI",
    "SaaS",
    "SEO",
    "SLA",
    "SQL",
    "UI",
    "UK",
    "US",
    "UX",
    "YoY",
  ].map((word) => [word.toLowerCase(), word]),
);

const minorWords: ReadonlySet<string> = new Set([
  "a",
  "an",
  "and",
  "as",
  "at",
  "by",
  "for",
  "in",
  "of",
  "on",
  "or",
  "the",
  "to",
  "vs",
  "with",
]);

/** Short period and version tokens such as `q3`, `fy27`, `h1` or `v2`. */
const periodToken = /^[a-z]{1,3}\d{1,4}$/i;

const titleWord = (word: string, first: boolean): string => {
  const lower = word.toLowerCase();
  const acronym = acronyms.get(lower);
  if (acronym !== undefined) {
    return acronym;
  }
  if (periodToken.test(word)) {
    return word.toUpperCase();
  }
  // Someone's own capitals ("iPhone", "McKinsey", "BOARD") stay as written.
  if (word !== lower) {
    return word;
  }
  if (!first && minorWords.has(lower)) {
    return lower;
  }
  return lower.charAt(0).toUpperCase() + lower.slice(1);
};

/** Whether a name reads as a file slug (`q3-board-deck`, `untitled`) rather than a title. */
const isSlug = (stem: string): boolean =>
  !/\s/.test(stem) && (/[-_]/.test(stem) || stem === stem.toLowerCase());

/** `q3-board-deck` → `Q3 Board Deck`; a name that is already a title stays as it is. */
export const studioHumanizeSlug = (stem: string): string => {
  const trimmed = stem.trim();
  if (!isSlug(trimmed)) {
    return trimmed;
  }
  const words = trimmed.split(/[-_]+/).filter((word) => word.length > 0);
  return words.map((word, index) => titleWord(word, index === 0)).join(" ");
};

const untitled = "Untitled";

const humanNativeName = (name: string): string => {
  const base = baseNameOf(name.trim());
  const kind = nativeStudioDocumentKindOf(base);
  const stem =
    kind === null
      ? base
      : base.slice(0, base.length - defaultExtensionForDocumentKind(kind).length);
  const title = studioHumanizeSlug(stem);
  return title.length > 0 ? title : untitled;
};

export type StudioDisplayTitleInput =
  | string
  | {
      readonly displayName?: string | null | undefined;
      readonly relativePath?: string | null | undefined;
    };

/**
 * The name Studio shows for a library file. Its own documents never show
 * their `.slides.json` / `.sheets.json` / `.doc.json` suffix: a slug name
 * (`q3-board-deck.slides.json`) becomes a title (`Q3 Board Deck`), and a name
 * that is already a title stays as written. Every other file (`report.pdf`,
 * `config.json`, `index.ts`) keeps its own name.
 */
export const studioDisplayTitle = (input: StudioDisplayTitleInput): string => {
  const displayName = (typeof input === "string" ? input : (input.displayName ?? "")).trim();
  const relativePath = typeof input === "string" ? "" : (input.relativePath ?? "").trim();
  if (displayName.length > 0) {
    if (isNativeStudioDocumentPath(displayName)) {
      return humanNativeName(displayName);
    }
    return displayName;
  }
  if (relativePath.length > 0) {
    return isNativeStudioDocumentPath(relativePath)
      ? humanNativeName(relativePath)
      : baseNameOf(relativePath);
  }
  return untitled;
};

/** Studio document file names inside free text, with any folders before them. */
const nativeNameInText = /[^\s"'`()<>[\]{},;]*\.(?:slides|sheets|doc)\.json\b/gi;

/**
 * A step's title as Studio shows it: every Studio document's file name in it
 * becomes the document's title (`Updating q3-board-deck.slides.json` →
 * `Updating Q3 Board Deck`). Other file names stay as they are.
 */
export const studioHumanizeActivityTitle = (title: string): string =>
  title.replace(nativeNameInText, (match) => humanNativeName(match));
