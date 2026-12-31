import type { DocSessionState } from "@zeke/doc-sync";
import { readDeckFromYDoc, writeDeckToYDoc } from "@zeke/doc-format/deckEditing";
import { type DocAgentRunDetailShown, docAgentRunLine } from "@zeke/shared/docAgentRunsView";
import { docAgentUndoWaitsMillis, docAgentUndoWaitsWords } from "@zeke/shared/docAgentRunWords";
import type { DocLocalPlace } from "@zeke/shared/docSyncProtocol";
import { createDefaultStudioSlidesDeck } from "@zeke/shared/studioSlides";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { applyDeckCommands } from "../src/lib/mobileSlidesModel.ts";
import type { Doc } from "../src/lib/wire.ts";
import type { OpenDocOptions } from "../src/state/docServices.ts";
import {
  createStudioDocLink,
  type StudioDocServices,
  type StudioDocSync,
} from "../src/state/docStudioLink.ts";
import { runId, runShown, undoneButOne } from "./docAgentRunSamples.ts";
import { docIdOf, docOf } from "./docsSamples.ts";
import { acmeWorkspace, ada, bram, settle } from "./fakes.ts";

const docId = docIdOf(1);

const stateOf = (changes: Partial<DocSessionState> = {}): DocSessionState => ({
  sessionId: "session-1",
  accountId: ada.id,
  workspaceId: acmeWorkspace.id,
  docId,
  status: "live",
  role: "edit",
  canEdit: true,
  unsupportedFormat: false,
  synced: true,
  unsentCount: 0,
  unsentConflict: null,
  hasUnsentRescue: false,
  problem: null,
  sizeLimit: "under",
  ...changes,
});

/** A deck's whole state, as the sync hands a copy to the screen. */
const deckUpdate = () => {
  const ydoc = new Y.Doc();
  writeDeckToYDoc(ydoc, createDefaultStudioSlidesDeck("Launch plan"));
  return { ydoc, update: Y.encodeStateAsUpdate(ydoc) };
};

/** What an agent changed on a slide, and what is left of it once undone. */
const maya: DocAgentRunDetailShown = {
  run: runShown({
    changedAt: new Date(Date.now() - 60_000).toISOString(),
    summary: { kind: "slides", added: 0, changed: 2, moved: 0, removed: 0, renamed: false },
  }),
  marks: [
    { key: "s1#a", blockId: "s1", elementId: "a", before: { text: "Was" } },
    { key: "s2", blockId: "s2", before: null },
  ].map((mark) => ({ ...mark, kind: "changed" as const, above: [], below: [] })),
};
const leftOne: DocAgentRunDetailShown = {
  run: { ...maya.run, undone: undoneButOne },
  marks: maya.marks.slice(1),
};

const setup = (listed: Doc = docOf(1, { kind: "slides" })) => {
  /** What was asked of the room and the server, in turn. */
  const asked: Array<string> = [];
  const agents = { runs: [maya], isFlushed: true, changed: () => undefined as void };
  const local: Array<Uint8Array> = [];
  const places: Array<DocLocalPlace> = [];
  const requests: Array<OpenDocOptions> = [];
  let closed = 0;
  const sync: StudioDocSync = {
    applyLocalUpdate: (update) => {
      asked.push("edit");
      local.push(update);
    },
    flushPending: (millis) => {
      asked.push(`flush ${millis}`);
      return Promise.resolve(agents.isFlushed);
    },
    sendPlace: (place) => {
      places.push(place);
    },
    close: () => {
      closed += 1;
      return Promise.resolve();
    },
    saveUnsentCopy: () => Promise.resolve({ status: "error", message: "No." }),
    discardUnsent: () => Promise.resolve(),
  };
  const docs: StudioDocServices = {
    openDoc: (request) => {
      requests.push(request);
      return Promise.resolve(sync);
    },
    listedDoc: () => Promise.resolve(listed),
    viewerId: () => ada.id,
    docDetails: () => Promise.resolve({ ok: false, problem: "Offline." }),
    renameDoc: () => Promise.resolve({ ok: false, problem: "Offline." }),
    onDocsChanged: () => () => undefined,
    listDocComments: () =>
      Promise.resolve({ ok: true, value: { _tag: "DocCommentList", comments: [] } }),
    createDocComment: () => Promise.resolve({ ok: false, problem: "No." }),
    replyToDocComment: () => Promise.resolve({ ok: false, problem: "No." }),
    setDocCommentResolved: () => Promise.resolve({ ok: false, problem: "No." }),
    onDocCommentsChanged: () => () => undefined,
    listDocAgentRuns: () => {
      asked.push("runs");
      return Promise.resolve({ ok: true, value: { runs: agents.runs.map(({ run }) => run) } });
    },
    getDocAgentRun: () =>
      Promise.resolve(
        agents.runs[0] === undefined
          ? { ok: false, problem: "No." }
          : { ok: true, value: agents.runs[0] },
      ),
    undoDocAgentRun: (_doc, id) => {
      asked.push(`undo ${id}`);
      agents.runs = [leftOne];
      return Promise.resolve({ ok: true, value: leftOne });
    },
    onDocAgentRunsChanged: (listener) => {
      agents.changed = () => listener(docId);
      return () => {
        agents.changed = () => undefined;
      };
    },
    closedDocAgentRuns: () => Promise.resolve({}),
    keepClosedDocAgentRuns: () => undefined,
  };
  const link = createStudioDocLink({ docId, kind: "slides", docs });
  const stop = link.start();
  const listener = () => {
    const request = requests[0];
    if (request === undefined) throw new Error("The doc was not opened.");
    return request.listener;
  };
  return { link, stop, local, places, requests, listener, asked, agents, closed: () => closed };
};

