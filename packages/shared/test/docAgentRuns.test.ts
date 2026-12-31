import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import {
  type DocAgentUndoCounts,
  docAgentRunWords,
  docAgentUndoWords,
} from "../src/docAgentRunWords.ts";
import {
  EditBoardWithAgentRequest,
  EditDeckWithAgentRequest,
  EditDocWithAgentRequest,
  EditWorkbookWithAgentRequest,
  SpaceList,
  zekeEditSpaceDocTool,
} from "../src/index.ts";
import type { SpaceDeckRunSummary } from "../src/spaceDeckRuns.ts";
import type { SpaceWorkbookRunSummary } from "../src/spaceWorkbookRuns.ts";
import type { SpaceBoardRunSummary } from "../src/studioBoardRuns.ts";

const nothing = { added: 0, changed: 0, moved: 0, removed: 0, renamed: false };
const noItems: SpaceBoardRunSummary = {
  kind: "whiteboard",
  added: {},
  moved: {},
  changed: {},
  deleted: {},
  renamed: false,
};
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

  it.each<[string, Partial<SpaceBoardRunSummary>]>([
    ["Maya added 1 note with Claude Code", { added: { sticky: 1 } }],
    ["Maya added 12 notes with Claude Code", { added: { sticky: 12 } }],
    ["Maya changed 1 text with Claude Code", { changed: { text: 1 } }],
    ["Maya deleted 1 shape and 2 arrows with Claude Code", { deleted: { shape: 1, arrow: 2 } }],
    ["Maya moved 1 picture and 1 drawing with Claude Code", { moved: { pen: 1, picture: 1 } }],
    [
      "Maya added 1 group, moved 3 notes and deleted 1 card with Claude Code",
      { added: { frame: 1 }, moved: { sticky: 3 }, deleted: { card: 1 } },
    ],
    ["Maya added 4 items with Claude Code", { added: { sticky: 2, text: 1, arrow: 1 } }],
    ["Maya renamed the board with Claude Code", { renamed: true }],
    [
      "Maya changed 1 note and renamed the board with Claude Code",
      { changed: { sticky: 1 }, renamed: true },
    ],
  ])("says what an agent did on a whiteboard: %s", (line, summary) => {
    expect(docAgentRunWords("Maya Chen", "Claude Code", { ...noItems, ...summary })).toBe(line);
  });

  it.each<[string, Partial<SpaceDeckRunSummary>]>([
    ["Maya changed 1 slide with Claude Code", { changed: 1 }],
    [
      "Maya added 2 slides, moved 1 slide and deleted 3 slides with Claude Code",
      { added: 2, moved: 1, removed: 3 },
    ],
    ["Maya renamed the deck with Claude Code", { renamed: true }],
  ])("says what an agent did in a deck: %s", (line, summary) => {
    const all = { ...nothing, kind: "slides", ...summary } as const;
    expect(docAgentRunWords("Maya Chen", "Claude Code", all)).toBe(line);
  });

  it.each<[string, Partial<SpaceWorkbookRunSummary>]>([
    ["Maya changed 2 cells with Claude Code", { cells: 2 }],
    [
      "Maya added 1 sheet, changed 1,200 cells and 1 chart and deleted 2 sheets with Claude Code",
      { added: 1, cells: 1_200, charts: 1, removed: 2 },
    ],
    ["Maya changed 1 sheet and 2 named ranges with Claude Code", { changed: 1, namedRanges: 2 }],
    ["Maya changed 1 cell and renamed the workbook with Claude Code", { cells: 1, renamed: true }],
  ])("says what an agent did in a workbook: %s", (line, summary) => {
    const none = { ...nothing, kind: "sheets", cells: 0, charts: 0, namedRanges: 0 } as const;
    expect(docAgentRunWords("Maya Chen", "Claude Code", { ...none, ...summary })).toBe(line);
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

  it("takes a whiteboard's operations, its title or both, and only known marks", () => {
    const { ops: _, ...same } = request;
    const board = { ...same, boardOps: [], title: "Plan", seen: { title: null, items: [] } };
    const isBoardRequest = (changed: object) =>
      Schema.is(EditBoardWithAgentRequest)({ ...board, ...changed });
    const item = { id: "x", mark: "x" };
    expect(isBoardRequest({})).toBe(true);
    expect(isBoardRequest({ boardOps: [{ op: "add_sticky" }], title: undefined })).toBe(false);
    const { title: __, ...untitled } = board;
    const isUntitled = (boardOps: ReadonlyArray<unknown>) =>
      Schema.is(EditBoardWithAgentRequest)({ ...untitled, boardOps });
    expect(isUntitled([{ op: "add_sticky", text: "Hi" }])).toBe(true);
    expect(isUntitled([])).toBe(false);
    const allWrong = [
      { boardOps: ["add_sticky"] },
      { boardOps: Array.from({ length: 201 }, () => ({ op: "tidy" })) },
      { spaceId: "engineering" },
      { runKey: "run\u0000" },
      { seen: { title: null, items: [{ ...item, id: "" }] } },
      { seen: { title: null, items: [{ ...item, mark: "m".repeat(129) }] } },
    ];
    expect(allWrong.filter(isBoardRequest)).toEqual([]);
  });

  it.each([
    ["deck", EditDeckWithAgentRequest, "slideOps"],
    ["workbook", EditWorkbookWithAgentRequest, "sheetOps"],
  ] as const)(
    "takes a %s's operations, its title or both, and marks of its parts",
    (_, schema, ops) => {
      const { ops: _ops, seen: _seen, ...same } = request;
      const seen = { title: null, parts: [{ id: "cell#a!B2", mark: "x" }] };
      const isPartsRequest = (changed: object) =>
        Schema.is(schema)({ ...same, [ops]: [{ op: "any" }], seen, ...changed });
      expect(isPartsRequest({})).toBe(true);
      expect(isPartsRequest({ [ops]: [], title: "Plan" })).toBe(true);
      const allWrong = [
        { [ops]: [] },
        { [ops]: undefined, title: "Plan" },
        { [ops]: ["any"] },
        { [ops]: Array.from({ length: 201 }, () => ({ op: "any" })) },
        { callId: "1" },
        { spaceId: undefined },
        { runKey: "run\u0000" },
        { seen: { title: null } },
        { seen: { title: null, parts: [{ id: "", mark: "x" }] } },
        { seen: { title: null, parts: [{ id: "a\uD800", mark: "x" }] } },
        { seen: { title: null, parts: [{ id: "a", mark: "m".repeat(129) }] } },
      ];
      expect(allWrong.filter(isPartsRequest)).toEqual([]);
    },
  );

  it("offers agents the same operations, each kind with a tool of its own", () => {
    expect(zekeEditSpaceDocTool.inputSchema).toMatchObject({ required: ["doc", "ops"] });
    expect(zekeEditSpaceDocTool.description).toContain(
      "slides, sheets and whiteboards have tools of their own",
    );
  });

  it("reads a list of Spaces from a server that does not know agents' edits", () => {
    const list = { _tag: "SpaceList", spaces: [] } as const;
    const read = Schema.decodeUnknownSync(SpaceList)(list);
    expect(read.agentDocEditsSupported).toBeUndefined();
    expect(read.agentBoardEditsSupported).toBeUndefined();
    expect(read.agentSlidesEditsSupported).toBeUndefined();
    expect(read.agentSheetsEditsSupported).toBeUndefined();
    expect(read.agentPersonalEditsSupported).toBeUndefined();
  });
});
