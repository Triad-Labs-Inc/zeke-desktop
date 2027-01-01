import { type LocalCommandRefusal, readCommandLine } from "@zeke/shared/localServerCommandLine";
import {
  isPackageRunner,
  isRefusedEnvironmentName,
  readCommand,
} from "@zeke/shared/localServerRules";
import type { LocalServerDifference, LocalValue } from "../../localServersIpc.ts";
import { dayWords } from "./connectedAgentWords.ts";
import { timeWords } from "./connectionActivityWords.ts";
import { withHiddenShown } from "./shownText.ts";

/** The words of Settings › Connections about programs on this computer. */

const listFormat = new Intl.ListFormat("en", { type: "conjunction" });

export interface RefusalWords {
  /** The field that has to change. */
  readonly at: "command" | "folder" | "values";
  readonly title: string;
  /** The way out, or why there is none. */
  readonly detail: string;
}

const pinnedExample = (program: string): string => {
  switch (program) {
    case "docker":
    case "podman":
    case "nerdctl":
      return "Name it with its digest, such as tool@sha256:…";
    case "uv":
    case "uvx":
    case "pipx":
      return "Add its exact version, such as tool==1.2.3.";
    default:
      return "Add its exact version, such as tool@1.2.3.";
  }
};

/** Why a variable never reaches a tool, and what to do about it. */
const refusedNameDetail = (name: string): string =>
  mayBeSignIn.test(name)
    ? "It’s a sign-in of GitHub or an agent, which Zeke never passes on. If the tool takes a token under another name, use that."
    : "It can change which programs run. Leave it out.";
const mayBeSignIn = /^(?:GITHUB|GH|COPILOT|ANTHROPIC|CLAUDE|CODEX)_/iu;

/** Why Zeke won't start a command, and what to do about it. */
export const refusalWords = (refusal: LocalCommandRefusal): RefusalWords => {
  const { at, title, detail } = plainRefusalWords(refusal);
  return { at, title: withHiddenShown(title), detail: withHiddenShown(detail) };
};

/** With parts of the command in them, as they were pasted. */
const plainRefusalWords = (refusal: LocalCommandRefusal): RefusalWords => {
  switch (refusal.reason) {
    case "no_command":
      return {
        at: "command",
        title: "There is no command yet",
        detail: "Paste it from the tool’s help page.",
      };
    case "open_quote":
      return {
        at: "command",
        title: "A quote is opened but never closed",
        detail: "Add the quote mark that is missing.",
      };
    case "shell_syntax":
      return {
        at: "command",
        title: `“${refusal.text}” only works in a terminal`,
        detail:
          "Zeke starts one program and nothing around it. Save the line as a script, and run that.",
      };
    case "shell_variable":
      return {
        at: "command",
        title: `Zeke doesn’t fill in $${refusal.name}`,
        detail: `Take it out of the command. If the tool reads it by itself, add ${refusal.name} under “Values it needs”.`,
      };
    case "shell":
      return isPackageRunner(refusal.program)
        ? {
            at: "command",
            title: `${refusal.program} would hand a line of text to a shell`,
            detail: "Name the package and its own options instead.",
          }
        : {
            at: "command",
            title: `Zeke starts ${refusal.program} only with a script file`,
            detail: `Save what it should run as a file, and write that file right after ${refusal.program}.`,
          };
    case "inline_code":
      return {
        at: "command",
        title: `${refusal.program} would run code written in the command`,
        detail: "Save the code as a file, and run that file.",
      };
    case "wrapper":
      return {
        at: "command",
        title: `${refusal.program} only starts another program`,
        detail: "Begin the command with that program instead.",
      };
    case "unpinned_package":
      return {
        at: "command",
        title: `${refusal.package} has no fixed version`,
        detail: `It downloads whatever is newest, so you can’t check it first. ${pinnedExample(refusal.program)}`,
      };
    case "unreadable":
      return {
        at: "command",
        title:
          refusal.argument === null
            ? "Zeke can’t tell what this would run"
            : `Zeke can’t tell what “${refusal.argument}” would do`,
        detail:
          refusal.argument === null
            ? "It has to be checked first. Start the tool’s own file instead."
            : "It has to be checked first. Leave that out, or start the tool’s own file instead.",
      };
    case "environment_name":
      return {
        at: "values",
        title: `${refusal.name} can’t be passed on`,
        detail: refusedNameDetail(refusal.name),
      };
    case "environment_value":
      return {
        at: "command",
        title: `The value of ${refusal.name} is written in the command`,
        detail: `Take it out, and add ${refusal.name} under “Values it needs”.`,
      };
    case "folder_not_absolute":
      return {
        at: "folder",
        title: "This isn’t the whole path of a folder",
        detail: "Choose the folder, or begin its path with / or ~.",
      };
    case "folder_missing":
      return {
        at: "folder",
        title: "This folder isn’t there",
        detail: "It was moved or deleted. Choose another one.",
      };
    case "command_missing":
      return {
        at: "command",
        title: `Zeke can’t find ${refusal.program}`,
        detail: "Install it, or put its full path in the command.",
      };
    case "file_unreadable":
      return {
        at: "command",
        title: `Zeke can’t read ${refusal.path}`,
        detail: "Check that it is there, and that you may open it.",
      };
  }
  return refusal satisfies never;
};

