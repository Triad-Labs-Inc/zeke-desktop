import {
  type GeneratedUiComponentDefinition,
  type GeneratedUiComponentName,
  generatedUiComponents,
  type GeneratedUiElement,
  generatedUiLimits,
  generatedUiOptionRules,
  type GeneratedUiPreviewKind,
  generatedUiPreviewRules,
  type GeneratedUiPropRule,
  type GeneratedUiQuestion,
  type GeneratedUiSpec,
} from "./generatedUiDefinitions.ts";
import { cleanGeneratedUiText, hasVisibleText, looksLike } from "./generatedUiText.ts";

export * from "./generatedUiDefinitions.ts";

/**
 * Checks a question an agent laid out, before it is saved or drawn. Pure,
 * so the main process and the window run the same rules. json-render's own
 * check accepts a layout that contains itself or points at an element that
 * is not there, so the shape of the tree is checked here.
 *
 * An error is one short sentence naming the element and prop, written for
 * the agent that has to fix it.
 */

export type GeneratedUiCheck =
  | { readonly ok: true; readonly spec: GeneratedUiSpec }
  | { readonly ok: false; readonly errors: ReadonlyArray<string> };

/** A simple question: words, and options when there are any. */
export interface GeneratedUiShortcut {
  readonly question: string;
  readonly options?: ReadonlyArray<string | { readonly label: string; readonly note?: string }>;
  /** Several may be picked. */
  readonly multiple?: boolean;
  /** Offers "Something else…"; on unless set to false. */
  readonly other?: boolean;
}

/** The `id` a shortcut's only answer comes back under, and a plain fallback's. */
export const generatedUiShortcutAnswerId = "answer";

const maxErrors = 8;
const idPattern = new RegExp(`^[A-Za-z][A-Za-z0-9_-]{0,${generatedUiLimits.idLength - 1}}$`);
const fileIdPattern = /^[A-Za-z0-9_-]{1,128}$/;
const maxVersionNumber = 999_999_999;
const utf8Encoder = new TextEncoder();

type JsonObject = { readonly [key: string]: unknown };

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** An agent's own words in an error, cut so the error stays short. */
const quoted = (value: string) =>
  JSON.stringify(value.length > 40 ? `${value.slice(0, 40)}…` : value);

/** `constructor` and the like are names every object already answers to. */
const isId = (value: unknown): value is string =>
  typeof value === "string" && idPattern.test(value) && !(value in {});

const idRule = `use a letter, then letters, digits, "-" or "_", up to ${generatedUiLimits.idLength} characters`;

const isComponentName = (value: unknown): value is GeneratedUiComponentName =>
  typeof value === "string" && Object.hasOwn(generatedUiComponents, value);

const definitionOf = (name: GeneratedUiComponentName): GeneratedUiComponentDefinition =>
  generatedUiComponents[name];

const isQuestion = (element: GeneratedUiElement): element is GeneratedUiQuestion =>
  definitionOf(element.type).role === "question";

const reportUnknownKeys = (
  value: JsonObject,
  allowed: ReadonlyArray<string>,
  where: string,
  errors: string[],
) => {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      errors.push(`${where}: unknown ${quoted(key)}. Allowed: ${allowed.join(", ") || "nothing"}.`);
    }
  }
};

/** Answers the text as the person will see it, without anything hidden in it. */
const checkText = (
  value: unknown,
  rule: { readonly max: number; readonly lines?: true },
  where: string,
  errors: string[],
): string | undefined => {
  if (typeof value !== "string") {
    errors.push(`${where}: must be text.`);
    return undefined;
  }
  const text = cleanGeneratedUiText(value, rule.lines === true);
  if (!hasVisibleText(text)) {
    errors.push(`${where}: must have words to read; it is blank.`);
    return undefined;
  }
  if (text.length > rule.max) {
    errors.push(`${where}: ${text.length} characters; the limit is ${rule.max}.`);
    return undefined;
  }
  return text;
};

const isPreviewKind = (value: unknown): value is GeneratedUiPreviewKind =>
  typeof value === "string" && Object.hasOwn(generatedUiPreviewRules, value);

