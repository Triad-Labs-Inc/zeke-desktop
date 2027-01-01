import { describe, expect, it } from "vitest";
import { readCommandLine, writeCommandLine } from "../src/localServerCommandLine.ts";

const wordsOf = (line: string, home?: string) => {
  const read = readCommandLine(line, home);
  return read.ok ? [read.command, ...read.args] : read.refusal;
};

describe("a command line", () => {
  it("is taken apart as a shell would, without one", () => {
    expect(wordsOf(`node ./tools/tokens.mjs --name "Design tokens" --mark 'a "b"'`)).toEqual([
      "node",
      "./tools/tokens.mjs",
      "--name",
      "Design tokens",
      "--mark",
      'a "b"',
    ]);
    expect(wordsOf(String.raw`C:\Tools\serve.exe --at My\ files ""`)).toEqual([
      String.raw`C:\Tools\serve.exe`,
      "--at",
      "My files",
      "",
    ]);
    expect(wordsOf("npx -y \\\n  tokens@1.2.0")).toEqual(["npx", "-y", "tokens@1.2.0"]);
    expect(wordsOf("~/bin/serve --in ~ a~b", "/home/ada")).toEqual([
      "/home/ada/bin/serve",
      "--in",
      "/home/ada",
      "a~b",
    ]);
  });

  it("is refused for what only a shell would do", () => {
    expect(wordsOf("serve | tee log")).toEqual({ reason: "shell_syntax", text: "|" });
    expect(wordsOf("cd here && serve")).toEqual({ reason: "shell_syntax", text: "&&" });
    expect(wordsOf('serve "$(whoami)"')).toEqual({ reason: "shell_syntax", text: "$(" });
    expect(wordsOf('serve --key "${API_KEY}"')).toEqual({
      reason: "shell_variable",
      name: "API_KEY",
    });
    expect(wordsOf("serve 'unfinished")).toEqual({ reason: "open_quote" });
    expect(wordsOf("  ")).toEqual({ reason: "no_command" });
  });

  it("never gives back a value that stands before the command", () => {
    const refusal = wordsOf("API_KEY=hunter2 serve");
    expect(refusal).toEqual({ reason: "environment_value", name: "API_KEY" });
  });

  it("is written so that it reads back the same", () => {
    const words = ["./my tool", "", "it's", "a\\b", "~", "$HOME", "x;y", '"', "--in=~/x", "\\\\"];
    expect(wordsOf(writeCommandLine(words), "/home/ada")).toEqual(words);
  });
});
