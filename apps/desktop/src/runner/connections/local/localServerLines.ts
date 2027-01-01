import { localServerLimits } from "@zeke/shared/localServerRules";
import { homedir } from "node:os";

/**
 * What a local server writes, kept within bounds: one that writes without end must not fill
 * the memory of the runner or of main.
 */

export const localServerOutputLimits = {
  windowMillis: 10_000,
  maxLinesPerWindow: 4_000,
  maxBytesPerWindow: 64 * 1024 * 1024,
  /** Of what it says while it starts. */
  maxStartingWordsBytes: 64 * 1024,
} as const;

const newline = 0x0a;

/** Cuts output into lines. Answers `false` once it broke a limit, and is of no use after. */
export const makeLineReader = (options: {
  readonly onLine: (line: string) => void;
  readonly now: () => number;
}) => {
  let parts: Array<Buffer> = [];
  let partBytes = 0;
  let windowStart = options.now();
  let windowBytes = 0;
  let windowLines = 0;

  return (chunk: Buffer): boolean => {
    const now = options.now();
    if (now - windowStart >= localServerOutputLimits.windowMillis) {
      windowStart = now;
      windowBytes = 0;
      windowLines = 0;
    }
    windowBytes += chunk.length;
    if (windowBytes > localServerOutputLimits.maxBytesPerWindow) return false;
    let from = 0;
    while (from < chunk.length) {
      const end = chunk.indexOf(newline, from);
      const part = chunk.subarray(from, end < 0 ? chunk.length : end);
      partBytes += part.length;
      if (partBytes > localServerLimits.maxMessageBytes) return false;
      parts.push(part);
      if (end < 0) return true;
      windowLines += 1;
      if (windowLines > localServerOutputLimits.maxLinesPerWindow) return false;
      const line = Buffer.concat(parts, partBytes).toString("utf8").trim();
      parts = [];
      partBytes = 0;
      from = end + 1;
      // Many servers log to where their messages go, some of them objects. Those are nobody's.
      if (line.startsWith("{") && line.includes('"jsonrpc"')) options.onLine(line);
    }
    return true;
  };
};

/** Stands for what was taken out until the end, so that no later step cuts into it. */
const mark = "\ue000";

const secretShapes = [
  // A word that stands for a secret, and what follows it, whole when it is quoted.
  /\b([\w-]*(?:key|token|secret|password|passwd|authorization|cookie)[\w-]*["']?\s*[:=]\s*)(?:(?:bearer|basic)\s+)?(?:"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|\S+)/giu,
  /\b((?:bearer|basic)\s+)\S+/giu,
  /(:\/\/)[^\s/@]+(?=@)/gu,
];

/** Without colours and what else isn't text: a secret with one inside would not be known. */
const plain = (text: string): string =>
  text
    // oxlint-disable-next-line no-control-regex -- terminals' own codes are what is looked for
    .replace(/\u001b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?)/gu, "")
    .replace(/[^\P{Cc}\r\n\t]|\p{Cf}|\ue000/gu, "");

const escaped = (text: string): string => text.replace(/[$()*+./?[\\\]^{|}]/gu, String.raw`\$&`);

/** Enough to choose from, and short enough that no pattern takes long over it. */
const maxLineLength = 600;

/**
 * The last thing a server said before it ended without ever working, short enough to show.
 * The values it was given are taken out in every form they are likely to be printed in, and
 * so is whatever looks like a secret: it may have read others from a file.
 */
export const redactStartFailure = (
  words: string,
  values: ReadonlyArray<string>,
  home = homedir(),
): string | null => {
  const said = plain(words);
  // The system writes half a letter as `\ufffd`, as this does.
  const whole = values.map((value) => value.toWellFormed());
  const given = [...whole, ...whole.map(plain)]
    .flatMap((value) => [value, value.trim(), ...value.split(/\r?\n/u)])
    .flatMap((value) => [value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value)])
    .filter((value) => value.trim() !== "");
  // Only what was said: all of many long values would be too much for one pattern.
  const known = Array.from(new Set(given))
    .filter((value) => said.includes(value))
    .toSorted((left, right) => right.length - left.length);
  // All in one go: a short value could be found in what another left behind.
  const text =
    known.length === 0 ? said : said.replace(new RegExp(known.map(escaped).join("|"), "gu"), mark);
  const lines = text
    .split(/[\r\n]+/u)
    .map((line) => line.trim())
    // A stack's lines say nothing to a person.
    .filter((line) => line !== "" && !line.startsWith("at ") && !line.startsWith("Node.js v"));
  const told = lines.findLast((line) => /error|fail|missing|required|not found/iu.test(line));
  let line = told ?? lines.at(-1);
  if (line === undefined) return null;
  // Not within a word: half a secret no longer looks like one.
  if (line.length > maxLineLength) line = line.slice(0, maxLineLength).replace(/\S*$/u, "");
  for (const shape of secretShapes) line = line.replace(shape, `$1${mark}`);
  line = line.replace(/[\w+/=-]{24,}/gu, (found) =>
    // Words joined by hyphens, slashes or underscores are names and paths, not secrets.
    /^[a-z]*(?:[-/_][a-z]*)*$/iu.test(found) ? found : mark,
  );
  if (home.length > 1) line = line.replaceAll(home, "~");
  return line.replaceAll(mark, "[hidden]").slice(0, localServerLimits.maxFailureDetailLength);
};
