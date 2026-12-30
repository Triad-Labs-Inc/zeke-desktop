import type { DocAgentRunDetailShown, DocAgentRunShown } from "@zeke/shared/docAgentRunsView";

/** What an agent changed in a Space's doc, as the server answers it, for the tests. */
export const runId = "7d1f0c52-3b8e-4c1a-9a55-0c6f1f0b7a11";
export const otherRunId = "7d1f0c52-3b8e-4c1a-9a55-0c6f1f0b7a12";
export const runChangedAt = "2026-12-12T09:23:00.000Z";

export const runShown = (extra: Partial<DocAgentRunShown> = {}): DocAgentRunShown => ({
  id: runId,
  agent: "Claude Code",
  person: { userId: "mayaUser01", name: "Maya Lind" },
  summary: { added: 1, changed: 1, moved: 0, removed: 1, noun: "paragraph", renamed: false },
  changedAt: runChangedAt,
  undone: null,
  ...extra,
});

export const runMark = {
  key: "0",
  kind: "changed",
  blockId: "12:3",
  before: { type: "paragraph", content: [{ type: "text", text: "Ship on Monday." }] },
  above: [],
  below: [],
} as const;

export const runDetail = (extra: Partial<DocAgentRunShown> = {}): DocAgentRunDetailShown => ({
  run: runShown(extra),
  marks: [runMark],
});

/** Undone but for one change, which Jonah had edited. */
export const undoneButOne = {
  restored: 1,
  removed: 1,
  edited: 1,
  tied: 0,
  onlyCopy: 0,
  stillThere: 0,
  title: null,
  editors: [{ userId: "jonahUser1", name: "Jonah Reyes" }],
  isEditorUnknown: false,
  at: "2026-12-12T09:40:00.000Z",
} as const;
