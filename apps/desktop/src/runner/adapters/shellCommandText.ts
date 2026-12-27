import { statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/**
 * Reads just enough shell syntax to tell which folder a path in a command is
 * relative to, and which text is only data. It is a best effort for permission
 * checks, not a shell parser: it never sees what a script or variable expands to.
 * Where it can't tell whether a `cd` took effect, it reports every possible folder.
 */

export interface ShellWord {
  readonly value: string;
  readonly quoted: boolean;
}

/** One simple command, or the body of a heredoc. */
export interface ShellCommandPart {
  readonly text: string;
  readonly words: ReadonlyArray<ShellWord>;
  /** The folders that relative paths in `text` may start from. */
  readonly baseDirs: ReadonlyArray<string>;
  /**
   * `command` is run by the shell. A heredoc body is `input` to another program,
   * or `file` text being saved, whose relative paths are not the shell's.
   */
  readonly kind: "command" | "input" | "file";
}

export const expandShellPathVars = (candidate: string, pwdDir: string): string => {
  const home = homedir();
  let expanded = candidate;
  if (expanded === "~") {
    expanded = home;
  } else if (expanded.startsWith("~/") || expanded.startsWith("~\\")) {
    expanded = path.join(home, expanded.slice(2));
  }
  if (expanded.includes("$")) {
    expanded = expanded
      .replace(/\$\{HOME\}/g, () => home)
      .replace(/\$HOME(?=$|[\\/])/g, () => home)
      .replace(/\$\{PWD\}/g, () => pwdDir)
      .replace(/\$PWD(?=$|[\\/])/g, () => pwdDir);
  }
  return expanded;
};

interface Heredoc {
  readonly tag: string;
  readonly owner: number;
}

interface Statement {
  readonly text: string;
  readonly words: ReadonlyArray<ShellWord>;
  /** What ended it: an operator, a newline, or a backtick; "" at the end. */
  readonly end: string;
  /** Bodies read after this statement's line, with the statement they feed. */
  readonly bodies: ReadonlyArray<{ readonly body: string; readonly owner: number }>;
}

/** Splits a script into simple commands, honoring quotes, comments, and heredocs. */
const readStatements = (script: string): ReadonlyArray<Statement> => {
  const statements: Array<Statement> = [];
  let words: Array<ShellWord> = [];
  let word: { value: string; quoted: boolean } | null = null;
  let text = "";
  let heredocs: Array<Heredoc> = [];
  let index = 0;

  const endWord = () => {
    if (word !== null) {
      words.push(word);
      word = null;
    }
  };
  const addToWord = (value: string, quoted: boolean) => {
    word = { value: (word?.value ?? "") + value, quoted: quoted || (word?.quoted ?? false) };
  };
  const readBodies = () => {
    const bodies = heredocs.map(({ tag, owner }) => {
      const start = index;
      while (index < script.length) {
        const lineEnd = script.indexOf("\n", index);
        const end = lineEnd === -1 ? script.length : lineEnd;
        const line = script.slice(index, end);
        const bodyEnd = index;
        index = Math.min(end + 1, script.length);
        if (line.trim() === tag) {
          return { owner, body: script.slice(start, bodyEnd) };
        }
      }
      return { owner, body: script.slice(start) };
    });
    heredocs = [];
    return bodies;
  };
  const endStatement = (end: string) => {
    endWord();
    const bodies = end === "\n" || end === "" ? readBodies() : [];
    statements.push({ text, words, end, bodies });
    words = [];
    text = "";
  };

  while (index < script.length) {
    const ch = script[index]!;
    if (ch === "\\") {
      const escaped = script[index + 1] ?? "";
      text += ch + escaped;
      if (escaped !== "\n") {
        addToWord(escaped, false);
      }
      index += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      let end = index + 1;
      let value = "";
      while (end < script.length && script[end] !== ch) {
        if (ch === '"' && script[end] === "\\") {
          end += 1;
        }
        value += script[end] ?? "";
        end += 1;
      }
      text += script.slice(index, end + 1);
      addToWord(value, true);
      index = end + 1;
      continue;
    }
    if (ch === "#" && word === null) {
      const lineEnd = script.indexOf("\n", index);
      index = lineEnd === -1 ? script.length : lineEnd;
      continue;
    }
    const heredoc =
      ch === "<" && script[index + 1] === "<" && script[index + 2] !== "<"
        ? /^<<-?[^\S\n]*(?:"([^"\n]+)"|'([^'\n]+)'|\\?([\w.-]+))/.exec(
            script.slice(index, index + 200),
          )
        : null;
    if (heredoc !== null) {
      endWord();
      heredocs.push({
        tag: heredoc[1] ?? heredoc[2] ?? heredoc[3] ?? "",
        owner: statements.length,
      });
      text += " ";
      index += heredoc[0].length;
      continue;
    }
    if (ch === "<" || ch === ">") {
      endWord();
      const redirect = /^[<>]+[&|]?/.exec(script.slice(index, index + 5))![0];
      words.push({ value: redirect, quoted: false });
      text += redirect;
      index += redirect.length;
      continue;
    }
    if (ch === "&" && script[index + 1] === ">") {
      endWord();
      text += ch;
      index += 1;
      continue;
    }
    if (/[;&|()`\n]/.test(ch)) {
      const operator = /^(?:&&|\|\||;;|\|&)/.exec(script.slice(index, index + 2))?.[0] ?? ch;
      index += operator.length;
      endStatement(operator);
      continue;
    }
    text += ch;
    if (/\s/.test(ch)) {
      endWord();
    } else {
      addToWord(ch, false);
    }
    index += 1;
  }
  endStatement("");
  return statements;
};

const commandPrefixes: ReadonlySet<string> = new Set(
  "{ } ! then do else elif if while until time builtin command exec sudo env nohup".split(" "),
);

/** A statement's words from its program's name on. */
const programWords = (words: ReadonlyArray<ShellWord>): ReadonlyArray<ShellWord> => {
  const start = words.findIndex(
    ({ value, quoted }) => !(commandPrefixes.has(value) || (!quoted && /^\w+=/.test(value))),
  );
  return start === -1 ? [] : words.slice(start);
};

/** The program a simple command runs, without its folder; "" for none. */
export const programName = (words: ReadonlyArray<ShellWord>): string =>
  path.basename(programWords(words)[0]?.value ?? "");

const isShell = (name: string): boolean => /^(?:ba|z|da)?sh$/.test(name);

const isExistingDirectory = (dir: string): boolean =>
  statSync(dir, { throwIfNoEntry: false })?.isDirectory() ?? false;

const heredocKind = (pipeline: ReadonlyArray<Statement>): ShellCommandPart["kind"] => {
  const programs = pipeline.map(({ words }) => ({ name: programName(words), words }));
  if (programs.some(({ name }) => isShell(name))) {
    return "command";
  }
  const values = programs.flatMap(({ words }) => words.map(({ value }) => value));
  const savesText =
    programs.every(({ name }) => name === "cat" || name === "tee") &&
    (values.includes(">") || values.includes(">>") || values.includes("tee"));
  const appliesPatch =
    /^(?:patch|apply_patch)$/.test(programs[0]?.name ?? "") ||
    (programs[0]?.name === "git" && values.includes("apply"));
  // A saved shell script most likely runs next, from this folder.
  const isShellScript = values.some((value) => value.endsWith(".sh"));
  return (savesText && !isShellScript) || appliesPatch ? "file" : "input";
};

const either = (left: ReadonlyArray<string>, right: ReadonlyArray<string>): ReadonlyArray<string> =>
  Array.from(new Set([...left, ...right]));

/** Commands whose failure we rule out; a `cd` is judged by its folder instead. */
const alwaysSucceeds = (program: ReadonlyArray<ShellWord>): boolean => {
  const name = path.basename(program[0]?.value ?? "");
  return (
    /^(?:|:|true|echo|export|cd|pushd|popd)$/.test(name) ||
    (name === "mkdir" && program.some(({ value }) => /^-\w*p/.test(value)))
  );
};

const leavesScript = (statement: Statement | undefined): boolean =>
  statement !== undefined && /^(?:exit|return)$/.test(programName(statement.words));

const maxParts = 2_000;
const maxBaseDirs = 8;
const maxNestedShells = 4;

/**
 * Splits a command into parts, following `cd`. Returns `null` for one too long
 * or too tangled to follow.
 */
export const splitShellCommand = (
  command: string,
  startDir: string,
): ReadonlyArray<ShellCommandPart> | null => {
  const parts: Array<ShellCommandPart> = [];
  const existing = new Map<string, boolean>();
  const created = new Set<string>();
  const exists = (dir: string): boolean => {
    const known = existing.get(dir) ?? isExistingDirectory(dir);
    existing.set(dir, known);
    return known || created.has(dir);
  };

  const visit = (script: string, startDirs: ReadonlyArray<string>, depth: number): boolean => {
    const statements = readStatements(script);
    if (depth > maxNestedShells || parts.length + statements.length > maxParts) {
      return false;
    }
    let dirs = startDirs;
    let previousDirs = startDirs;
    // Every folder in the current `a && b` list, in case a `cd` failed or ran elsewhere.
    let visited = startDirs;
    const pushed: Array<ReadonlyArray<string>> = [];
    let isCertain = true;
    // Whether something earlier in the list could fail, so that a later `cd` never runs.
    let mayStop = false;
    let sawBlock = false;
    const outer: Array<{
      readonly dirs: ReadonlyArray<string>;
      readonly visited: ReadonlyArray<string>;
      readonly isCertain: boolean;
    }> = [];

    for (const [position, { text, words, end, bodies }] of statements.entries()) {
      const program = programWords(words);
      const name = programName(words);
      sawBlock ||= words.some(
        ({ value, quoted }) => !quoted && /^(?:if|while|until|for|case|function|\{)$/.test(value),
      );

      const scriptAt = isShell(name)
        ? program.findIndex(({ value }) => /^-\w*c$/.test(value)) + 1
        : 0;
      const nested = scriptAt > 0 ? program[scriptAt] : undefined;
      if (nested !== undefined) {
        if (!visit(nested.value, dirs, depth + 1)) {
          return false;
        }
        const rest = program.filter((word) => word !== nested);
        parts.push({
          text: rest.map(({ value }) => value).join(" "),
          words: rest,
          baseDirs: dirs,
          kind: "command",
        });
      } else {
        parts.push({ text, words, baseDirs: dirs, kind: "command" });
      }

      mayStop ||= !alwaysSucceeds(program);
      if (name === "mkdir") {
        for (const { value } of program.slice(1)) {
          for (const dir of dirs) {
            created.add(path.resolve(dir, expandShellPathVars(value, dir)));
          }
        }
      }
      if (name === "cd" || name === "pushd" || name === "popd") {
        const target = program.slice(1).find(({ value }) => !/^(?:-[LPe@]+|--)$/.test(value));
        const folder =
          target === undefined || /^(?:\d*[<>]|\d$)/.test(target.value) ? null : target.value;
        const before = dirs;
        isCertain &&= !mayStop;
        if (name === "popd") {
          dirs = pushed.pop() ?? before;
        } else if (folder === "-") {
          dirs = previousDirs;
        } else if (folder === null && name === "pushd") {
          // Swaps with the last pushed folder.
          dirs = pushed.pop() ?? before;
          pushed.push(before);
        } else {
          const moved = before.map((dir) => ({ dir, to: expandShellPathVars(folder ?? "~", dir) }));
          // `$(...)` or another variable: it could be anywhere, so assume nothing.
          const isKnown =
            !/[$`]/.test(moved[0]?.to ?? "") && !(end === "(" && text.trimEnd().endsWith("$"));
          dirs = isKnown ? moved.map(({ dir, to }) => path.resolve(dir, to)) : before;
          isCertain &&= dirs.every(exists);
          if (name === "pushd") {
            pushed.push(before);
          }
        }
        if (sawBlock) {
          dirs = either(before, dirs);
        }
        previousDirs = isCertain ? before : either(previousDirs, before);
        visited = either(visited, dirs);
      }

      const continuesLine =
        end === "\n" &&
        words.length === 0 &&
        /^(?:&&|\|\||\||\|&)$/.test(statements[position - 1]?.end ?? "");
      if (end === "(") {
        outer.push({ dirs, visited, isCertain });
        visited = dirs;
        isCertain = true;
        mayStop = false;
      } else if (end === ")") {
        ({ dirs, visited, isCertain } = outer.pop() ?? { dirs, visited, isCertain: false });
        mayStop = true;
      } else if (continuesLine) {
        // `a &&` with `b` on the next line is still one list.
      } else if (end === "||" && leavesScript(statements[position + 1])) {
        // `cd folder || exit`: whatever follows only runs in the new folder.
        isCertain = true;
        mayStop = false;
        visited = dirs;
      } else if (end === "||" || end.startsWith("|") || end === "&" || end === "`") {
        dirs = either(visited, dirs);
        isCertain = false;
      } else if (end !== "&&") {
        if (!isCertain) {
          dirs = either(visited, dirs);
        }
        visited = dirs;
        isCertain = true;
        mayStop = false;
      }

      for (const { body, owner } of bodies) {
        const lineEnd = statements.findIndex(
          (statement, at) => at >= owner && !statement.end.startsWith("|"),
        );
        const kind = heredocKind(statements.slice(owner, Math.min(lineEnd, position) + 1));
        if (kind === "command") {
          if (!visit(body, dirs, depth + 1)) {
            return false;
          }
        } else {
          parts.push({ text: body, words: [], baseDirs: dirs, kind });
        }
      }
      if (dirs.length > maxBaseDirs || parts.length > maxParts) {
        return false;
      }
    }
    return true;
  };

  // Arithmetic holds no paths, and its `/` is a division.
  const script = command.replace(/\$\(\([^()\n]*\)\)/g, "0");
  return visit(script, [startDir], 0) ? parts : null;
};

