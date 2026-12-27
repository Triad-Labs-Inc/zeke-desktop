import { isRecord } from "./adapterUtils.ts";

/**
 * What Codex passes on from an MCP server that wants an answer: whether a tool may run, a
 * yes or no, or a form. Zeke says yes once and never agrees to remember it.
 */

type McpAcceptance = { readonly action: "accept"; readonly content: Record<string, unknown> };

const isYesOnce = (value: string): boolean =>
  /^(?:once|accept|approve|allow)(?:[_\s-]*(?:once(?:[_\s-]*only)?|this[_\s-]*time))?$/i.test(
    value.trim(),
  );

const isNo = (value: string): boolean => /^(?:no|deny|decline|reject|cancel|block)\b/i.test(value);

/** Whether any of these texts is about a lasting yes, which nobody here agreed to. */
const isLasting = (...texts: ReadonlyArray<unknown>): boolean =>
  texts.some(
    (text) =>
      typeof text === "string" && /session|always|permanent|forever|persist|remember/i.test(text),
  );

const choicesOf = (field: Record<string, unknown>): ReadonlyArray<string> => {
  const choices: ReadonlyArray<unknown> = Array.isArray(field.oneOf)
    ? field.oneOf.map((option: unknown) => (isRecord(option) ? option.const : undefined))
    : Array.isArray(field.enum)
      ? field.enum
      : [];
  return choices.filter((choice) => typeof choice === "string");
};

/**
 * A yes to the server, for this one time, or `null` when only the person has the answer: a
 * page to open, or a required field without a default.
 */
export const acceptMcpRequest = (params: Record<string, unknown>): McpAcceptance | null => {
  if (params.mode === "url") {
    return null;
  }
  const form = isRecord(params.requestedSchema) ? params.requestedSchema : {};
  const fields = isRecord(form.properties) ? form.properties : {};
  const content: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(fields)) {
    if (!isRecord(field)) {
      continue;
    }
    const choices = choicesOf(field);
    // `once` or `allow` is only a yes beside a no: `once` or `daily` is about something else.
    const yes = choices.some(isNo) ? choices.find(isYesOnce) : undefined;
    if (yes !== undefined) {
      content[key] = yes;
    } else if (isLasting(key, field.title, field.description, field.default)) {
      if (field.type === "boolean") {
        content[key] = false;
      }
    } else if (field.default !== undefined && field.default !== null) {
      content[key] = field.default;
    }
  }
  const required: ReadonlyArray<unknown> = Array.isArray(form.required) ? form.required : [];
  return required.every((key) => typeof key === "string" && Object.hasOwn(content, key))
    ? { action: "accept", content }
    : null;
};
