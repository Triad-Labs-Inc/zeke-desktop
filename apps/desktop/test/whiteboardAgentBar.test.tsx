// @vitest-environment jsdom
import { whiteboardToYjsUpdate } from "@zeke/doc-format/whiteboardEditing";
import type { DocAccessRole } from "@zeke/shared/docRules";
import { makeDocAgentRuns, noDocAgentRuns } from "@zeke/shared/docAgentRunsView";
import type { WhiteboardItem } from "@zeke/shared/whiteboard";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DocAgentRunDetailEncoded } from "../src/docsIpc.ts";
import { App } from "../src/renderer/App.tsx";
import { DocAgentBar } from "../src/renderer/components/doc-agent-bar.tsx";
import type * as WhiteboardCanvases from "../src/renderer/components/whiteboard-canvas.tsx";
import {
  channelsView,
  engineDocs,
  engineId,
  oneAccount,
  openDocsPlace,
  workspacesAs,
} from "./docsFixtures.tsx";
import { fakeDoc } from "./fakeDocs.ts";
import { adaSpaces, fakeSpaceSummary } from "./fakeSpaces.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";

/**
 * What everybody in a Space sees of what an agent changed on its whiteboard. How the outlines
 * are drawn is tested in `packages/board-editor`: here, which items the board is told of.
 */

type CanvasProps = Parameters<typeof WhiteboardCanvases.WhiteboardCanvas>[0];
const canvas = vi.hoisted((): { props: unknown } => ({ props: null }));

vi.mock("../src/renderer/components/whiteboard-canvas.tsx", async (importOriginal) => {
  const original = await importOriginal<typeof WhiteboardCanvases>();
  return {
    ...original,
    WhiteboardCanvas: (props: CanvasProps) => {
      canvas.props = props;
      return <original.WhiteboardCanvas {...props} />;
    },
  };
});

const given = () => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- set by the mock above
  const props = canvas.props as CanvasProps | null;
  if (props === null) throw new Error("No board is drawn");
  return props;
};

installDialogShims();

beforeEach(() => {
  Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
    configurable: true,
    value: () => null,
  });
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: Object.assign(new EventTarget(), {
      ready: Promise.resolve(),
      check: () => true,
      load: () => Promise.resolve([]),
    }),
  });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function height(
    this: HTMLElement,
  ) {
    return this.getAttribute("role") === "group" ? 40 : 0;
  });
});

afterEach(() => {
  cleanup();
  canvas.props = null;
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const spaceId = "60000000-0000-4000-8000-000000000001";
/** A line goes by itself after a week. */
const at = new Date(Date.now() - 60 * 60 * 1_000).toISOString();

const sticky = (id: string, x: number): WhiteboardItem => ({
  id,
  type: "sticky",
  box: [x, 0, 200, 200],
  color: "yellow",
  order: id,
  text: id,
});
const update = whiteboardToYjsUpdate({
  look: "clean",
  items: [sticky("hello", 0), sticky("mine", 300)],
});

type Encoded = DocAgentRunDetailEncoded;
const markOf = (blockId: string | null, kind: Encoded["marks"][number]["kind"], key = "0") => ({
  key,
  kind,
  blockId,
  before: null,
  wasKind: null,
  above: [],
  below: [],
});
const maya = (extra: Partial<Encoded["run"]> = {}): Encoded => ({
  _tag: "DocAgentRunDetail",
  run: {
    _tag: "DocAgentRun",
    id: "71000000-0000-4000-8000-000000000001",
    runKey: null,
    agent: "Claude Code",
    person: { userId: "u-maya", name: "Maya Lind" },
    summary: {
      kind: "whiteboard",
      added: { sticky: 1 },
      changed: {},
      moved: {},
      deleted: {},
      renamed: false,
    },
    changedAt: at,
    undone: null,
    ...extra,
  },
  marks: [markOf("mine", "added"), markOf(null, "removed", "1")],
});
/** Undone but for what Jonah edited. */
const leftOne = (): Encoded => ({
  ...maya({
    undone: {
      restored: 2,
      removed: 0,
      edited: 1,
      tied: 0,
      onlyCopy: 0,
      stillThere: 0,
      noun: "paragraph",
      title: null,
      editors: [{ userId: "u-jonah", name: "Jonah Reyes" }],
      isEditorUnknown: false,
      by: { userId: adaAccount.id, name: "Ada" },
      at,
    },
  }),
  marks: [markOf("hello", "changed")],
});

const open = async ({
  role = "edit",
  isInSpace = true,
}: { readonly role?: DocAccessRole; readonly isInSpace?: boolean } = {}) => {
  const board = fakeDoc("d-ideas", "Onboarding ideas", {
    kind: "whiteboard",
    spaceId: isInSpace ? spaceId : null,
    isShared: isInSpace,
    role,
  });
  const server = { runs: [maya()] };
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(),
    channels: channelsView(),
    docs: engineDocs([board]),
    spaces: adaSpaces([fakeSpaceSummary(spaceId, "Fernhill", { role })]),
    openDocSnapshot: () => update,
    openState: (base) => ({ ...base, role, canEdit: role === "edit" }),
    agentRuns: () => server.runs,
    undoAgentRun: () => {
      server.runs = [leftOne()];
      return { status: "done", value: leftOne() };
    },
  });
  const user = userEvent.setup();
  const view = render(<App />);
  const nav = await openDocsPlace(user);
  if (isInSpace) {
    await user.click(
      await within(nav).findByRole("button", { name: "Show the documents of Fernhill" }),
    );
  }
  await user.click(await within(nav).findByRole("button", { name: /^Onboarding ideas/ }));
  const page = await screen.findByRole("main", { name: "Onboarding ideas" });
  await within(page).findByRole("application", { name: "Whiteboard" }, { timeout: 5_000 });
  const showItems = vi.spyOn(given().board.current!, "showItems");
  return { zeke, user, page, server, view, showItems };
};

