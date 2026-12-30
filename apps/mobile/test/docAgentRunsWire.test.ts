import {
  docAgentRunPath,
  DocAgentRunDetail,
  DocAgentRunList,
  docAgentRunsPath,
  docAgentRunUndoPath,
} from "@zeke/shared";
import { Option, Schema } from "effect";
import { describe, expect, expectTypeOf, it } from "vitest";
import { apiPaths } from "../src/lib/apiClient.ts";
import { readDocAgentRunDetail, readDocAgentRunList } from "../src/lib/docAgentRunsWire.ts";
import type { DocAgentRunDetailShown } from "@zeke/shared/docAgentRunsView";
import { runDetail, runId, runMark, undoneButOne } from "./docAgentRunSamples.ts";

/** The phone's own reader against the server's schema, which the phone can't bundle. */

const detailOf = Schema.decodeUnknownOption(DocAgentRunDetail);
const isDetail = (body: unknown) => Option.isSome(detailOf(body));
const listOf = Schema.decodeUnknownOption(DocAgentRunList);

const wireRun = (undone: unknown = null) => ({
  ...runDetail().run,
  _tag: "DocAgentRun",
  runKey: null,
  undone,
});
const wireDetail = (undone?: unknown) => ({
  _tag: "DocAgentRunDetail",
  run: wireRun(undone),
  marks: [{ ...runMark, wasKind: "paragraph" }],
});
const wireUndone = { ...undoneButOne, noun: "paragraph", by: null };

describe("what agents changed, off the wire", () => {
  it("has the server's paths and types", () => {
    expect(apiPaths.docAgentRuns("w", "d")).toBe(docAgentRunsPath("w", "d"));
    expect(apiPaths.docAgentRun("w", "d", "r")).toBe(docAgentRunPath("w", "d", "r"));
    expect(apiPaths.docAgentRunUndo("w", "d", "r")).toBe(docAgentRunUndoPath("w", "d", "r"));
    expectTypeOf<typeof DocAgentRunDetail.Encoded>().toExtend<DocAgentRunDetailShown>();
  });

  it("reads what the server sends", () => {
    for (const undone of [null, wireUndone]) {
      const body = wireDetail(undone);
      expect(isDetail(body)).toBe(true);
      const read = readDocAgentRunDetail(body);
      expect(read?.run).toEqual({
        ...runDetail().run,
        undone: undone === null ? null : undoneButOne,
      });
      expect(read?.marks).toEqual([runMark]);
    }
    const list = { _tag: "DocAgentRunList", runs: [wireRun(), wireRun(wireUndone)] };
    expect(Option.isSome(listOf(list))).toBe(true);
    expect(readDocAgentRunList(list)?.runs.map(({ id }) => id)).toEqual([runId, runId]);
  });

  it("reads what an agent changed on a whiteboard, and what was deleted since", () => {
    const summary = {
      kind: "whiteboard",
      added: { sticky: 1, item: 2 },
      moved: {},
      changed: { arrow: 1 },
      deleted: {},
      renamed: false,
    };
    const undone = { ...wireUndone, edited: 2, gone: 1 };
    const body = { ...wireDetail(undone), run: { ...wireRun(undone), summary } };
    expect(isDetail(body)).toBe(true);
    const run = readDocAgentRunDetail(body)?.run;
    expect(run?.summary).toEqual(summary);
    expect(run?.undone).toEqual({ ...undoneButOne, edited: 2, gone: 1 });
    for (const bad of [
      { ...body.run, summary: { ...summary, added: { sticky: -1 } } },
      { ...body.run, summary: { ...summary, moved: null } },
      { ...body.run, undone: { ...undone, gone: "one" } },
    ]) {
      expect(isDetail({ ...body, run: bad })).toBe(false);
      expect(readDocAgentRunDetail({ ...body, run: bad })).toBeUndefined();
    }
  });

  it("takes nothing the server's schema would not", () => {
    const detail = wireDetail();
    const [mark] = detail.marks;
    for (const bad of [
      null,
      { ...detail, _tag: "DocAgentRunList" },
      { ...detail, run: { ...detail.run, id: "7" } },
      { ...detail, run: { ...detail.run, changedAt: "yesterday" } },
      { ...detail, run: { ...detail.run, person: { name: "Maya" } } },
      { ...detail, run: { ...detail.run, summary: { ...detail.run.summary, added: -1 } } },
      { ...detail, run: { ...detail.run, summary: { ...detail.run.summary, noun: "song" } } },
      { ...detail, run: { ...detail.run, undone: { ...wireUndone, title: "lost" } } },
      { ...detail, marks: [{ ...mark, kind: "burnt" }] },
      { ...detail, marks: [{ ...mark, above: null }] },
    ]) {
      expect(isDetail(bad)).toBe(false);
      expect(readDocAgentRunDetail(bad)).toBeUndefined();
    }
  });
});