const maxBraceExpansions = 64;
/** Longer than any path macOS or Linux accepts. */
const maxPathLength = 4_096;
/** Marks of JSON or code rather than a list of folders. */
const notFolderList = /["'`\s:]/;

/**
 * Expands `{a,b}` the way a shell does. Past a limit, a list without folders
 * becomes `*`, which matches at least as much; `null` means it can't be checked.
 */
export const expandShellBraces = (word: string): ReadonlyArray<string> | null => {
  if (word.length > maxPathLength) {
    return notFolderList.test(word) ? [] : null;
  }
  const pending = [word.replace(/\{-?\w+\.\.[-\w.]+\}/g, "*")];
  const expanded: Array<string> = [];
  while (pending.length > 0) {
    if (pending.length + expanded.length > maxBraceExpansions) {
      const simplified = word.replace(/\{[^{}/]*\}/g, "*");
      return /\{[^{}]*\//.test(simplified) && !notFolderList.test(simplified) ? null : [simplified];
    }
    const next = pending.pop()!;
    const group = /\{([^{},]*(?:,[^{},]*)+)\}/.exec(next);
    if (group === null) {
      expanded.push(next);
      continue;
    }
    for (const option of group[1]!.split(",")) {
      pending.push(next.slice(0, group.index) + option + next.slice(group.index + group[0].length));
    }
  }
  return expanded;
};

/** Whether one folder name in a wildcard pattern can match `segment`. */
export const shellPatternMatches = (pattern: string, segment: string): boolean => {
  const wanted = Array.from(pattern.replace(/\[[!^]?\]?(?:\[:\w+:\]|[^\]])*\]/g, "?"));
  const actual = Array.from(segment);
  let at = 0;
  let star = -1;
  let starAt = 0;
  let index = 0;
  while (index < actual.length) {
    if (wanted[at] === "*") {
      star = at;
      starAt = index;
      at += 1;
    } else if (wanted[at] === "?" || wanted[at] === actual[index]) {
      at += 1;
      index += 1;
    } else if (star !== -1) {
      at = star + 1;
      starAt += 1;
      index = starAt;
    } else {
      return false;
    }
  }
  return wanted.slice(at).every((ch) => ch === "*");
};
