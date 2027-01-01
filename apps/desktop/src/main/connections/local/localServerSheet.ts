import {
  type LocalServerFacts,
  type LocalServerFile,
  shownArguments,
  shownText,
} from "@zeke/shared/localServerRules";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { LocalServerDifference, LocalServerSheet } from "../../../localServersIpc.ts";

/** What a local server runs, as text for the person to read before they say yes. */

/** `~/projects` for a folder of theirs. */
export const shownPath = (file: string, home = homedir()): string =>
  shownText(
    home !== "" && (file === home || file.startsWith(home + path.sep))
      ? `~${file.slice(home.length)}`
      : file,
  );

/** What someone may type for a folder, as a full path; one that isn't stays as it is. */
export const typedPath = (text: string, home = homedir()): string => {
  const typed = text.trim();
  const isHome = typed === "~" || typed.startsWith("~/") || typed.startsWith("~\\");
  return isHome ? path.join(home, typed.slice(1)) : typed;
};

const filesOf = ({ files }: LocalServerFacts, role: LocalServerFile["role"]) =>
  files.filter((file) => file.role === role);

/** With where a link leads, as that is what runs. */
const shownFile = (file: LocalServerFile): string => {
  const [found, real] = [shownPath(file.path), shownPath(file.realPath)];
  return found === real ? found : `${found} → ${real}`;
};

export const sheetOf = (facts: LocalServerFacts): LocalServerSheet => {
  const [script] = filesOf(facts, "script");
  const [first, ...rest] = facts.args;
  // Behind an option it stays there too, where the order says what the option is for.
  const isFirst = first !== undefined && script?.path === path.resolve(facts.folder, first);
  return {
    program: filesOf(facts, "program").map(shownFile).join("\n"),
    interpreters: filesOf(facts, "interpreter").map(shownFile),
    scripts: filesOf(facts, "script").map(shownFile),
    packages: facts.packages.map(({ name, version }) => shownText(`${name} ${version}`)),
    options: shownArguments(isFirst ? rest : facts.args),
    folder: shownPath(facts.folder),
  };
};

const writtenAt = async (file: LocalServerFile): Promise<string | null> => {
  try {
    return (await stat(file.realPath)).mtime.toISOString();
  } catch {
    return null;
  }
};

const namesIn = ({ environmentNames }: LocalServerFacts) => environmentNames.toSorted().join(", ");

/** Only the lines that are not the same any more. */
export const differencesOf = async (
  before: LocalServerFacts,
  now: LocalServerFacts,
): Promise<ReadonlyArray<LocalServerDifference>> => {
  const [old, current] = [sheetOf(before), sheetOf(now)];
  const lines: Array<LocalServerDifference> = [];
  const text = (what: LocalServerDifference["what"], was: string, is: string) => {
    if (was !== is) lines.push({ what, before: was, now: is, editedAt: null });
  };
  for (const role of ["program", "interpreter", "script"] as const) {
    const [was, is] = [filesOf(before, role), filesOf(now, role)];
    text(role, was.map(shownFile).join("\n"), is.map(shownFile).join("\n"));
    for (const file of is) {
      const same = was.find((one) => one.path === file.path && one.realPath === file.realPath);
      if (same !== undefined && same.sha256 !== file.sha256) {
        // Which of them, where there are several.
        const at = is.length === 1 ? "" : shownPath(file.path);
        lines.push({ what: role, before: at, now: at, editedAt: await writtenAt(file) });
      }
    }
  }
  text("options", old.options, current.options);
  text("folder", old.folder, current.folder);
  text("values", namesIn(before), namesIn(now));
  return lines;
};
