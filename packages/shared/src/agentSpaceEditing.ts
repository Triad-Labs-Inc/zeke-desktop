import { cleanAgentText } from "./agentText.ts";
import type { DocKind } from "./docRules.ts";
import { studioMaxDocBlockLength, studioMaxDocMarkdownLength } from "./studioDocumentContracts.ts";

/**
 * How an agent is told of changing a doc in a Space or in Personal: Studio's agents, and outside ones through the
 * server. What it may do and how it is done is the same for both. Imports no Effect.
 */

/** What the operations on a prose doc do. */
export const docOpsGuide = `\`replace_blocks\`: \`markdown\` takes the place of \`blocks\`, which stand one after another. \`insert_blocks\`: \`markdown\` goes after the block \`after\`, or at the start for null. \`delete_blocks\`: these blocks go.`;
export const docMarkdownGuide = `Markdown is GitHub's, with headings 1 to 3 and at most ${studioMaxDocMarkdownLength} characters in one call. To change one item of a list or one cell of a table, replace the whole list or table with the rest unchanged. A line ![Picture: …](zeke:<id>) stands for what Markdown can't say: keep it as it is, on a line of its own, or name its ID in delete_blocks. You can't add pictures. A block of more than ${studioMaxDocBlockLength} characters can't be changed; new text can go before or after it.`;

/** What the operations on a deck do. */
export const slideOpsGuide =
  '{ op: "add_slide", id?, after?, title?, notes?, background?, elements? }: `after` is a slide\'s ID, or null for the first place; it goes last without one. { op: "update_slide", slide, title?, notes?, background? }: null takes one away. { op: "delete_slide", slide }. { op: "move_slide", slide, after }. { op: "add_element", slide, element }: an object as you read them, such as { id?, kind: "text", x, y, width, height, text, fontSize? }. { op: "update_element", element, set }: only the fields to change; null takes one away, and `text` replaces a text whole. { op: "delete_element", element }. An `id` you make up is good for the later operations of the same call; the answer has the real one. A picture can only be one the deck shows already.';

export const sameAsBefore = {
  doc: "The doc read like this already, so nothing was changed.",
  slides: "The deck looked like this already, so nothing was changed.",
  sheets: "The workbook held this already, so nothing was changed.",
  whiteboard: "The whiteboard looked like this already, so nothing was changed.",
} as const satisfies Record<DocKind, string>;

/** How many blocks, items or slides an answer names. */
export const maxNamedInEdit = 200;

const changedParts = {
  doc: "blocks",
  slides: "slides and objects",
  whiteboard: "items",
} as const;

/** What an agent has to know of a change that was made, beside where it is. */
export const editNotes = (
  kind: keyof typeof changedParts,
  edited: {
    /** `null` when nothing changed. */
    readonly runId: string | null;
    readonly written: ReadonlyArray<unknown>;
    readonly leftOut?: {
      readonly pictures: number;
      readonly links: boolean;
      readonly tables: boolean;
    };
    readonly lostComments?: number;
  },
): ReadonlyArray<string> => {
  const { runId, written, leftOut, lostComments = 0 } = edited;
  return [
    ...(runId === null ? [sameAsBefore[kind]] : []),
    ...((leftOut?.pictures ?? 0) > 0
      ? ["Pictures in the markdown were left out, but for their words: agents can't add pictures."]
      : []),
    ...(leftOut?.links === true
      ? ["Links that are not to a web page or an email address were left out, but for their words."]
      : []),
    ...(leftOut?.tables === true ? ["A table too large for a doc went in as plain text."] : []),
    ...(lostComments === 0 ? [] : [`${lostComments} comments went with the words they were on.`]),
    ...(written.length > maxNamedInEdit
      ? [`${written.length} ${changedParts[kind]} changed; these are the first ${maxNamedInEdit}.`]
      : []),
  ];
};

const maxProblems = 5;

/** Why operations were refused, a sentence or two for each. */
export const refusedOpLines = (
  problems: ReadonlyArray<{
    readonly index: number | null;
    readonly op: string | null;
    readonly message: string;
  }>,
  opsKey: string,
): ReadonlyArray<string> => [
  ...problems.slice(0, maxProblems).map(({ index, op, message }) => {
    const where = index === null ? "" : `${opsKey}[${index}]${op === null ? "" : ` (${op})`}: `;
    // What the server shows with it is left out here: reading it is what counts.
    return cleanAgentText(`${where}${message.replace(/ It is shown here.*$/su, "")}`);
  }),
  ...(problems.length > maxProblems ? [`${problems.length - maxProblems} more.`] : []),
];
