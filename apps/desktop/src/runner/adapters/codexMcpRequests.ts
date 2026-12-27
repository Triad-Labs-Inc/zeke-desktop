import { isRecord } from "./adapterUtils.ts";

/**
 * What Codex passes on from an MCP server that wants an answer: whether a tool may run, a
 * yes or no, or a form. Zeke says yes once and never agrees to remember it.
 */

type McpAcceptance = { readonly action: "accept"; readonly content: Record<string, unknown> };

interface Choice {
  readonly value: string;
  /** What the person would read for it, when that differs from the value. */
  readonly label: unknown;
}

const yesWords = "accept|approve|allow";
const onceWords = "once(?:[_\\s-]*only)?|(?:just[_\\s-]*)?this[_\\s-]*time";
const isYes = (value: string): boolean => new RegExp(`^(?:${yesWords})$`, "i").test(value.trim());
const saysOnce = (value: string): boolean =>
  new RegExp(`^(?:(?:${yesWords})[_\\s-]*)?(?:${onceWords})$`, "i").test(value.trim());
const isOnce = ({ value, label }: Choice): boolean =>
  saysOnce(value) || (isYes(value) && typeof label === "string" && saysOnce(label));
const isNo = (value: string): boolean => /^(?:no|deny|decline|reject|cancel|block)\b/i.test(value);

/** Whether any of these texts is about a lasting yes, which nobody here agreed to. */
const isLasting = (...texts: ReadonlyArray<unknown>): boolean =>
  texts.some(
    (text) =>
      typeof text === "string" && /session|always|permanent|forever|persist|remember/i.test(text),
  );

/** As `isLasting` for a whole sentence, which may well be about a session or remembering. */
const asksForLastingYes = (message: unknown): boolean =>
  typeof message === "string" &&
  /\b(?:always|permanently|forever|for (?:this|the)(?: \w+)? session|remember (?:this|my))\b/i.test(
    message,
  );

const choicesOf = (field: Record<string, unknown>): ReadonlyArray<Choice> => {
  if (Array.isArray(field.oneOf)) {
    return field.oneOf.flatMap((option: unknown) =>
      isRecord(option) && typeof option.const === "string"
        ? [{ value: option.const, label: option.title }]
        : [],
    );
  }
  const names: ReadonlyArray<unknown> = Array.isArray(field.enumNames) ? field.enumNames : [];
  return Array.isArray(field.enum)
    ? field.enum.flatMap((value: unknown, index) =>
        typeof value === "string" ? [{ value, label: names[index] }] : [],
      )
    : [];
};

/**
 * A yes to the server, for this one time, or `null` when only the person has the answer: a
 * page to open, a yes that would last, or a required field without a default.
 */
export const acceptMcpRequest = (params: Record<string, unknown>): McpAcceptance | null => {
  if (params.mode === "url") {
    return null;
  }
  // Codex takes a yes to its own question about a tool as one for this call only.
  const isAboutOneCall =
    isRecord(params["_meta"]) && params["_meta"].codex_approval_kind === "mcp_tool_call";
  const isLastingRequest = !isAboutOneCall && asksForLastingYes(params.message);
  const form = isRecord(params.requestedSchema) ? params.requestedSchema : {};
  const fields = isRecord(form.properties) ? form.properties : {};
  const content: Record<string, unknown> = {};
  let saidOnce = false;
  for (const [key, field] of Object.entries(fields)) {
    if (!isRecord(field)) {
      continue;
    }
    const choices = choicesOf(field);
    const isLastingField = isLasting(key, field.title, field.description);
    // `once` or `allow` is only a yes beside a no: `once` or `daily` is about something else.
    const yes = choices.some(({ value }) => isNo(value))
      ? choices.find(
          ({ value, label }) =>
            !isLasting(label) &&
            (isOnce({ value, label }) || (isYes(value) && !isLastingField && !isLastingRequest)),
        )
      : undefined;
    const defaultLabel = choices.find(({ value }) => value === field.default)?.label;
    if (yes !== undefined) {
      content[key] = yes.value;
      saidOnce ||= isOnce(yes);
    } else if (isLastingField || isLasting(field.default, defaultLabel)) {
      if (field.type === "boolean") {
        content[key] = false;
      }
    } else if (field.default !== undefined && field.default !== null) {
      content[key] = field.default;
    }
  }
  if (isLastingRequest && !saidOnce) {
    return null;
  }
  const required: ReadonlyArray<unknown> = Array.isArray(form.required) ? form.required : [];
  return required.every((key) => typeof key === "string" && Object.hasOwn(content, key))
    ? { action: "accept", content }
    : null;
};
