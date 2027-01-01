import type { LocalServerRefusal } from "./localServerRules.ts";

/**
 * A local server's command as one line of text, the way a tool's help page shows it.
 *
 * Zeke starts a program without a shell. So what a shell would do something with is refused
 * here, never passed on as it is: `server $TOKEN` would run, but not as anyone meant it.
 */

export type CommandLineProblem =
  | { readonly reason: "no_command" }
  | { readonly reason: "open_quote" }
  /** Something only a shell carries out, such as a pipe. */
  | { readonly reason: "shell_syntax"; readonly text: string }
  /** A shell would put a value in its place. */
  | { readonly reason: "shell_variable"; readonly name: string };

/** Why a command someone typed can't be used. */
export type LocalCommandRefusal = CommandLineProblem | LocalServerRefusal;

export type ReadCommandLine =
  | { readonly ok: true; readonly command: string; readonly args: ReadonlyArray<string> }
  | { readonly ok: false; readonly refusal: LocalCommandRefusal };

const shellSyntax = /^(?:&&|\|\||>>|<<|[|&;<>()`])/u;
const variable = /^\$(?:\{?([A-Za-z_][A-Za-z0-9_]*)|\()/u;
const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=/u;

const refuse = (refusal: LocalCommandRefusal): ReadCommandLine => ({ ok: false, refusal });

/**
 * Takes the line apart into the program and its arguments. A backslash stands for itself, as in
 * a Windows path, unless a space, a quote or another backslash follows. `home` takes the place
 * of a `~` that begins a word.
 */
export const readCommandLine = (line: string, home?: string): ReadCommandLine => {
  const words: Array<string> = [];
  let word: string | undefined;
  let quote: "'" | '"' | undefined;
  for (let index = 0; index < line.length; index += 1) {
    const char = line.charAt(index);
    const next = line.charAt(index + 1);
    if (quote === "'") {
      if (char === "'") quote = undefined;
      else word = (word ?? "") + char;
      continue;
    }
    const rest = line.slice(index);
    const named = variable.exec(rest);
    if (named !== null) {
      return refuse(
        named[1] === undefined
          ? { reason: "shell_syntax", text: "$(" }
          : { reason: "shell_variable", name: named[1] },
      );
    }
    if (quote === '"') {
      if (char === '"') quote = undefined;
      else if (char === "`") return refuse({ reason: "shell_syntax", text: "`" });
      else if (char === "\\" && (next === '"' || next === "\\")) {
        word = (word ?? "") + next;
        index += 1;
      } else word = (word ?? "") + char;
      continue;
    }
    if (char === "\\" && (next === "\n" || rest.startsWith("\\\r\n"))) {
      // How a help page breaks a long command.
      index += next === "\n" ? 1 : 2;
      continue;
    }
    if (/\s/u.test(char)) {
      if (word !== undefined) words.push(word);
      word = undefined;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      word ??= "";
      continue;
    }
    if (char === "\\" && next !== "" && /[\s'"\\]/u.test(next)) {
      word = (word ?? "") + next;
      index += 1;
      continue;
    }
    const syntax = shellSyntax.exec(rest)?.[0];
    if (syntax !== undefined) return refuse({ reason: "shell_syntax", text: syntax });
    const isHome = char === "~" && word === undefined && /^~(?:[/\\\s]|$)/u.test(rest);
    word = (word ?? "") + (isHome && home !== undefined ? home : char);
  }
  if (quote !== undefined) return refuse({ reason: "open_quote" });
  if (word !== undefined) words.push(word);
  const [command = "", ...args] = words;
  const [, name] = assignment.exec(command) ?? [];
  if (name !== undefined) return refuse({ reason: "environment_value", name });
  return command === "" ? refuse({ reason: "no_command" }) : { ok: true, command, args };
};

const isPlain = /^[\w@%+=:,./-][\w@%+=:,./~-]*$/u;

/** The line that `readCommandLine` reads back as the same words. */
export const writeCommandLine = (words: ReadonlyArray<string>): string =>
  words
    .map((word) => (isPlain.test(word) ? word : `'${word.replaceAll("'", String.raw`'\''`)}'`))
    .join(" ");
