// @vitest-environment jsdom
import { docAgentRunLine, type DocAgentRunDetailShown } from "@zeke/shared/docAgentRunsView";
import { docAgentUndoWaitsWords } from "@zeke/shared/docAgentRunWords";
import { docSyncCloseCodes } from "@zeke/shared/docSyncProtocol";
import { describe, expect, it } from "vitest";
import { encodeBoardMessage, readNativeToBoard } from "../src/lib/boardBridge.ts";
import {
  docId,
  phoneOf,
  rendered,
  type Role,
  roomOf,
  setUpBoardPage,
  sticky,
} from "./boardPhoneHarness.ts";
import { fakeBoardServer } from "./boardServerFakes.ts";
import { runId, runShown, undoneButOne } from "./docAgentRunSamples.ts";
import { ada, settle } from "./fakes.ts";

setUpBoardPage();

/** What agents changed on a Space's whiteboard, with the board's real page and sync. */

const markOf = (key: string, kind: "added" | "changed" | "removed", blockId: string | null) => ({
  key,
  kind,
  blockId,
  before: null,
  above: [],
  below: [],
});
const changedAt = new Date(Date.now() - 60_000).toISOString();
const maya: DocAgentRunDetailShown = {
  run: runShown({
    changedAt,
    summary: {
      kind: "whiteboard",
      added: { sticky: 1 },
      moved: {},
      changed: {},
      deleted: { sticky: 1 },
      renamed: false,
    },
  }),
  marks: [markOf("0", "added", "far"), markOf("1", "removed", null)],
};
const leftOne: DocAgentRunDetailShown = {
  run: { ...maya.run, undone: undoneButOne },
  marks: [markOf("0", "changed", "near")],
};

const open = async (role: Role = "edit") => {
  const server = fakeBoardServer();
  server.setAgentRuns([maya], leftOne);
  const device = await phoneOf(role, server);
  const phone = await device.start();
  const room = roomOf([sticky("near"), sticky("far", 9_000, 9_000)]);
  await room.connect(device.sockets.last(), role);
  await rendered();
  const { agentRuns } = phone.link;
  return {
    device,
    phone,
    room,
    server,
    agentRuns,
    lines: () => agentRuns.view().runs.map((run) => docAgentRunLine(run, ada.id)),
    asked: (what: string) => server.asked.filter((each) => each.startsWith(what)),
    /** What the page was told to outline and to bring into view, in turn. */
    drawn: () =>
      phone.posted.flatMap((text) => {
        const message = readNativeToBoard(text);
        if (message?.type === "changes") return [message.items.map(({ id }) => id)];
        return message?.type === "command" && message.command.kind !== "flush"
          ? [message.command.kind]
          : [];
      }),
    /** How often the page was asked for what it still holds. */
    flushes: () => phone.posted.filter((text) => text.includes('"flush"')).length,
  };
};

