import { mkdirSync } from "node:fs";
import path from "node:path";
import { afterEach, assert, describe, it } from "vitest";
import {
  expandShellBraces,
  shellPatternMatches,
  splitShellCommand,
} from "../src/runner/adapters/shellCommandText.ts";
import { cleanupTempDirs, makeTempDir } from "./studioRunnerTestHelpers.ts";

afterEach(cleanupTempDirs);

const kindOf = (command: string) =>
  splitShellCommand(command, "/")?.find(({ text }) => text.includes("body"))?.kind;

describe("Shell command text", () => {
  it("knows which folders the last command may run in", () => {
    const start = makeTempDir("zeke-shell-text-");
    mkdirSync(path.join(start, "a", "b"), { recursive: true });
    const foldersAtEnd = (command: string) =>
      splitShellCommand(`${command}\nlast`, start)
        ?.findLast(({ words }) => words[0]?.value === "last")
        ?.baseDirs.map((dir) => path.relative(start, dir))
        .toSorted();
    const cases: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
      ["cd a", ["a"]],
      ["cd a && cd b", ["a/b"]],
      ["cd a; cd ..", [""]],
      ["cd a; cd -", [""]],
      ["(cd a && ls)", [""]],
      ["pushd a && popd", [""]],
      ["mkdir new; cd new", ["new"]],
      ["mkdir -p new && cd new", ["new"]],
      ["false && cd a || exit 1", ["a"]],
      ["cd missing || exit 1", ["missing"]],
      // Only text, or run by another shell.
      ["echo 'x; cd a'", [""]],
      ["ls # ; cd a", [""]],
      ["bash -c 'cd a'", [""]],
      ["cat > f <<'E-F'\ncd a\nE-F", [""]],
      // It may not have moved, so both.
      ["cd missing", ["", "missing"]],
      ["false && cd a", ["", "a"]],
      ["false &&\ncd a", ["", "a"]],
      ["(false) && cd a", ["", "a"]],
      ["cd missing && (ls; ls)", ["", "missing"]],
      ["cd a; false && cd b; cd -", ["", "a"]],
      ["cd a | cat", ["", "a"]],
      ["cd a && ls &", ["", "a"]],
      ["if x; then cd a; fi", ["", "a"]],
    ];
    for (const [command, folders] of cases) {
      assert.deepStrictEqual(foldersAtEnd(command), folders, command);
    }
  });

  it("tells saved file text from a program's input and a nested script", () => {
    assert.strictEqual(kindOf("cat > a.ts <<'E'\nbody\nE"), "file");
    assert.strictEqual(kindOf("cat <<E | tee a.ts\nbody\nE"), "file");
    assert.strictEqual(kindOf("python3 <<E\nbody\nE"), "input");
    assert.strictEqual(kindOf("cat > a.sh <<E\nbody\nE"), "input");
    assert.strictEqual(kindOf("cat <<E | bash\nbody\nE"), "command");
  });

  it("expands braces and wildcards without stalling on long text", () => {
    assert.deepStrictEqual(expandShellBraces("{a,b}/c")?.toSorted(), ["a/c", "b/c"]);
    assert.deepStrictEqual(expandShellBraces("x{1..9}"), ["x*"]);
    assert.isTrue(shellPatternMatches("l[a-z]b*y", "library"));
    assert.isFalse(shellPatternMatches("l?", "library"));

    const started = performance.now();
    expandShellBraces(`{"d":[${"1,".repeat(100_000)}1],"x":{"a":1}}`);
    shellPatternMatches(`${"*?".repeat(30)}z`, "a".repeat(200));
    splitShellCommand(`node -e "${"a=1;".repeat(50_000)}"`, "/");
    assert.isBelow(performance.now() - started, 1_000);
  });
});
