import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import {
  type DocAgentUndoCounts,
  docAgentRunWords,
  docAgentUndoWords,
} from "../src/docAgentRunWords.ts";
import { EditDocWithAgentRequest, SpaceList, zekeEditSpaceDocTool } from "../src/index.ts";

const nothing = { added: 0, changed: 0, moved: 0, removed: 0, renamed: false };
const noUndo: DocAgentUndoCounts = {
  restored: 0,
  removed: 0,
  edited: 0,
  tied: 0,
  onlyCopy: 0,
  stillThere: 0,
  title: null,
};

describe("What a Space's doc says of an agent's run", () => {
  it("names the person, the agent and how much changed", () => {
    expect(docAgentRunWords("Maya Chen", "Claude Code", { ...nothing, changed: 2, added: 1 })).toBe(
      "Maya changed 3 things with Claude Code",
    );
    expect(docAgentRunWords("Maya", "Codex", { ...nothing, renamed: true })).toBe(
      "Maya changed 1 thing with Codex",
    );
    expect(docAgentRunWords(null, "Codex", { ...nothing, removed: 1_200 })).toBe(
      "Someone changed 1,200 things with Codex",
    );
  });

  it.each<[string, Partial<DocAgentUndoCounts>, ReadonlyArray<string>, boolean]>([
    [
      "2 changes undone. 1 kept, because Jonah edited it.",
      { restored: 1, removed: 1, edited: 1 },
      ["Jonah Park"],
      false,
    ],
    [
      "1 change undone. 2 kept, because you edited them.",
      { title: "restored", edited: 2 },
      ["you"],
      false,
    ],
    ["3 changes undone.", { restored: 3 }, [], false],
    [
      "No changes undone. 2 kept, because Jonah and Priya edited them.",
      { edited: 2 },
      ["Jonah", "Priya"],
      false,
    ],
    [
      "No changes undone. 4 kept, because Jonah, Priya and 1 other edited them.",
      { edited: 4 },
      ["Jonah", "Priya", "Ana"],
      false,
    ],
    ["No changes undone. 1 kept, because it was edited since.", { edited: 1 }, [], true],
    ["No changes undone. 2 kept, because they were edited since.", { edited: 2 }, ["Jonah"], true],
    ["No changes undone. 1 kept, because it was edited since.", { title: "kept" }, [], false],
    [
      "1 change undone. 2 kept, because of what Jonah edited.",
      { restored: 1, edited: 1, tied: 1 },
      ["Jonah"],
      false,
    ],
    ["No changes undone. 1 kept, because of other edits since.", { stillThere: 1 }, [], false],
    ["Nothing was left to undo.", {}, [], false],
  ])("%s", (line, undone, editors, isEditorUnknown) => {
    expect(docAgentUndoWords({ ...noUndo, ...undone }, editors, isEditorUnknown)).toBe(line);
  });
});

describe("The contracts of an agent's edit", () => {
  const request = {
    callId: "3b0c1f8e-6d0a-4c1e-9f57-0d7a2f1c9b10",
    runKey: "run-1",
    agent: "Claude Code",
    spaceId: "5d2e3f9a-8f2c-4e3a-8a79-2f9c4b3e1d21",
    ops: [{ op: "insert_blocks", after: null, markdown: "Hello" }],
    seen: { title: null, blocks: [{ id: "a.1", mark: "x" }] },
  };
  const isRequest = (changed: object) =>
    Schema.is(EditDocWithAgentRequest)({ ...request, ...changed });

  it("takes well-formed operations of an agent with a name to show, and no others", () => {
    expect(isRequest({})).toBe(true);
    const allWrong = [
      { callId: "1" },
      { runKey: "" },
      { runKey: "run\u0000" },
      { runKey: "run\n1" },
      { runKey: "run\uD800" },
      { runKey: "r".repeat(201) },
      { agent: "Claude\nCode" },
      { agent: " " },
      { spaceId: undefined },
      { spaceId: "engineering" },
      { ops: [] },
      { ops: Array.from({ length: 201 }, () => request.ops[0]) },
      { ops: [{ op: "replace_body", body: {} }] },
      { ops: [{ op: "delete_blocks", blocks: [] }] },
      { seen: { title: null } },
    ];
    expect(allWrong.filter(isRequest)).toEqual([]);
  });

  it("offers agents the same operations, and only for docs", () => {
    expect(zekeEditSpaceDocTool.inputSchema).toMatchObject({ required: ["doc", "ops"] });
    expect(zekeEditSpaceDocTool.description).toContain("whiteboards can't be changed here");
  });

  it("reads a list of Spaces from a server that does not know agents' edits", () => {
    const list = { _tag: "SpaceList", spaces: [] } as const;
    expect(Schema.decodeUnknownSync(SpaceList)(list).agentDocEditsSupported).toBeUndefined();
  });
});