/** What can be said about a command before main looks at any file. */
export const refusalOfCommand = (commandLine: string): LocalCommandRefusal | null => {
  const read = readCommandLine(commandLine);
  if (!read.ok) {
    return read.refusal;
  }
  const command = readCommand(read.command, read.args);
  return command.ok ? null : command.refusal;
};

/** Why a name can't be added to the values a tool needs; `null` when it can. */
export const nameProblem = (name: string, names: ReadonlyArray<string>): string | null => {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u.test(name)) {
    return name.includes("=")
      ? "Write only the name here. The value has its own place."
      : "A name has only letters, numbers and _.";
  }
  if (isRefusedEnvironmentName(name)) {
    return `${name} can’t be passed on. ${refusedNameDetail(name)}`;
  }
  return names.includes(name) ? `${name} is already in the list.` : null;
};

/** About sign-ins that only come from the variables Zeke was started with, and aren't set there. */
export const unkeptWords = (names: ReadonlyArray<string>): string =>
  `Zeke doesn’t keep ${listFormat.format(names)}. Set ${names.length === 1 ? "it" : "them"} in the environment Zeke starts with, then open Zeke again.`;

export const valueWords = ({ name, source, mayKeep }: LocalValue): string => {
  switch (source) {
    case "kept":
      return "Saved on this computer";
    case "found":
      return mayKeep
        ? "Found on this computer"
        : "Found in the environment Zeke started with. Zeke doesn’t keep it.";
    case "missing":
      return mayKeep
        ? "Not set on this computer. The tool may not start without it."
        : `Not set. ${unkeptWords([name])}`;
  }
  return source satisfies never;
};

export const differenceTitles: Readonly<Record<LocalServerDifference["what"], string>> = {
  program: "Program",
  interpreter: "Started by",
  script: "Script",
  options: "Options",
  folder: "Folder",
  values: "Values",
};

const isSameDay = (one: Date, other: Date) => one.toDateString() === other.toDateString();

/** "today at 10:51", or the day. */
export const momentWords = (at: string, now: number): string =>
  isSameDay(new Date(at), new Date(now)) ? `today at ${timeWords(at)}` : `on ${dayWords(at, now)}`;

/** "edited today, 10:49", or the day. */
export const editedWords = (at: string, now: number): string =>
  isSameDay(new Date(at), new Date(now))
    ? `edited today, ${timeWords(at)}`
    : `edited on ${dayWords(at, now)}`;

/** "Checkout only", "Checkout and Website"; `null` is every project. */
export const projectsWords = (names: ReadonlyArray<string> | null): string =>
  names === null
    ? "Every project, and threads without one"
    : names.length === 0
      ? "None. Agents can’t use it until you choose one."
      : names.length === 1
        ? `${names[0] ?? ""} only`
        : listFormat.format(names);
