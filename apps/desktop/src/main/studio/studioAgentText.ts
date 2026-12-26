/**
 * Cleaning for words another agent, or a person in another thread, wrote, before
 * an agent reads them (`studioMailFormat.ts`, `studioThreadReading.ts`).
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