const checkPreview = (value: unknown, where: string, errors: string[]): JsonObject | undefined => {
  if (!isObject(value) || !isPreviewKind(value["kind"])) {
    errors.push(`${where}: must be an object with kind "text", "code" or "image".`);
    return undefined;
  }
  const { kind } = value;
  reportUnknownKeys(value, ["kind", ...Object.keys(generatedUiPreviewRules[kind])], where, errors);
  if (kind === "text") {
    return {
      kind,
      text: checkText(value["text"], generatedUiPreviewRules.text.text, `${where}.text`, errors),
    };
  }
  if (kind === "code") {
    return {
      kind,
      code: checkText(value["code"], generatedUiPreviewRules.code.code, `${where}.code`, errors),
    };
  }
  const { fileId, versionNumber, alt } = value;
  if (typeof fileId !== "string" || !fileIdPattern.test(fileId)) {
    errors.push(`${where}.fileId: must be the id of an image in the library, not an address.`);
  }
  if (
    typeof versionNumber !== "number" ||
    !Number.isInteger(versionNumber) ||
    versionNumber < 1 ||
    versionNumber > maxVersionNumber
  ) {
    errors.push(`${where}.versionNumber: must be a whole number from 1.`);
  }
  return {
    kind,
    fileId,
    versionNumber,
    ...(alt === undefined
      ? {}
      : {
          alt: checkText(alt, generatedUiPreviewRules.image.alt, `${where}.alt`, errors),
        }),
  };
};

const checkOption = (
  value: unknown,
  previews: boolean,
  where: string,
  errors: string[],
): JsonObject | undefined => {
  const option = typeof value === "string" ? { label: value } : value;
  if (!isObject(option)) {
    errors.push(`${where}: must be text or an object with a label.`);
    return undefined;
  }
  reportUnknownKeys(
    option,
    [...Object.keys(generatedUiOptionRules), ...(previews ? ["preview"] : [])],
    where,
    errors,
  );
  const { label, note } = option;
  return {
    label: checkText(label, generatedUiOptionRules.label, `${where}.label`, errors),
    ...(note === undefined
      ? {}
      : { note: checkText(note, generatedUiOptionRules.note, `${where}.note`, errors) }),
    ...(previews ? { preview: checkPreview(option["preview"], `${where}.preview`, errors) } : {}),
  };
};

const checkOptions = (
  value: unknown,
  rule: Extract<GeneratedUiPropRule, { kind: "options" }>,
  where: string,
  errors: string[],
): ReadonlyArray<JsonObject | undefined> | undefined => {
  if (!Array.isArray(value) || value.length < rule.min || value.length > rule.max) {
    errors.push(`${where}: must be a list of ${rule.min} to ${rule.max} options.`);
    return undefined;
  }
  const checked = value.map((option: unknown, index) =>
    checkOption(option, rule.previews, `${where}[${index}]`, errors),
  );
  const seen = new Set<string>();
  for (const option of checked) {
    const label = option?.["label"];
    if (typeof label !== "string") {
      continue;
    }
    // The label is the answer, so two that look alike could not be told apart.
    const look = looksLike(label);
    if (seen.has(look)) {
      errors.push(`${where}: ${quoted(label)} looks the same as another option.`);
    }
    seen.add(look);
  }
  return checked;
};

/** The app's own last row, by an agent's option that would pass for it. */
const isOtherOption = (option: unknown) =>
  isObject(option) &&
  typeof option["label"] === "string" &&
  looksLike(option["label"])
    .toLowerCase()
    .replace(/[\s.]+$/, "") === "something else";

const checkProp = (
  value: unknown,
  rule: GeneratedUiPropRule,
  where: string,
  errors: string[],
): unknown => {
  if (rule.kind === "boolean") {
    if (value === undefined) {
      return rule.default;
    }
    if (typeof value !== "boolean") {
      errors.push(`${where}: must be true or false.`);
    }
    return value;
  }
  if (rule.kind === "options") {
    return checkOptions(value, rule, where, errors);
  }
  if (rule.kind === "id") {
    if (!isId(value)) {
      errors.push(`${where}: ${idRule}.`);
    }
    return value;
  }
  if (rule.optional === true && value === undefined) {
    return undefined;
  }
  if (rule.kind === "text") {
    return checkText(value, rule, where, errors);
  }
  if (typeof value !== "number") {
    errors.push(`${where}: must be a number.`);
  }
  return value;
};