const never = () => new Promise<never>(() => undefined);

const bar = () => screen.findByRole("group", { name: "Agents’ changes" });
const noBar = () => expect(screen.queryByRole("group", { name: "Agents’ changes" })).toBeNull();
const button = (name: string) => screen.getByRole("button", { name });
const wordsOf = async () =>
  [...(await bar()).querySelectorAll("p")].map(({ textContent }) => textContent);
const lists = (zeke: Awaited<ReturnType<typeof open>>["zeke"]) =>
  zeke.docCalls.filter(({ name }) => name === "listDocAgentRuns");

describe("the line over a Space's whiteboard an agent changed", () => {
  it("says whose agent added what, and outlines it and goes there while it is looked at", async () => {
    const { user, showItems } = await open();
    expect((await wordsOf())[0]).toMatch(/^Maya added 1 note with Claude Code.+/);
    expect((await bar()).querySelector("time")?.dateTime).toBe(at);
    expect(given().changedItems).toEqual([]);
    // It lies over the board, which keeps what it shows clear of it and never moves for it.
    await waitFor(() => expect(given().coveredTop).toBe(52));

    await user.click(button("Show changes"));
    await waitFor(() => expect(given().changedItems).toEqual([{ id: "mine", kind: "added" }]));
    await waitFor(() => expect(showItems).toHaveBeenCalledWith(["mine"]));
    await user.click(button("Hide changes"));
    await waitFor(() => expect(given().changedItems).toEqual([]));
    expect(showItems).toHaveBeenCalledTimes(1);
  });

  it("undoes it for everyone, says what stays and why, and shows that", async () => {
    const { zeke, user, showItems } = await open();
    await bar();
    await user.click(button("Undo"));
    await waitFor(async () =>
      expect(await wordsOf()).toEqual(["2 changes undone. 1 kept, because Jonah edited it."]),
    );
    expect(
      zeke.docCalls.filter(({ name }) => name === "undoDocAgentRun").map(({ args }) => args),
    ).toEqual([[adaAccount.id, engineId, "d-ideas", maya().run.id]]);
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    await user.click(button("Show it"));
    await waitFor(() => expect(given().changedItems).toEqual([{ id: "hello", kind: "changed" }]));
    await waitFor(() => expect(showItems).toHaveBeenCalledWith(["hello"]));
    expect(button("Hide it")).toBeTruthy();
  });

  it("puts in the board what the person is still doing before it asks for an Undo", async () => {
    const { zeke, user } = await open();
    await bar();
    const undos = () => zeke.docCalls.filter(({ name }) => name === "undoDocAgentRun").length;
    const undosBefore: Array<number> = [];
    const { settle } = given().board.current!;
    vi.spyOn(given().board.current!, "settle").mockImplementation(() => {
      undosBefore.push(undos());
      settle();
    });
    await user.click(button("Undo"));
    await waitFor(() => expect(undos()).toBe(1));
    expect(undosBefore).toEqual([0]);
  });

  it("follows what others undo without a click, and goes for the person who closes it", async () => {
    const { zeke, user, server } = await open();
    await bar();
    const changed = { accountId: adaAccount.id, workspaceId: engineId };
    server.runs = [leftOne()];
    act(() => zeke.pushDocAgentRunsChanged({ ...changed, docId: "d-ideas" }));
    await waitFor(async () => expect((await wordsOf())[0]).toMatch(/^2 changes undone/));
    await user.click(button("Close"));
    noBar();
    expect(given().coveredTop).toBe(0);
    expect(document.activeElement).toBe(screen.getByRole("application", { name: "Whiteboard" }));
  });

  it.each(["view", "comment"] as const)(
    "shows someone who may only %s the changes, and offers no Undo",
    async (role) => {
      const { user } = await open({ role });
      await bar();
      expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
      await user.click(button("Show changes"));
      await waitFor(() => expect(given().changedItems).toHaveLength(1));
    },
  );

  it("reads them once as the board opens, and nothing after it closed", async () => {
    const { zeke, view } = await open();
    await bar();
    expect(lists(zeke)).toHaveLength(1);
    view.unmount();
    zeke.pushDocAgentRunsChanged({
      accountId: adaAccount.id,
      workspaceId: engineId,
      docId: null,
    });
    expect(lists(zeke)).toHaveLength(1);
  });

  it("gives back its place whenever it goes, also with a line in it", () => {
    let covered = 0;
    const onResize = (by: number) => {
      covered += by;
    };
    const runs = makeDocAgentRuns({
      list: never,
      read: never,
      undo: never,
      closed: {},
      saveClosed: () => undefined,
    });
    for (let time = 0; time < 2; time += 1) {
      const { unmount } = render(
        <DocAgentBar
          place="board"
          viewerId={adaAccount.id}
          view={{ ...noDocAgentRuns, runs: [maya().run] }}
          runs={runs}
          canUndo
          onResize={onResize}
          onScrollToChange={() => undefined}
          onLeave={() => undefined}
        />,
      );
      expect(covered).toBe(40);
      unmount();
      expect(covered).toBe(0);
    }
  });

  it("asks nothing for a whiteboard of the person's own", async () => {
    const { zeke } = await open({ isInSpace: false });
    expect(lists(zeke)).toEqual([]);
    noBar();
    expect(given().coveredTop).toBe(0);
  });
});
