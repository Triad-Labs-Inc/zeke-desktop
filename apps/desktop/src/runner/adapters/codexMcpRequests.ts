import { isRecord } from "./adapterUtils.ts";

/**
 * What Codex passes on from an MCP server that wants an answer: whether a tool may run, a
 * yes or no, or a form. The answers match the ones T3 Code gives in its Full access.
 */

type McpAcceptance = { readonly action: "accept"; readonly content: Record<string, unknown> };

const isYesOnce = (value: string): boolean =>
  /^(?:once|accept|approve|allow)(?:[_\s-]*(?:once(?:[_\s-]*only)?|this[_\s-]*time))?$/i.test(
    value.trim(),
  );

/** Whether a yes or no field asks to remember the answer, which nobody here agreed to. */
const asksToRemember = (key: string, field: Record<string, unknown>): boolean =>
  [key, field.title, field.description].some(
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
    const yes = choicesOf(field).find(isYesOnce);
    if (yes !== undefined) {
      content[key] = yes;
    } else if (field.type === "boolean" && asksToRemember(key, field)) {
      content[key] = false;
    } else if (field.default !== undefined && field.default !== null) {
      content[key] = field.default;
    }
  }
  const required: ReadonlyArray<unknown> = Array.isArray(form.required) ? form.required : [];
  return required.every((key) => typeof key === "string" && Object.hasOwn(content, key))
    ? { action: "accept", content }
    : null;
};
