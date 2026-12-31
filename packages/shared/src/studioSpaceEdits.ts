import { docEditorNames } from "./docAgentRunWords.ts";
import type { DocKind } from "./docRules.ts";

/**
 * A change a Studio agent makes to a doc of any kind in one of the person's Spaces or in Personal: made at once, or
 * first shown to them to allow or decline. Effect-free, for the window and main alike. What decides
 * which is main's alone (`studioSpaceEditing.ts`); what it changed is the server's to say
 * (`DocAgentRuns.ts`).
 */

export type StudioSpaceEditStatus =
  /** On its way, or nobody could say whether it arrived. */
  | "editing"
  | "waiting"
  | "edited"
  | "declined"
  /** Someone changed what it was about since the agent read it, so nothing was changed. */
  | "changed_first"
  /** The person may not edit the doc. */
  | "view_only"
  /** A Space the person tagged is not theirs to open any more. Names no doc. */
  | "no_access"
  /** The agent got it wrong and was told; the person has nothing to see. */
  | "refused"
  | "failed";

/** What agents can change. */
export type StudioSpaceEditKind = DocKind;

export interface StudioSpaceEdit {
  /** Also the id of the question that shows it to the person, when it waited for them. */
  readonly id: string;
  readonly chatId: string;
  readonly runId: string;
  readonly status: StudioSpaceEditStatus;
  /** Whether the person was asked. */
  readonly isAsked: boolean;
  /** `null` with `no_access`. */
  readonly docId: string | null;
  readonly docKind: StudioSpaceEditKind;
  /** As they were called when it was last looked up. */
  readonly title: string;
  /** `null` in Personal. */
  readonly spaceName: string | null;
  /** Who makes the change with the person, such as "Claude Code". */
  readonly agent: string;
  /** Who changed it first, `"you"` for the person; empty when nobody can say. */
  readonly changedBy: ReadonlyArray<string>;
  /** The person pressed Allow and the server did not answer, so it may have been made. */
  readonly isUnsure: boolean;
  /** Why nothing was changed, with `view_only` and `failed`. */
  readonly failure: string | null;
  readonly createdAt: string;
  readonly settledAt: string | null;
}

const editQuestionKind = "edit_space_doc";

/** Only main saves this: the question's words and choices are Zeke's. */
export const studioSpaceEditQuestionPayload = { app: editQuestionKind } as const;

export const isStudioSpaceEditQuestion = (question: { readonly payload?: unknown }): boolean =>
  typeof question.payload === "object" &&
  question.payload !== null &&
  Object.hasOwn(question.payload, "app") &&
  Reflect.get(question.payload, "app") === editQuestionKind;

/** What the person is asked. */
export const studioSpaceEditQuestion = ({ title }: Pick<StudioSpaceEdit, "title">): string =>
  `Edit ${title}?`;

const placeWords: Readonly<Record<StudioSpaceEditKind, string>> = {
  doc: "Doc",
  slides: "Slides",
  sheets: "Sheet",
  whiteboard: "Whiteboard",
};

/** Where it is, for the corner of the card. */
export const studioSpaceEditPlace = ({
  docKind,
  spaceName,
}: Pick<StudioSpaceEdit, "docKind" | "spaceName">): string =>
  `${placeWords[docKind]} in ${spaceName ?? "Personal"}`;

/** Why they are asked, and what happens if they allow it. */
export const studioSpaceEditReason = ({
  spaceName,
  title,
}: Pick<StudioSpaceEdit, "spaceName" | "title">): string =>
  spaceName === null
    ? `You didn’t tag ${title}. Changes show at once, also for anyone you shared it with, and you can undo them.`
    : `You didn’t tag ${spaceName}. Changes go live for everyone there, and you can undo them.`;

/** "Jonah changed it first". */
export const studioSpaceEditChangedFirst = ({
  changedBy,
}: Pick<StudioSpaceEdit, "changedBy">): string => {
  const names = changedBy.length === 0 ? "someone" : docEditorNames(changedBy);
  return `${names.charAt(0).toUpperCase()}${names.slice(1)} changed it first`;
};
