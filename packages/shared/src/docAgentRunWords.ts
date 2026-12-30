import { firstNameOf } from "./docPlaces.ts";
import { type SpaceDeckRunSummary, spaceDeckRunWords } from "./spaceDeckRuns.ts";
import { type SpaceWorkbookRunSummary, spaceWorkbookRunWords } from "./spaceWorkbookRuns.ts";
import {
  type SpaceBoardRunSummary,
  spaceBoardRunWords,
  studioBoardItemCount,
} from "./studioBoardRuns.ts";
import type { StudioDocRunSummary } from "./studioDocRuns.ts";

/**
 * What the apps say of an agent's changes to a Space's doc of any kind, and
 * of undoing them. Everyone in the Space reads these lines, so they name
 * people.
 */

const changes = (count: number) =>
  `${count.toLocaleString("en")} ${count === 1 ? "change" : "changes"}`;

/** What a run changed, of a kind whose words name what it is: only a prose doc's say no more than how much. */
export type SpaceRunSummary = SpaceBoardRunSummary | SpaceDeckRunSummary | SpaceWorkbookRunSummary;

export type DocAgentRunCounts =
  | Pick<StudioDocRunSummary, "added" | "changed" | "moved" | "removed" | "renamed">
  | SpaceRunSummary;

/** How many things a run changed: its blocks, items, slides or cells, and the doc's name as one more. */
export const docAgentChangeCount = (summary: DocAgentRunCounts): number => {
  const name = summary.renamed ? 1 : 0;
  if (!("kind" in summary) || summary.kind === "slides") {
    return summary.added + summary.changed + summary.moved + summary.removed + name;
  }
  if (summary.kind === "sheets") {
    const { cells, added, changed, moved, removed, charts, namedRanges } = summary;
    return cells + added + changed + moved + removed + charts + namedRanges + name;
  }
  return [summary.added, summary.changed, summary.moved, summary.deleted].reduce(
    (sum, counts) => sum + studioBoardItemCount(counts),
    name,
  );
};

const spaceRunWords = (summary: SpaceRunSummary): string => {
  switch (summary.kind) {
    case "whiteboard":
      return spaceBoardRunWords(summary);
    case "slides":
      return spaceDeckRunWords(summary);
    case "sheets":
      return spaceWorkbookRunWords(summary);
  }
  return summary satisfies never;
};

/**
 * "Maya changed 3 things with Claude Code", or where the kind says more "Maya
 * added 1 note with Claude Code", "Maya changed 2 cells with Claude Code";
 * `person` is `null` once their account is gone.
 */
export const docAgentRunWords = (
  person: string | null,
  agent: string,
  summary: DocAgentRunCounts,
): string => {
  const count = docAgentChangeCount(summary);
  const who = person === null ? "Someone" : firstNameOf(person);
  if ("kind" in summary && count > 0) return `${who} ${spaceRunWords(summary)} with ${agent}`;
  return `${who} changed ${count.toLocaleString("en")} ${count === 1 ? "thing" : "things"} with ${agent}`;
};

/** What an Undo did, as far as the line about it says. */
export interface DocAgentUndoCounts {
  /** Blocks, a whiteboard's items, slides or cells that are as they were before the run. */
  readonly restored: number;
  /** Those the run had added that are gone again. */
  readonly removed: number;
  /** Changes that stay because someone edited or deleted the block or item since. */
  readonly edited: number;
  /** Of `edited` but in a prose doc, those with nothing to show: someone deleted them, or they are a named range. */
  readonly gone?: number;
  /** Changes that stay because of others that stay (`StudioDocKeptReason` in `@zeke/doc-format`). */
  readonly tied: number;
  readonly onlyCopy: number;
  readonly stillThere: number;
  /** Whether the run had renamed the doc, and whether that was taken back. */
  readonly title: "restored" | "kept" | null;
}

export const docAgentUndoneCount = ({ restored, removed, title }: DocAgentUndoCounts): number =>
  restored + removed + (title === "restored" ? 1 : 0);

export const docAgentKeptCount = ({
  edited,
  tied,
  onlyCopy,
  stillThere,
  title,
}: DocAgentUndoCounts): number =>
  edited + tied + onlyCopy + stillThere + (title === "kept" ? 1 : 0);

/** "Jonah", "Jonah and Priya", "Jonah, Priya and 2 others". */
export const docEditorNames = (people: ReadonlyArray<string>): string => {
  const names = people.map(firstNameOf);
  const others = names.length - 2;
  if (others <= 0) return names.join(" and ");
  return `${names[0]}, ${names[1]} and ${others === 1 ? "1 other" : `${others} others`}`;
};

/**
 * "2 changes undone. 1 kept, because Jonah edited it." `editors` are the
 * names of those who edited what stays, `"you"` for the reader;
 * `isEditorUnknown` says that someone else may have too, and then nobody is
 * named: a line that blames the wrong person is worse than one that names none.
 */
export const docAgentUndoWords = (
  undone: DocAgentUndoCounts,
  editors: ReadonlyArray<string>,
  isEditorUnknown: boolean,
): string => {
  const back = docAgentUndoneCount(undone);
  const kept = docAgentKeptCount(undone);
  if (kept === 0) return back === 0 ? "Nothing was left to undo." : `${changes(back)} undone.`;
  const isOne = kept === 1;
  const known = isEditorUnknown || undone.title === "kept" ? [] : editors;
  const why =
    undone.edited + (undone.title === "kept" ? 1 : 0) === kept
      ? known.length === 0
        ? `because ${isOne ? "it was" : "they were"} edited since`
        : `because ${docEditorNames(known)} edited ${isOne ? "it" : "them"}`
      : known.length === 0
        ? "because of other edits since"
        : `because of what ${docEditorNames(known)} edited`;
  return `${back === 0 ? "No changes" : changes(back)} undone. ${kept.toLocaleString("en")} kept, ${why}.`;
};

/** Why an Undo did not start: the server would not know of the person's own last edits, and undo over them. */
export const docAgentUndoWaitsWords =
  "Your last edits are not saved for everyone yet, so nothing was undone. Try again in a moment.";

/** How long an Undo waits for the doc's room to have those edits. */
export const docAgentUndoWaitsMillis = 5_000;