const checkElement = (
  key: string,
  value: unknown,
  errors: string[],
): GeneratedUiElement | undefined => {
  if (!isId(key)) {
    errors.push(`Element key ${quoted(key)}: ${idRule}.`);
    return undefined;
  }
  if (!isObject(value)) {
    errors.push(`${key}: must be an object with a type and props.`);
    return undefined;
  }
  const { type, props = {}, children = [] } = value;
  if (!isComponentName(type)) {
    const named = typeof type === "string" ? ` ${quoted(type)}` : "";
    errors.push(
      `${key}: unknown component${named}. Use ${Object.keys(generatedUiComponents).join(", ")}.`,
    );
    return undefined;
  }
  const definition = definitionOf(type);
  const where = `${key} (${type})`;
  // Events, visibility rules, repeats and watchers of json-render's end here.
  reportUnknownKeys(value, ["type", "props", "children"], where, errors);
  if (!Array.isArray(children) || !children.every((child) => typeof child === "string")) {
    errors.push(`${where}: children must be a list of element keys.`);
    return undefined;
  }
  if (definition.role === "layout" && children.length === 0) {
    errors.push(`${where}: needs at least one child.`);
  }
  if (definition.role !== "layout" && children.length > 0) {
    errors.push(`${where}: can't have children. Only Stack and Row can.`);
  }
  if (!isObject(props)) {
    errors.push(`${where}: props must be an object.`);
    return undefined;
  }
  reportUnknownKeys(props, Object.keys(definition.props), where, errors);
  const checkedProps: Record<string, unknown> = {};
  for (const [name, rule] of Object.entries(definition.props)) {
    const checked = checkProp(props[name], rule, `${where}.${name}`, errors);
    if (checked !== undefined) {
      checkedProps[name] = checked;
    }
  }
  const { min, max, options, other } = checkedProps;
  if (other === true && Array.isArray(options) && options.some(isOtherOption)) {
    errors.push(`${where}.options: "Something else…" is offered by itself. Leave it out.`);
  }
  if (typeof min === "number" && typeof max === "number" && min > max) {
    errors.push(`${where}: min is larger than max.`);
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- any rule broken above is in `errors`, and a layout with errors is never answered
  return { type, props: checkedProps, children } as unknown as GeneratedUiElement;
};

/** Walks from the root, so every element is reached exactly once. Answers the keys in order. */
const checkTree = (
  root: string,
  elements: ReadonlyMap<string, GeneratedUiElement>,
  errors: string[],
): ReadonlyArray<string> => {
  const reached = new Set<string>();
  const above: string[] = [];
  let tooDeep = false;
  const visit = (key: string) => {
    reached.add(key);
    above.push(key);
    tooDeep ||= above.length > generatedUiLimits.depth;
    for (const child of elements.get(key)?.children ?? []) {
      if (!elements.has(child)) {
        errors.push(`${key}: child ${quoted(child)} is not in elements.`);
      } else if (above.includes(child)) {
        errors.push(`${key}: child ${quoted(child)} contains it, which makes a loop.`);
      } else if (reached.has(child)) {
        errors.push(`${key}: child ${quoted(child)} is already used. Use each element once.`);
      } else {
        visit(child);
      }
    }
    above.pop();
  };
  visit(root);
  if (tooDeep) {
    errors.push(`The layout is nested too deeply; the limit is ${generatedUiLimits.depth} levels.`);
  }
  for (const key of elements.keys()) {
    if (!reached.has(key)) {
      errors.push(`${key}: is not reached from the root. Add it to a parent or remove it.`);
    }
  }
  return [...reached];
};

const refused = (errors: ReadonlyArray<string>): GeneratedUiCheck => ({
  ok: false,
  errors:
    errors.length > maxErrors
      ? [...errors.slice(0, maxErrors), `And ${errors.length - maxErrors} more.`]
      : errors,
});

const checkBytes = (json: string): string | undefined => {
  const bytes = utf8Encoder.encode(json).length;
  return bytes > generatedUiLimits.bytes
    ? `The question is ${bytes} bytes; the limit is ${generatedUiLimits.bytes}.`
    : undefined;
};

const checkLayout = (value: JsonObject): GeneratedUiCheck => {
  const errors: string[] = [];
  // `state` ends here: a layout holds no data for expressions to read.
  reportUnknownKeys(value, ["root", "elements"], "The layout", errors);
  const { root, elements } = value;
  if (!isObject(elements)) {
    return refused([...errors, "elements: must be an object of elements by key."]);
  }
  const entries = Object.entries(elements);
  if (entries.length > generatedUiLimits.elements) {
    return refused([
      `The layout has ${entries.length} elements; the limit is ${generatedUiLimits.elements}.`,
    ]);
  }
  const checked = new Map<string, GeneratedUiElement>();
  for (const [key, element] of entries) {
    const result = checkElement(key, element, errors);
    if (result !== undefined) {
      checked.set(key, result);
    }
  }
  if (typeof root !== "string" || !Object.hasOwn(elements, root)) {
    return refused([...errors, "root: must be the key of an element."]);
  }
  // An element left out for its own errors would read as missing or unreached.
  if (checked.size < entries.length) {
    return refused(errors);
  }
  const keys = checkTree(root, checked, errors);
  const spec: GeneratedUiSpec = {
    root,
    elements: Object.fromEntries(
      keys.flatMap((key) => {
        const element = checked.get(key);
        return element === undefined ? [] : [[key, element] as const];
      }),
    ),
  };
  if (errors.length > 0) {
    return refused(errors);
  }
  const questions = generatedUiQuestions(spec);
  if (questions.length === 0) {
    return refused(["Add at least one question, such as a Choice or a TextField."]);
  }
  if (questions.length > generatedUiLimits.questions) {
    return refused([
      `The layout has ${questions.length} questions; the limit is ${generatedUiLimits.questions}.`,
    ]);
  }
  const ids = new Set<string>();
  for (const { props } of questions) {
    if (ids.has(props.id)) {
      errors.push(`The id ${quoted(props.id)} is used by two questions. Give each its own.`);
    }
    ids.add(props.id);
  }
  // Filled-in defaults make a layout larger than what was sent, and this is what is saved.
  const tooLarge = checkBytes(JSON.stringify(spec));
  if (tooLarge !== undefined) {
    errors.push(`${tooLarge} That counts the defaults filled in.`);
  }
  return errors.length > 0 ? refused(errors) : { ok: true, spec };
};

const checkShortcut = (value: JsonObject): GeneratedUiCheck => {
  const errors: string[] = [];
  reportUnknownKeys(value, ["question", "options", "multiple", "other"], "The question", errors);
  const { options, multiple = false } = value;
  const type = options === undefined ? "LongText" : multiple === true ? "MultiChoice" : "Choice";
  const { props: rules } = definitionOf(type);
  const label = checkProp(
    value["question"],
    generatedUiComponents[type].props.label,
    "question",
    errors,
  );
  if (typeof multiple !== "boolean") {
    errors.push("multiple: must be true or false.");
  }
  if (options === undefined && (value["multiple"] !== undefined || value["other"] !== undefined)) {
    errors.push("multiple and other need options.");
  }
  const props: Record<string, unknown> = { id: generatedUiShortcutAnswerId, label };
  for (const name of ["options", "other", "optional"]) {
    const rule = rules[name];
    if (rule !== undefined) {
      props[name] = checkProp(name === "optional" ? undefined : value[name], rule, name, errors);
    }
  }
  return errors.length > 0
    ? refused(errors)
    : checkLayout({ root: "question", elements: { question: { type, props } } });
};

/**
 * Checks what an agent sent, a full layout or a {@link GeneratedUiShortcut},
 * and answers one checked layout: defaults filled in, options as objects,
 * elements in reading order. Checking its own result changes nothing.
 */
export const checkGeneratedUi = (input: unknown): GeneratedUiCheck => {
  let json: string | undefined;
  try {
    json = JSON.stringify(input);
  } catch {
    // Something that is not JSON, such as an object holding itself.
  }
  // Read back, so everything below meets plain data only.
  const value: unknown = json === undefined ? undefined : JSON.parse(json);
  if (json === undefined || !isObject(value)) {
    return refused(["Send the question as a JSON object."]);
  }
  const tooLarge = checkBytes(json);
  if (tooLarge !== undefined) {
    return refused([tooLarge]);
  }
  if (Object.hasOwn(value, "question")) {
    return checkShortcut(value);
  }
  if (Object.hasOwn(value, "root") || Object.hasOwn(value, "elements")) {
    return checkLayout(value);
  }
  return refused(["Send question (with options), or a full layout with root and elements."]);
};

/** The questions of a checked layout, in reading order. */
export const generatedUiQuestions = (spec: GeneratedUiSpec): ReadonlyArray<GeneratedUiQuestion> =>
  Object.values(spec.elements).filter(isQuestion);

/** Raise it when an older app could no longer draw a new layout. */
export const generatedUiVersion = 1;

/** A layout as it is stored. */
export interface SavedGeneratedUi {
  readonly version: typeof generatedUiVersion;
  readonly spec: GeneratedUiSpec;
}

export const saveGeneratedUi = (spec: GeneratedUiSpec): SavedGeneratedUi => ({
  version: generatedUiVersion,
  spec,
});

/** The words of a question that cannot be drawn. */
export interface GeneratedUiPlainWords {
  readonly lines: ReadonlyArray<string>;
  /**
   * Whether nothing a person would need is missing. They must not answer a
   * question they were shown only part of, so one that is not complete can
   * only be skipped.
   */
  readonly complete: boolean;
}

export type GeneratedUiReading =
  | { readonly status: "ready"; readonly spec: GeneratedUiSpec }
  | {
      readonly status: "plain";
      /** `newer`: another version of the app saved it. `broken`: it no longer passes the checks. */
      readonly reason: "newer" | "broken";
      readonly words: GeneratedUiPlainWords;
    };

// Far past what this version saves (`generatedUiLimits.bytes`), so only
// something never checked can be cut short.
const maxPlainCharacters = 65_536;
const maxPlainParts = 10_000;
const maxPlainDepth = 24;

/** Keys that only tie a question's parts together, or count its versions. */
const tyingKeys = new Set(["id", "root", "children", "version", "versionNumber"]);

/** Whether leaving out what this version knows by this key loses nothing. */
const isKnownSetting = (key: string | undefined, value: string | boolean): boolean => {
  switch (key) {
    case "type":
      return isComponentName(value);
    case "kind":
      return isPreviewKind(value) && value !== "image";
    case "other":
    case "optional":
      return typeof value === "boolean";
    default:
      return false;
  }
};

/** Keys whose text names something for the app, and is no word for a person. */
const nameKeys = new Set(["type", "kind", "fileId"]);

/**
 * Every word and number in a saved question, in order, whatever its shape.
 * A newer version may put them under keys this one has never heard of, so
 * all count but the few known names. `newer` says such a version saved it:
 * anything left out may then matter, so the words are not complete.
 */
export const generatedUiPlainWords = (value: unknown, newer = false): GeneratedUiPlainWords => {
  const lines: string[] = [];
  let characters = 0;
  let parts = 0;
  let complete = true;
  let full = false;
  const stop = () => {
    full = true;
    complete = false;
  };
  const add = (words: string) => {
    // Counted as it came: cleaning a text without end would take as long.
    characters += words.length;
    if (characters > maxPlainCharacters) {
      stop();
      return;
    }
    const line = cleanGeneratedUiText(words, true);
    if (hasVisibleText(line)) {
      lines.push(line);
    }
  };
  /** `key` is the one this part, or the list it is in, is held under. */
  const read = (part: unknown, key: string | undefined, depth: number) => {
    parts += 1;
    if (parts > maxPlainParts || depth > maxPlainDepth) {
      stop();
    } else if (Array.isArray(part)) {
      for (const item of part) {
        if (full) {
          return;
        }
        read(item, isObject(item) ? undefined : key, depth + 1);
      }
    } else if (isObject(part)) {
      for (const [name, held] of Object.entries(part)) {
        if (full) {
          return;
        }
        read(held, name, depth + 1);
      }
    } else if (key !== undefined && tyingKeys.has(key)) {
      return;
    } else if (typeof part === "number") {
      add(key === undefined ? String(part) : `${key}: ${part}`);
    } else if (typeof part === "string" && !(key !== undefined && nameKeys.has(key))) {
      add(part);
    } else if (typeof part === "string" || typeof part === "boolean") {
      complete &&= !newer || isKnownSetting(key, part);
    }
  };
  read(value, undefined, 0);
  return { lines, complete };
};

/** Reads a stored question. Never throws: what it cannot draw, it answers as plain words. */
export const readSavedGeneratedUi = (saved: unknown): GeneratedUiReading => {
  if (isObject(saved) && saved["version"] === generatedUiVersion) {
    const check = checkGeneratedUi(saved["spec"]);
    if (check.ok) {
      return { status: "ready", spec: check.spec };
    }
  }
  const version = isObject(saved) ? saved["version"] : undefined;
  const newer = typeof version === "number" && version > generatedUiVersion;
  return {
    status: "plain",
    reason: newer ? "newer" : "broken",
    words: generatedUiPlainWords(saved, newer),
  };
};