describe("what agents changed on a Space's whiteboard", () => {
  it("has a line, and outlines and goes to the changes only while they are looked at", async () => {
    const { phone, agentRuns, lines, asked, drawn } = await open();
    expect(lines()).toEqual(["Maya added 1 note and deleted 1 note with Claude Code"]);
    expect(asked("agentRuns")).toHaveLength(1);
    expect(drawn()).toEqual([]);
    const placesBefore = phone.said.filter(({ type }) => type === "place").length;
    agentRuns.show(runId);
    await rendered();
    expect(drawn()).toEqual([["far"], "showChanges"]);
    // The page goes there, a few frames long, and says so once it rests.
    await expect
      .poll(() => phone.said.filter(({ type }) => type === "place").length, { timeout: 3_000 })
      .toBeGreaterThan(placesBefore);
    agentRuns.show(null);
    await rendered();
    expect(drawn().slice(2)).toEqual([[]]);
  });

  it("undoes for everyone, and then shows what stays", async () => {
    const { agentRuns, lines, asked, drawn } = await open();
    agentRuns.undo(runId);
    await rendered();
    expect(asked("undo")).toEqual([`undo ${runId}`]);
    expect(lines()).toEqual(["2 changes undone. 1 kept, because Jonah edited it."]);
    agentRuns.show(runId);
    await rendered();
    expect(drawn()).toEqual([["near"], "showChanges"]);
  });

  it("undoes only once the board's room has the person's own last edits", async () => {
    const { phone, room, agentRuns, asked } = await open();
    await phone.addSticky(200, 300, "Mine");
    await phone.press("Done");
    agentRuns.undo(runId);
    await rendered();
    expect(asked("undo")).toEqual([]);
    expect(agentRuns.view().busyRunId).toBe(runId);
    await room.take();
    await rendered();
    expect(asked("undo")).toEqual([`undo ${runId}`]);
  });

  it("first takes in what is still being typed, and what is on its way from the page", async () => {
    const { phone, room, agentRuns, asked, flushes } = await open();
    phone.holdBridge();
    await phone.addSticky(200, 300, "Mine");
    agentRuns.undo(runId);
    await rendered();
    await room.take();
    expect(room.ids()).toHaveLength(2);
    expect(asked("undo")).toEqual([]);
    expect(flushes()).toBe(1);

    const said = phone.said.length;
    await phone.letThrough();
    const kinds = phone.said.slice(said).map(({ type }) => type);
    expect(kinds.lastIndexOf("update")).toBeGreaterThan(-1);
    expect(kinds.lastIndexOf("update")).toBeLessThan(kinds.indexOf("flushed"));
    // Here, but not in the room yet.
    expect(asked("undo")).toEqual([]);
    await room.take();
    await rendered();
    expect(JSON.stringify(room.ydoc.getMap("items"))).toContain("Mine");
    expect(asked("undo")).toEqual([`undo ${runId}`]);
  });

  it("undoes nothing when the page does not answer, however late it does then", async () => {
    const { device, phone, room, agentRuns, asked } = await open();
    phone.holdBridge();
    await phone.addSticky(200, 300, "Mine");
    agentRuns.undo(runId);
    await rendered();
    await device.clock.advance(6_000);
    await rendered();
    expect(agentRuns.view().problem).toEqual({ runId, message: docAgentUndoWaitsWords });
    await phone.letThrough();
    await room.take();
    expect(asked("undo")).toEqual([]);
  });

  it("waits no longer in all for the page and the room than for one of them", async () => {
    const { device, phone, agentRuns, asked } = await open();
    phone.holdBridge();
    await phone.addSticky(200, 300, "Mine");
    agentRuns.undo(runId);
    await rendered();
    await device.clock.advance(4_000);
    await phone.letThrough();
    expect(agentRuns.view().busyRunId).toBe(runId);
    await device.clock.advance(1_100);
    await rendered();
    expect(agentRuns.view().problem).toEqual({ runId, message: docAgentUndoWaitsWords });
    expect(asked("undo")).toEqual([]);
  });

  it("undoes nothing when the page gets another copy before it answered", async () => {
    const { phone, room, agentRuns, asked } = await open();
    phone.holdBridge();
    await phone.addSticky(200, 300, "Mine");
    agentRuns.undo(runId);
    await rendered();
    const copies = () =>
      phone.posted.flatMap((text) => {
        const message = readNativeToBoard(text);
        return message?.type === "snapshot" ? [message.copy] : [];
      });
    const before = copies();
    const copy = before.at(-1) ?? 0;
    // The sync can't read it, and gives its own copy back.
    phone.link.receive(encodeBoardMessage({ type: "update", copy, update: "/////w==" }));
    await rendered();
    expect(copies()).toEqual([...before, copy + 1]);

    await phone.letThrough();
    await room.take();
    await rendered();
    expect(phone.said.map(({ type }) => type)).toContain("flushed");
    expect(JSON.stringify(room.ydoc.getMap("items"))).not.toContain("Mine");
    expect(asked("undo")).toEqual([]);
    expect(agentRuns.view().problem).toEqual({ runId, message: docAgentUndoWaitsWords });
  });

  it("undoes nothing when the page ends or the board closes before it answered", async () => {
    const { device, phone, agentRuns, asked } = await open();
    phone.holdBridge();
    agentRuns.undo(runId);
    await rendered();
    await phone.endPage();
    expect(agentRuns.view().problem).toEqual({ runId, message: docAgentUndoWaitsWords });
    await phone.load();

    phone.holdBridge();
    const timers = device.clock.pending();
    agentRuns.undo(runId);
    await rendered();
    expect(device.clock.pending()).toBeGreaterThan(timers);
    await phone.stop();
    expect(device.clock.pending()).toBeLessThanOrEqual(timers);
    await device.clock.advance(6_000);
    expect(asked("undo")).toEqual([]);
  });

  it("says so, and undoes nothing, when the room does not get them", async () => {
    const { device, phone, agentRuns, asked } = await open();
    await phone.addSticky(200, 300, "Mine");
    await phone.press("Done");
    agentRuns.undo(runId);
    await rendered();
    await device.clock.advance(6_000);
    await rendered();
    expect(agentRuns.view().problem).toEqual({ runId, message: docAgentUndoWaitsWords });
    expect(asked("undo")).toEqual([]);
  });

  it("reads them again when the workspace's room says so, and not once the board closed", async () => {
    const { device, phone, server, lines, asked } = await open("view");
    server.setAgentRuns([leftOne]);
    device.services.heard({ _tag: "DocAgentRunsChanged", docId });
    await rendered();
    expect(lines()).toEqual(["2 changes undone. 1 kept, because Jonah edited it."]);
    const before = asked("agentRuns").length;
    await phone.stop();
    device.services.heard({ _tag: "DocAgentRunsChanged", docId });
    await settle();
    expect(asked("agentRuns")).toHaveLength(before);
  });

  it("goes for the person who closes it, and outlines again on a page that loads again", async () => {
    const { phone, agentRuns, lines, drawn } = await open();
    agentRuns.show(runId);
    await rendered();
    await phone.endPage();
    await phone.load();
    expect(drawn().slice(2)).toEqual([["far"]]);
    agentRuns.dismiss(runId);
    await rendered();
    expect(lines()).toEqual([]);
    expect(drawn().at(-1)).toEqual([]);
  });

  it("drops the lines the moment the person can't open the board any more", async () => {
    const { device, agentRuns } = await open();
    device.sockets.last().drop(docSyncCloseCodes.docDeleted);
    await rendered();
    expect(agentRuns.view().runs).toEqual([]);
  });
});
