import type { CustomEmojiViewEncoded } from "@zeke/shared";
import type { CustomEmojiImageProblem } from "@zeke/shared/customEmojiImages";
import {
  customEmojiMaxBytes,
  customEmojiMaxSide,
  customEmojiNameMaxLength,
  type CustomEmojiNameProblem,
  maxCustomEmoji,
  type SlackEmojiSkipReason,
} from "@zeke/shared/customEmojiNames";

/**
 * Settings › Emoji's words and rules, as pure functions
 * (`emoji-settings.tsx` draws them). The server decides every action;
 * these only say things in people's words and check a name or an image
 * before it is sent, by the shared rules.
 */

type Workspace = NonNullable<CustomEmojiViewEncoded["workspace"]>;
type Emoji = Workspace["emoji"][number];
type ImportRun = NonNullable<NonNullable<Workspace["slackImport"]>["run"]>;

/** Whether `emoji` has a name (its own or an alias) that holds `search`, ignoring case and colons. */
export const matchesEmojiSearch = (emoji: Pick<Emoji, "name" | "aliases">, search: string) => {
  const query = search.trim().toLowerCase().replaceAll(":", "");
  return query === "" || [emoji.name, ...emoji.aliases].some((name) => name.includes(query));
};

/** Who added an emoji: "From Slack", their name, or "Deleted account". */
export const addedByWords = (emoji: Pick<Emoji, "source" | "addedBy">) =>
  emoji.source === "slack" ? "From Slack" : (emoji.addedBy?.name ?? "Deleted account");

const dayFormat = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" });
const dayYearFormat = new Intl.DateTimeFormat(undefined, {
  day: "numeric",
  month: "short",
  year: "numeric",
});

/** The day an emoji was added: "2 Dec", with its year when not this year's. */
export const addedOnWords = (addedAt: string, now: Date = new Date()) => {
  const day = new Date(addedAt);
  if (Number.isNaN(day.getTime())) {
    return "";
  }
  return (day.getFullYear() === now.getFullYear() ? dayFormat : dayYearFormat).format(day);
};

/** Why a name cannot be an emoji's, as the Name field says it. */
export const emojiNameProblemSentence = (problem: CustomEmojiNameProblem) =>
  problem === "shape"
    ? `Use 1 to ${customEmojiNameMaxLength} lowercase letters, numbers, - and _.`
    : "That is the name of a standard emoji. Pick another name.";

/** Why an image cannot be an emoji's, as the dialog says it before anything is sent. */
export const emojiImageProblemSentence = (problem: CustomEmojiImageProblem) =>
  problem === "too-large"
    ? `An emoji's image can be at most ${customEmojiMaxBytes / 1024} KB.`
    : problem === "too-many-pixels"
      ? `An emoji's image can be at most ${customEmojiMaxSide} by ${customEmojiMaxSide} pixels.`
      : "An emoji's image must be a PNG, JPEG, GIF or WebP.";

/**
 * A name for an image named `fileName` ("Party Parrot.gif" →
 * "party-parrot"): lowercase, other characters as `-`, cut to the most a
 * name holds. It can still be a standard emoji's name, which the field
 * then says.
 */
export const suggestedEmojiName = (fileName: string) =>
  fileName
    .replace(/\.[^.]*$/, "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, customEmojiNameMaxLength);

/** A running import's line: "Importing · 120 of 214. You can leave this page." */
export const importProgressWords = (run: Pick<ImportRun, "settled" | "total">) =>
  run.total === 0
    ? "Importing… You can leave this page."
    : `Importing · ${run.settled.toLocaleString("en")} of ${run.total.toLocaleString("en")}. You can leave this page.`;

const plural = (count: number, one: string, many: string) =>
  `${count.toLocaleString("en")} ${count === 1 ? one : many}`;

/**
 * A finished import's lines: what it added, then what it left out and
 * why, a count per reason with any; nothing to add says so.
 */
export const importResultLines = (run: ImportRun): ReadonlyArray<string> => {
  const left = [
    [run.skipped.clash, "already named by one of Zeke's own"],
    [run.skipped.name, "with a name Zeke does not take"],
    [run.skipped.tooLarge, "larger than 256 KB"],
    [run.skipped.unsupported, "not an image Zeke takes"],
    [run.skipped.limit, `past the limit of ${maxCustomEmoji.toLocaleString("en")}`],
    [run.skipped.failed, "Slack would not give; import again to try them again"],
  ] as const;
  const leftOut = left.filter(([count]) => count > 0);
  return [
    run.total === 0
      ? "Nothing new to import from Slack."
      : `${plural(run.added, "emoji", "emoji")} imported.`,
    ...leftOut.map(([count, why]) => `${plural(count, "left out", "left out")}: ${why}.`),
  ];
};

/** How many an import left out, every reason together. */
const skippedCount = (run: Pick<ImportRun, "skipped">) =>
  Object.values(run.skipped).reduce((sum, count) => sum + count, 0);

/** The import's pill: "42 imported · 3 skipped", or "42 imported" with none left out. */
export const importStatusWords = (run: Pick<ImportRun, "added" | "skipped">) => {
  const skipped = skippedCount(run);
  const imported = `${run.added.toLocaleString("en")} imported`;
  return skipped === 0 ? imported : `${imported} · ${skipped.toLocaleString("en")} skipped`;
};

/** How far a running import is, 0 to 100, or `null` before Slack said how many. */
export const importPercent = (run: Pick<ImportRun, "settled" | "total">) =>
  run.total === 0 ? null : Math.min(100, Math.round((run.settled / run.total) * 100));

/** Why one emoji was left out, after its name. */
export const leftOutReasonWords = (reason: SlackEmojiSkipReason) =>
  reason === "clash"
    ? "has the name of one of Zeke's own"
    : reason === "name"
      ? "has a name Zeke does not take"
      : reason === "too-large"
        ? "is larger than 256 KB"
        : reason === "unsupported"
          ? "is not an image Zeke takes"
          : reason === "limit"
            ? `is past the limit of ${maxCustomEmoji.toLocaleString("en")}`
            : "could not be read; import again to try it again";
