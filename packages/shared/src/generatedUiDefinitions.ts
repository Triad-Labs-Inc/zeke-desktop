/**
 * The components an agent may use when it lays out a question for the
 * person, and the limits on such a layout. This table is the one source of
 * truth: the checks (`generatedUi.ts`), the agents' guide
 * (`generatedUiGuide.ts`) and the window's json-render catalog
 * (`apps/desktop/src/renderer/lib/generatedUi/catalog.ts`) are all read off
 * it. Nothing here knows json-render or zod.
 */

export const generatedUiLimits = {
  bytes: 32_768,
  elements: 60,
  depth: 6,
  questions: 20,
  /** An element's key, or a question's `id`. */
  idLength: 40,
  /** What a person may type into one answer. */
  answerLength: 10_000,
} as const;

/** What one prop may hold. A boolean left out takes its `default`. */
export type GeneratedUiPropRule =
  | { readonly kind: "id" }
  | {
      readonly kind: "text";
      readonly max: number;
      readonly optional?: true;
      /** Drawn with its line breaks; any other text is one run of words. */
      readonly lines?: true;
    }
  | { readonly kind: "number"; readonly optional: true }
  | { readonly kind: "boolean"; readonly default: boolean }
  | {
      readonly kind: "options";
      readonly min: number;
      readonly max: number;
      /** Each option also shows a small preview. */
      readonly previews: boolean;
    };

export interface GeneratedUiComponentDefinition {
  /** Only a layout has children; only a question has an answer. */
  readonly role: "layout" | "content" | "question";
  /** One line for agents. */
  readonly about: string;
  /** What the answer looks like, for agents. */
  readonly answer?: string;
  readonly props: { readonly [name: string]: GeneratedUiPropRule };
}

const label = { kind: "text", max: 200 } as const;
const optional = { kind: "boolean", default: false } as const;
const placeholder = { kind: "text", max: 120, optional: true } as const;
const options = { kind: "options", min: 2, max: 20, previews: false } as const;
const otherOffered = { kind: "boolean", default: true } as const;
const otherOnRequest = { kind: "boolean", default: false } as const;

export const generatedUiComponents = {
  Stack: { role: "layout", about: "Children one under another.", props: {} },
  Row: { role: "layout", about: "Children side by side; wraps when narrow.", props: {} },
  Heading: {
    role: "content",
    about: "The card's title.",
    props: { text: { kind: "text", max: 200 } },
  },
  Text: {
    role: "content",
    about: "A plain paragraph.",
    props: { text: { kind: "text", max: 2_000, lines: true } },
  },
  Divider: { role: "content", about: "A thin line.", props: {} },
  Choice: {
    role: "question",
    about: "Pick one.",
    answer: "the chosen label",
    props: { id: { kind: "id" }, label, options, other: otherOffered, optional },
  },
  MultiChoice: {
    role: "question",
    about: "Pick several.",
    answer: "a list of chosen labels",
    props: { id: { kind: "id" }, label, options, other: otherOffered, optional },
  },
  Compare: {
    role: "question",
    about: "Pick one of a few tiles, each with a small preview.",
    answer: "the chosen label",
    props: {
      id: { kind: "id" },
      label,
      options: { kind: "options", min: 2, max: 6, previews: true },
      other: otherOnRequest,
      optional,
    },
  },
  Select: {
    role: "question",
    about: "Pick one from a menu; good for long lists.",
    answer: "the chosen label",
    props: {
      id: { kind: "id" },
      label,
      options: { kind: "options", min: 2, max: 50, previews: false },
      other: otherOffered,
      optional,
    },
  },
  YesNo: {
    role: "question",
    about: "Yes or no.",
    answer: "true or false",
    props: { id: { kind: "id" }, label, other: otherOnRequest, optional },
  },
  OrderedList: {
    role: "question",
    about: "Put items in order. List them in your suggested order.",
    answer: "every label, in the person's order",
    props: { id: { kind: "id" }, label, options },
  },
  TextField: {
    role: "question",
    about: "One line of text.",
    answer: "text",
    props: { id: { kind: "id" }, label, placeholder, optional },
  },
  LongText: {
    role: "question",
    about: "Several lines of text.",
    answer: "text",
    props: { id: { kind: "id" }, label, placeholder, optional },
  },
  Number: {
    role: "question",
    about: "A number.",
    answer: "a number",
    props: {
      id: { kind: "id" },
      label,
      placeholder,
      min: { kind: "number", optional: true },
      max: { kind: "number", optional: true },
      optional,
    },
  },
  Date: {
    role: "question",
    about: "A day.",
    answer: "YYYY-MM-DD",
    props: { id: { kind: "id" }, label, optional },
  },
} as const satisfies Record<string, GeneratedUiComponentDefinition>;