const inSpace = (role: "edit" | "view" = "edit") =>
  docOf(1, { kind: "slides", spaceId: "60000000-0000-4000-8000-000000000001", role });

/** One of a Space open and live, with what its screen was told. */
const openInSpace = async (role: "edit" | "view" = "edit") => {
  const run = setup(inSpace(role));
  await settle();
  run.listener().snapshot(deckUpdate().update, stateOf({ role, canEdit: role === "edit" }));
  await settle();
  const shown: Array<ReadonlyArray<string>> = [];
  run.link.setScreen({
    commitTyped: () => {
      const slideId = readDeckFromYDoc(run.link.ydoc()).slides[0]?.id ?? "";
      run.link.edit((ydoc) =>
        applyDeckCommands(ydoc, [{ type: "set_notes", slideId, notes: "Typed" }]),
      );
    },
    showChanges: (marks) => shown.push(marks.map(({ key }) => key)),
  });
  const { agentRuns } = run.link;
  const lines = () => agentRuns.view().runs.map((each) => docAgentRunLine(each, ada.id));
  return { ...run, agentRuns, shown, lines };
};

describe("a deck's or workbook's link to its sync", () => {
  it("opens the doc as its kind, and reads the sync's copy into the screen's", async () => {
    const run = setup();
    await settle();
    expect(run.requests[0]?.kind).toBe("slides");
    const { update } = deckUpdate();
    run.listener().snapshot(update, stateOf());
    const view = run.link.view();
    expect(view).toMatchObject({ opened: true, synced: true, canEdit: true, online: true });
    expect(readDeckFromYDoc(run.link.ydoc()).slides).toHaveLength(1);
    // A copy the sync hands over is never sent back as an edit.
    expect(run.local).toEqual([]);
  });

  it("sends the person's edit to the sync, once, and applies the room's without echoing it", async () => {
    const run = setup();
    await settle();
    const { ydoc: room, update } = deckUpdate();
    run.listener().snapshot(update, stateOf());
    const before = run.link.view().revision;
    const refused = run.link.edit((ydoc) =>
      applyDeckCommands(ydoc, [
        { type: "set_notes", slideId: readDeckFromYDoc(ydoc).slides[0]?.id ?? "", notes: "Hi" },
      ]),
    );
    expect(refused).toBeNull();
    expect(run.local).toHaveLength(1);
    expect(run.link.view().revision).toBeGreaterThan(before);
    // The room's own edit, from another device.
    const roomUpdates: Array<Uint8Array> = [];
    room.on("update", (change: Uint8Array) => roomUpdates.push(change));
    applyDeckCommands(room, [
      {
        type: "set_notes",
        slideId: readDeckFromYDoc(room).slides[0]?.id ?? "",
        notes: "From Bram",
      },
    ]);
    for (const change of roomUpdates) run.listener().update(change);
    expect(run.local).toHaveLength(1);
    expect(readDeckFromYDoc(run.link.ydoc()).slides[0]?.notes).toBeDefined();
  });

  it("writes nothing for a viewer or a doc that ended", async () => {
    const run = setup(docOf(1, { kind: "slides", role: "view" }));
    await settle();
    run.listener().snapshot(deckUpdate().update, stateOf({ role: "view", canEdit: false }));
    expect(run.link.view()).toMatchObject({ canEdit: false, canComment: false, pill: "view" });
    expect(run.link.edit(() => "ran")).toBeUndefined();
    run.listener().state(stateOf({ status: "deleted" }));
    expect(run.link.view().gone).toEqual({ why: "deleted", canRescue: false });
    expect(run.link.edit(() => "ran")).toBeUndefined();
    expect(run.local).toEqual([]);
  });

  it("shares the person's place once per move, and shows others only while live", async () => {
    const run = setup();
    await settle();
    run.listener().snapshot(deckUpdate().update, stateOf());
    const place: DocLocalPlace = {
      kind: "slides",
      slides: { slideId: "slide-1", objectIds: [], text: null },
    };
    run.link.setPlace(place);
    run.link.setPlace({
      kind: "slides",
      slides: { slideId: "slide-1", objectIds: [], text: null },
    });
    expect(run.places).toEqual([place]);
    run.listener().presence({
      people: [
        { userId: ada.id, name: ada.name },
        { userId: bram.id, name: bram.name },
      ],
      cursorConnections: ["k1"],
    });
    run.listener().cursor({
      connectionId: "k1",
      userId: bram.id,
      name: bram.name,
      anchor: null,
      head: null,
      slides: { slideId: "slide-1", objectIds: [], text: null },
    });
    expect(run.link.view().others.map(({ name }) => name)).toEqual([bram.name]);
    expect(run.link.view().cursors.size).toBe(1);
    run.listener().state(stateOf({ status: "offline" }));
    expect(run.link.view()).toMatchObject({ others: [], pill: "offline" });
    expect(run.link.view().cursors.size).toBe(0);
  });

  it("closes the doc when the screen leaves", async () => {
    const run = setup();
    await settle();
    run.stop();
    expect(run.closed()).toBe(1);
  });
});

