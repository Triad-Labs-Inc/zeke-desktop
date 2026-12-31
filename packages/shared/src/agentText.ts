/**
 * Cleaning for words another agent or a person wrote, before an agent reads them: in Studio, and
 * outside agents through the server.
 */

/** The tags prompts are built from; no such text may open or close one. */
const promptTagNames = [
  "[a-z]+_instructions",
  "thread_messages?",
  "from_person",
  "person_said",
  "closed_questions",
  "threads_under_this_one",
  "whiteboard_\\w+",
  "named_in_message",
  "system-reminder",
  "function_results",
  "tool_result",
].join("|");
const promptTag = new RegExp(`<(?=[\\s/]*(?:${promptTagNames})\\b)`, "giu");

/**
 * Text without what could pass for something else to its reader. Invisible
 * characters beside ASCII go first, or one inside a tag's name would hide the
 * tag from us and not from a model; those that shape other scripts and emoji
 * stay. So do all words, code and line breaks.
 */
export const cleanAgentText = (raw: string): string =>
  raw
    .replace(/\r\n?/g, "\n")
    .replace(/[\p{Cc}\u2028\u2029]/gu, (ch) => (ch === "\n" || ch === "\t" ? ch : ""))
    // Tag characters and direction overrides show the person nothing, or something else.
    .replace(/[\u{E0000}-\u{E007F}\u202A-\u202E\u2066-\u2069]/gu, "")
    .replace(/(?<=[\x20-\x7e\n]|^)\p{Cf}+|\p{Cf}+(?=[\x20-\x7e\n]|$)/gu, "")
    .replace(promptTag, "<\u2060")
    .toWellFormed();

/** In characters. */
const maxLabelLength = 200;

/** A title or name on one line, as harmless to its reader as any text ({@link cleanAgentText}). */
export const cleanThreadLabel = (raw: string, fallback: string): string =>
  cleanAgentText(raw).replace(/\s+/gu, " ").trim().slice(0, maxLabelLength).toWellFormed() ||
  fallback;

/** Text on several lines, cut to `length` characters. */
export const cleanText = (raw: string, length: number): string => {
  const letters = Array.from(cleanAgentText(raw));
  return letters.length <= length
    ? letters.join("")
    : `${letters.slice(0, length).join("").trimEnd()}…`;
};

/** `value` as an answer holds it, with every word in it cleaned: the keys are ours, but for a table's. */
export const cleanStrings = <A>(value: A): A => {
  const clean = (each: unknown): unknown => {
    if (typeof each === "string") return cleanAgentText(each);
    if (Array.isArray(each)) return each.map(clean);
    if (typeof each !== "object" || each === null) return each;
    return Object.fromEntries(
      Object.entries(each).map(([key, inside]) => [cleanAgentText(key), clean(inside)]),
    );
  };
  // Each string stays a string, so it is what it was.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above
  return clean(value) as A;
};