export type GeneratedUiComponentName = keyof typeof generatedUiComponents;

export type GeneratedUiQuestionName = {
  [
    Name in GeneratedUiComponentName
  ]: (typeof generatedUiComponents)[Name]["role"] extends "question" ? Name : never;
}[GeneratedUiComponentName];

/** The texts inside an option and its preview, for the checks and the catalog alike. */
export const generatedUiOptionRules = {
  label: { kind: "text", max: 200 },
  note: { kind: "text", max: 200, optional: true },
} as const satisfies Record<string, GeneratedUiPropRule>;

/**
 * What a preview may hold. An image names a file of the app's own library
 * by id, never an address, so a preview can load nothing from anywhere else.
 */
export const generatedUiPreviewRules = {
  text: { text: { kind: "text", max: 400, lines: true } },
  code: { code: { kind: "text", max: 1_000, lines: true } },
  image: {
    fileId: { kind: "fileId" },
    versionNumber: { kind: "version" },
    alt: { kind: "text", max: 200, optional: true },
  },
} as const;

export type GeneratedUiPreviewKind = keyof typeof generatedUiPreviewRules;

export type GeneratedUiPreview =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "code"; readonly code: string }
  | {
      readonly kind: "image";
      readonly fileId: string;
      readonly versionNumber: number;
      readonly alt?: string;
    };

export interface GeneratedUiOption {
  readonly label: string;
  readonly note?: string;
}

export interface GeneratedUiComparedOption extends GeneratedUiOption {
  readonly preview: GeneratedUiPreview;
}

type PropValue<Rule> = Rule extends { readonly kind: "boolean" }
  ? boolean
  : Rule extends { readonly kind: "number" }
    ? number
    : Rule extends { readonly kind: "options"; readonly previews: true }
      ? ReadonlyArray<GeneratedUiComparedOption>
      : Rule extends { readonly kind: "options" }
        ? ReadonlyArray<GeneratedUiOption>
        : string;

type OptionalNames<Rules> = {
  [Name in keyof Rules]: Rules[Name] extends { readonly optional: true } ? Name : never;
}[keyof Rules];

/** One component's props once checked: every boolean is there, every option an object. */
export type GeneratedUiProps<Name extends GeneratedUiComponentName> = {
  readonly [
    Prop in Exclude<
      keyof (typeof generatedUiComponents)[Name]["props"],
      OptionalNames<(typeof generatedUiComponents)[Name]["props"]>
    >
  ]: PropValue<(typeof generatedUiComponents)[Name]["props"][Prop]>;
} & {
  readonly [Prop in OptionalNames<(typeof generatedUiComponents)[Name]["props"]>]?: PropValue<
    (typeof generatedUiComponents)[Name]["props"][Prop]
  >;
};

export type GeneratedUiElementOf<Name extends GeneratedUiComponentName> = {
  [Each in Name]: {
    readonly type: Each;
    readonly props: GeneratedUiProps<Each>;
    readonly children: ReadonlyArray<string>;
  };
}[Name];

export type GeneratedUiElement = GeneratedUiElementOf<GeneratedUiComponentName>;
export type GeneratedUiQuestion = GeneratedUiElementOf<GeneratedUiQuestionName>;

/** A checked layout: a tree, kept as a flat map of elements by key. */
export interface GeneratedUiSpec {
  readonly root: string;
  readonly elements: { readonly [key: string]: GeneratedUiElement };
}

/** One answer; `null` for an optional question left empty. */
export type GeneratedUiAnswer = string | number | boolean | null | ReadonlyArray<string>;

/** What Send returns: each question's answer by its `id`. */
export type GeneratedUiAnswers = { readonly [questionId: string]: GeneratedUiAnswer };