describe("what agents changed in a Space's deck or workbook", () => {
  it("has a line, and goes to the changes only once they are looked at", async () => {
    const { agentRuns, lines, shown } = await openInSpace();
    expect(lines()).toEqual(["Maya changed 2 slides with Claude Code"]);
    expect(shown).toEqual([]);
    agentRuns.show(runId);
    await settle();
    expect(shown).toEqual([["s1#a", "s2"]]);
    expect(agentRuns.view().marks[0]).toMatchObject({ elementId: "a", before: { text: "Was" } });
    agentRuns.show(null);
    await settle();
    expect(agentRuns.view().marks).toEqual([]);
    expect(shown).toHaveLength(1);
  });

  it("writes what is typed, waits until the room has it, and only then undoes", async () => {
    const { agentRuns, asked, lines, shown } = await openInSpace();
    asked.length = 0;
    agentRuns.undo(runId);
    await settle();
    expect(asked.slice(0, 3)).toEqual([
      "edit",
      `flush ${docAgentUndoWaitsMillis}`,
      `undo ${runId}`,
    ]);
    expect(lines()).toEqual(["2 changes undone. 1 kept, because Jonah edited it."]);
    agentRuns.show(runId);
    await settle();
    expect(shown).toEqual([["s2"]]);
  });

  it("undoes nothing while the room does not have it, and says so", async () => {
    const { agentRuns, agents, asked } = await openInSpace();
    agents.isFlushed = false;
    agentRuns.undo(runId);
    await settle();
    expect(asked.filter((each) => each.startsWith("undo"))).toEqual([]);
    expect(agentRuns.view().problem).toEqual({ runId, message: docAgentUndoWaitsWords });
  });

  it("follows what others undo, until the screen leaves", async () => {
    const { agents, asked, lines, stop } = await openInSpace("view");
    agents.runs = [leftOne];
    agents.changed();
    await settle();
    expect(lines()).toEqual(["2 changes undone. 1 kept, because Jonah edited it."]);
    stop();
    const before = asked.length;
    agents.changed();
    await settle();
    expect(asked).toHaveLength(before);
  });

  it("goes for the person who closes it, and once the deck can't be opened", async () => {
    const first = await openInSpace();
    first.agentRuns.dismiss(runId);
    expect(first.lines()).toEqual([]);
    const second = await openInSpace();
    second.listener().state(stateOf({ status: "deleted" }));
    await settle();
    expect(second.lines()).toEqual([]);
  });

  it("has a line for one in Personal just the same", async () => {
    const { link, listener } = setup();
    await settle();
    listener().snapshot(deckUpdate().update, stateOf());
    await settle();
    expect(link.agentRuns.view().runs.map(({ id }) => id)).toEqual([runId]);
  });
});
