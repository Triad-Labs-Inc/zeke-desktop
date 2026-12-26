// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioRunArtifacts } from "../src/renderer/components/studio/studio-artifact-cards.tsx";
import { StudioPreviewPane } from "../src/renderer/components/studio/studio-preview-pane.tsx";
import { resetStudioDocRunsForTests } from "../src/renderer/lib/studioDocRuns.ts";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import {
  afterStudioSaves,
  resetPendingDocSavesForTests,
} from "../src/renderer/lib/studioWorkspaceSwitch.ts";
import type { StudioPublishRequest } from "../src/studioPublishIpc.ts";
import { installEditorShims } from "./docsFixtures.tsx";
import { adaSpaces, fakeSpaceSummary } from "./fakeSpaces.ts";
import { installDialogShims, stubZeke } from "./fakeZeke.tsx";
import { docFileId, docScope, fakeAgentDoc } from "./studioDocRunFixtures.tsx";

/**
 * The line over a private doc that says what an agent does there and did, the
 * marks beside its changes, Undo from there and from the agent's reply, and
 * publishing meanwhile.
 */

installDialogShims();
installEditorShims();

afterEach(async () => {
  cleanup();
  // A doc's last save must not reach the next test's library.
  await afterStudioSaves(async () => undefined);
  studioStore.getState().actions.resetForTests();
  resetPendingDocSavesForTests();
  resetStudioDocRunsForTests();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const plan = "Goal\n\nWeek one\n\nQuotes\n\nWeek two";

const open = async ({
  replyOf,
  strict = false,
  publish,
}: {
  /** Shows this run's reply beside the doc too. */
  readonly replyOf?: string;
  readonly strict?: boolean;
  readonly publish?: (request: StudioPublishRequest) => void;
} = {}) => {
  const doc = fakeAgentDoc(plan);
  const zeke = stubZeke({
    spaces: adaSpaces([fakeSpaceSummary("s-ops", "Operations")]),
    studioHandlers: doc.handlers,
    studioPublishHandlers: {
      publishStudioDocument: (request) => {
        publish?.(request);
        return new Promise(() => {});
      },
    },
  });
  act(() =>
    studioStore.setState({
      scope: docScope,
      enabled: true,
      snapshotLoaded: true,
      libraryFiles: [doc.file()],
    }),
  );
  const { actions } = studioStore.getState();
  const page = () => (
    <>
      {replyOf === undefined ? null : (
        <StudioRunArtifacts
          runId={replyOf}
          files={[doc.file()]}
          onOpen={(fileId) => void actions.openFilePreview(fileId)}
          onOpenFilesPanel={() => undefined}
        />
      )}
      <StudioPreviewPane />
    </>
  );
  const view = render(strict ? <StrictMode>{page()}</StrictMode> : page());
  const reopen = () => act(() => actions.openFilePreview(docFileId));
  await reopen();
  const body = await waitFor(() => {
    const element = document.querySelector<HTMLElement>(".ProseMirror");
    if (element === null) throw new Error("The doc's body did not render.");
    return element;
  });
  await waitFor(() => expect(body.textContent).toContain("Week two"));
  /** Does `change` and lets the window hear of it. */
  const hearing = async (change: () => void) => {
    act(change);
    await act(() => doc.hear());
  };
  return { doc, zeke, body, hearing, reopen, view, page, user: userEvent.setup() };
};
type Opened = Awaited<ReturnType<typeof open>>;

/** Rewrites one paragraph and removes another. */
const edit = ({ doc, hearing }: Opened, runId = "run-1") => {
  const agent = doc.agent(runId);
  return hearing(() =>
    agent.change((idOf) => [
      { op: "replace_blocks", blocks: [idOf("Week one")], markdown: "Launch week" },
      { op: "delete_blocks", blocks: [idOf("Quotes")] },
    ]),
  ).then(() => agent);
};
const editAndFinish = async (opened: Opened) => {
  const agent = await edit(opened);
  act(() => agent.finish());
  await screen.findByText("Claude Code changed 1 paragraph and removed 1");
};

const bar = () => screen.getByTestId("studio-doc-agent-bar");
const button = (name: string) => within(bar()).getByRole("button", { name });
/** What the bar tells a screen reader. */
const statuses = () =>
  screen.getAllByRole("status").filter((each) => each.classList.contains("sr-only"));
/** The files under the agent's reply. */
const reply = () => within(screen.getByRole("list", { name: "Files from this turn" }));
const marked = (body: HTMLElement) =>
  [...body.querySelectorAll(".zeke-doc-change")].map((element) => element.textContent);

describe("an agent in the open doc", () => {
  it.each([false, true])(
    "is said to edit, with Stop, then what it changed (StrictMode: %s)",
    async (strict) => {
      const opened = await open({ strict });
      const { body, zeke, user } = opened;
      expect(screen.queryByTestId("studio-doc-agent-bar")).toBeNull();
      const agent = await edit(opened);
      expect(
        await within(await screen.findByTestId("studio-doc-agent-bar")).findByText(
          "Claude Code is editing",
        ),
      ).toBeTruthy();
      await waitFor(() => expect(marked(body)).toEqual(["Launch week"]));
      expect(body.textContent).toContain("1 paragraph removed");
      expect(within(bar()).queryByRole("button", { name: "Undo" })).toBeNull();
      await user.click(button("Stop"));
      expect(
        zeke.studioCalls.find(({ name }) => name === "stopStudioThread")?.args[0],
      ).toMatchObject({ chatId: "chat-1", seen: { runId: "run-1", withInside: false } });
      act(() => agent.finish());
      await within(bar()).findByText("Claude Code changed 1 paragraph and removed 1");
      expect(marked(body)).toEqual(["Launch week"]);
    },
  );

  it("leaves the caret, the selection and the place on the page alone, and is said once", async () => {
    const opened = await open();
    const { body, user, hearing } = opened;
    const scroller = body.closest(".overflow-y-auto")!;
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.dataset["testid"] === "studio-doc-agent-bar" ? this.children.length * 40 : 0;
    });
    await user.click(body);
    const text = body.lastElementChild!.firstChild!;
    act(() => {
      document.getSelection()!.setBaseAndExtent(text, 2, text, 6);
      document.dispatchEvent(new Event("selectionchange"));
    });
    scroller.scrollTop = 100;
    const agent = await edit(opened);
    await screen.findByTestId("studio-doc-agent-bar");
    // The bar took 40px above the page, which moved up by as much.
    expect(scroller.scrollTop).toBe(140);
    expect(statuses().map((each) => each.textContent)).toEqual(["Claude Code is editing"]);
    await hearing(() => agent.change((idOf) => [{ op: "delete_blocks", blocks: [idOf("Goal")] }]));
    expect(statuses()).toHaveLength(1);
    act(() => agent.finish());
    await screen.findAllByText("Claude Code changed 1 paragraph and removed 2");
    const selection = document.getSelection()!;
    expect(selection.toString()).toBe("ek t");
    expect(document.activeElement).toBe(body);
    await user.click(button("Close"));
    await waitFor(() => expect(screen.queryByTestId("studio-doc-agent-bar")).toBeNull());
    expect(scroller.scrollTop).toBe(100);
    expect(document.activeElement).toBe(body);
    expect(marked(body)).toEqual([]);
  });

  it("is said to wait for the person while it does, also to who publishes meanwhile", async () => {
    const opened = await open({ replyOf: "run-1" });
    const { user } = opened;
    const agent = await edit(opened);
    act(() => agent.setWaiting(true));
    await within(bar()).findByText("Claude Code is waiting for you");
    expect(button("Stop")).toBeTruthy();
    expect(reply().getByText(/Doc · Waiting for you/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Publish to a Space" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(
      dialog.getByText(/Claude Code is waiting for you and not done with this doc\. Wait for/),
    ).toBeTruthy();
    act(() => agent.setWaiting(false));
    await dialog.findByText(/Claude Code is still editing this doc/);
    expect(bar().textContent).toContain("Claude Code is editing");
  });

  it("has no line and no marks on a doc it is just making", async () => {
    const { doc, body, hearing } = await open();
    await hearing(() => doc.setMaker("chat-1"));
    expect(screen.queryByTestId("studio-doc-agent-bar")).toBeNull();
    expect(marked(body)).toEqual([]);
  });

  it("closes its line with the next message, and is still true when the doc opens again", async () => {
    const opened = await open();
    await editAndFinish(opened);
    act(() => studioStore.getState().actions.closeFilePreview());
    await opened.reopen();
    await waitFor(() =>
      expect(bar().textContent).toContain("Claude Code changed 1 paragraph and removed 1"),
    );
    act(() => opened.doc.wroteAgain("run-1"));
    await waitFor(() => expect(screen.queryByTestId("studio-doc-agent-bar")).toBeNull());
    await waitFor(() => expect(document.querySelector(".ProseMirror .zeke-doc-change")).toBeNull());
  });
});

describe("Show changes", () => {
  it("shows the old wording in place, by keyboard, until Hide or the first typed letter", async () => {
    const opened = await open();
    const { body, user, doc } = opened;
    await editAndFinish(opened);
    const version = doc.version();
    button("Show changes").focus();
    await user.keyboard("{Enter}");
    const earlier = () =>
      [...body.querySelectorAll(".zeke-doc-earlier__words")].map((each) => each.textContent);
    expect(earlier()).toEqual(["Week one", "Quotes"]);
    expect(button("Hide changes").getAttribute("aria-expanded")).toBe("true");
    await user.keyboard("{Enter}");
    expect(earlier()).toEqual([]);
    await user.click(button("Show changes"));
    // It is only drawn: there is nothing to save.
    expect(doc.version()).toBe(version);
    await user.click(body);
    await user.keyboard("x");
    expect(earlier()).toEqual([]);
    expect(button("Show changes")).toBeTruthy();
    expect(marked(body)).toEqual(["Launch week"]);
  });
});

/**
 * After an Undo that "of mine" was typed into: the added part is gone but for
 * those words. In the rewritten one they stand beside the wording that is back,
 * on the side Yjs gives two that wrote in one place.
 */
const expectTypedKept = (blocks: ReadonlyArray<string>) => {
  const [goal, added, rewritten = "", ...rest] = blocks.map((block) => block.trim());
  expect([goal, added, ...rest]).toEqual(["Goal", "of mine", "Quotes", "Week two"]);
  expect(rewritten.replace("of mine", "").trim()).toBe("Week one");
  expect(rewritten).toContain("of mine");
};

describe("Undo", () => {
  it("counts what was typed just before as the person's, and shows its old wording", async () => {
    const opened = await open();
    const { body, user, doc, zeke } = opened;
    await editAndFinish(opened);
    const line = [...body.querySelectorAll("p")].find((p) => p.textContent === "Launch week")!;
    await user.click(line);
    act(() => {
      document.getSelection()!.collapse(line.firstChild, "Launch week".length);
      document.dispatchEvent(new Event("selectionchange"));
    });
    await user.keyboard(" of mine");
    // Not saved yet: Undo saves it first.
    button("Undo").focus();
    await user.keyboard("{Enter}");
    await within(bar()).findByText(
      "Put back 1 paragraph. You edited 1 since, so it stays as you left it.",
    );
    await waitFor(() => expect(document.activeElement).toBe(button("Close")));
    expect(doc.markdown()).toEqual(["Goal", "Launch week of mine", "Quotes", "Week two"]);
    expect(within(bar()).queryByRole("button", { name: "Undo" })).toBeNull();
    await act(() => doc.hear());
    await waitFor(() => expect(body.textContent).toBe("GoalLaunch week of mineQuotesWeek two"));
    expect(marked(body)).toEqual([]);

    await user.click(button("Show it"));
    expect(body.querySelector(".zeke-doc-earlier__words")?.textContent).toBe("Week one");
    await user.click(screen.getByRole("button", { name: "Copy the earlier wording" }));
    expect(await navigator.clipboard.readText()).toBe("Week one");
    await user.click(button("Hide it"));

    // ⌘Z takes back the person's own words, and none of what Undo did.
    await user.click(body);
    await user.keyboard("{Control>}z{/Control}");
    await waitFor(() => expect(body.textContent).toBe("GoalLaunch weekQuotesWeek two"));
    expect(zeke.studioCalls.filter(({ name }) => name === "undoStudioDocRun")).toHaveLength(1);
  });

  it.each([
    ["answers", async (list: () => Promise<unknown>) => list()],
    ["fails", async () => Promise.reject(new Error("Gone"))],
  ])(
    "is offered until Main told what came of it, though it was being asked and %s",
    async (_, first) => {
      const opened = await open();
      const { doc, hearing, user } = opened;
      await editAndFinish(opened);
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const list = doc.handlers.listStudioDocRuns!;
      const undo = doc.handlers.undoStudioDocRun!;
      const [early, late] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      let asked = 0;
      Object.assign(doc.handlers, {
        listStudioDocRuns: async (request: Parameters<typeof list>[0]) => {
          asked += 1;
          const isFirst = asked === 1;
          const before = await list(request);
          await (isFirst ? early : late).promise;
          return isFirst ? first(async () => before) : before;
        },
      });
      // A new version has the list asked for, which is slow; Undo is done meanwhile.
      await hearing(() => doc.save());
      expect(asked).toBe(1);
      let isUndone = false;
      Object.assign(doc.handlers, {
        undoStudioDocRun: async (request: Parameters<typeof undo>[0]) => {
          const answer = await undo(request);
          isUndone = true;
          return answer;
        },
      });
      await user.click(button("Undo"));
      await waitFor(() => expect(isUndone).toBe(true));
      await act(async () => early.resolve());
      await waitFor(() => expect(asked).toBe(2));
      // The first answer is from before the Undo: the line may not offer it again.
      expect(button("Undo")).toHaveProperty("disabled", true);
      await act(async () => late.resolve());
      await within(bar()).findByText("Put back 2 paragraphs.");
      expect(within(bar()).queryByRole("button", { name: "Undo" })).toBeNull();
    },
  );

  it.each([
    ["the window hears of the Undo first", ({ hearing }: Opened) => hearing(() => undefined)],
    [
      "they are saved first",
      ({ doc }: Opened) =>
        waitFor(
          () => {
            if (!doc.markdown().join().includes("of mine")) throw new Error("Not saved yet.");
          },
          { timeout: 3000 },
        ),
    ],
  ])(
    "keeps words typed while it is under way in what it takes out or rewrites, when %s",
    async (_, comesFirst) => {
      const opened = await open();
      const { body, doc, hearing, user } = opened;
      const agent = doc.agent("run-1");
      await hearing(() =>
        agent.change((idOf) => [
          { op: "replace_blocks", blocks: [idOf("Week one")], markdown: "Launch week" },
          { op: "insert_blocks", after: idOf("Goal"), markdown: "A new part" },
        ]),
      );
      act(() => agent.finish());
      await screen.findByRole("button", { name: "Undo" });

      // Main has undone the run, on the doc as it was saved, and its answer is on the way.
      const undo = doc.handlers.undoStudioDocRun!;
      const [done, answered] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      Object.assign(doc.handlers, {
        undoStudioDocRun: async (request: Parameters<typeof undo>[0]) => {
          const answer = await undo(request);
          done.resolve();
          await answered.promise;
          return answer;
        },
      });
      await user.click(button("Undo"));
      await act(() => done.promise);
      expect(doc.markdown()).toEqual(["Goal", "Week one", "Quotes", "Week two"]);
      for (const words of ["A new part", "Launch week"]) {
        const line = [...body.querySelectorAll("p")].find((p) => p.textContent === words)!;
        await user.click(line);
        act(() => {
          document.getSelection()!.collapse(line.firstChild, words.length);
          document.dispatchEvent(new Event("selectionchange"));
        });
        await user.keyboard(" of mine");
        expect(line.textContent).toBe(`${words} of mine`);
      }
      await comesFirst(opened);
      await act(async () => answered.resolve());
      await hearing(() => undefined);

      await waitFor(() => expectTypedKept(doc.markdown()), { timeout: 3000 });
      await waitFor(() =>
        expectTypedKept([...body.querySelectorAll("p")].map((p) => p.textContent)),
      );
    },
  );

  it("does nothing when the last edits cannot be saved, and says why it failed", async () => {
    const opened = await open();
    const { body, user, doc, zeke } = opened;
    await editAndFinish(opened);
    const before = doc.markdown();
    const { patchStudioDocument } = doc.handlers;
    Object.assign(doc.handlers, {
      patchStudioDocument: async () => ({
        ok: false,
        error: "storage_error",
        message: "Disk full.",
      }),
    });
    await user.click(body);
    await user.keyboard("x");
    await user.click(button("Undo"));
    await within(bar()).findByText(/Your last edits could not be saved, so nothing was undone/);
    expect(zeke.studioCalls.some(({ name }) => name === "undoStudioDocRun")).toBe(false);
    expect(doc.markdown()).toEqual(before);
    Object.assign(doc.handlers, {
      patchStudioDocument,
      undoStudioDocRun: async () => ({
        ok: false,
        error: "invalid_payload",
        message: "The agent is still working on this doc.",
      }),
    });
    await user.click(button("Undo"));
    await within(bar()).findByText("The agent is still working on this doc.");
  });

  it("says why it did nothing though the line is gone, as when another app wrote the file", async () => {
    const opened = await open();
    await editAndFinish(opened);
    const message = "These changes can’t be undone any more.";
    Object.assign(opened.doc.handlers, {
      undoStudioDocRun: async () => ({ ok: false, error: "not_found", message }),
      listStudioDocRuns: async () => ({ ok: true, data: [] }),
    });
    await opened.user.click(button("Undo"));
    await waitFor(() => expect(screen.queryByTestId("studio-doc-agent-bar")).toBeNull());
    await waitFor(() => expect(studioStore.getState().actionError).toBe(message));
  });

  it("is there under the reply after the line was closed, and both say the same", async () => {
    const opened = await open({ replyOf: "run-1" });
    const { user, doc, view, page } = opened;
    const agent = await edit(opened);
    await reply().findByText(/Doc · Editing now/);
    expect(reply().queryByRole("button", { name: /Undo/ })).toBeNull();
    act(() => agent.finish());
    await reply().findByText("Changed 1 paragraph and removed 1");
    await user.click(button("Close"));
    await waitFor(() => expect(screen.queryByTestId("studio-doc-agent-bar")).toBeNull());
    await user.click(reply().getByRole("button", { name: "Undo the changes in Plan" }));
    await reply().findByText("Put back 2 paragraphs.");
    view.rerender(page());
    expect(reply().getByText(/Doc · Changes undone/)).toBeTruthy();
    // The doc's own line came back to say it.
    expect(within(bar()).getByText("Put back 2 paragraphs.")).toBeTruthy();
    expect(doc.markdown()).toEqual(["Goal", "Week one", "Quotes", "Week two"]);
  });

  it("jumps from the reply to what stayed, with its old wording, though the line was closed", async () => {
    const opened = await open({ replyOf: "run-1" });
    const { user, body } = opened;
    await editAndFinish(opened);
    await user.click(body);
    const line = [...body.querySelectorAll("p")].find((p) => p.textContent === "Launch week")!;
    act(() => {
      document.getSelection()!.collapse(line.firstChild, 0);
      document.dispatchEvent(new Event("selectionchange"));
    });
    await user.keyboard("My ");
    await user.click(button("Undo"));
    await within(bar()).findByText(/You edited 1 since/);
    await user.click(button("Close"));
    await waitFor(() => expect(screen.queryByTestId("studio-doc-agent-bar")).toBeNull());
    act(() => studioStore.getState().actions.closeFilePreview());

    const jumped: Array<string | null> = [];
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) {
      jumped.push(this.textContent);
    });
    await user.click(screen.getByRole("button", { name: "Show it" }));
    await waitFor(() => expect(jumped).toEqual(["Earlier wording: Week oneCopy"]));
    await user.click(button("Close"));
    await waitFor(() => expect(document.querySelector(".zeke-doc-earlier")).toBeNull());
  });

  it("belongs to one run when two threads worked on the doc, newest first", async () => {
    const opened = await open();
    const { doc, hearing, user, body } = opened;
    await editAndFinish(opened);
    const codex = doc.agent("run-2", "chat-2", "codex");
    await hearing(() =>
      codex.change((idOf) => [{ op: "replace_blocks", blocks: [idOf("Goal")], markdown: "Aim" }]),
    );
    act(() => codex.finish());
    await screen.findByText("Codex changed 1 paragraph");
    const lines = () => [...bar().children].map((line) => line.querySelector("p")!.textContent);
    expect(lines()).toEqual([
      "Codex changed 1 paragraph",
      "Claude Code changed 1 paragraph and removed 1",
    ]);
    expect(marked(body)).toEqual(["Aim", "Launch week"]);
    const [undoCodex] = within(bar()).getAllByRole("button", { name: "Undo" });
    await user.click(undoCodex!);
    await within(bar()).findByText("Put back 1 paragraph.");
    expect(doc.markdown()).toEqual(["Goal", "Launch week", "Week two"]);
    expect(lines()[1]).toBe("Claude Code changed 1 paragraph and removed 1");
  });
});

/** The bar of the view that `body` is in. */
const barIn = (body: HTMLElement) =>
  within(
    within(body.closest<HTMLElement>("[data-testid=studio-doc-editor]")!).getByTestId(
      "studio-doc-agent-bar",
    ),
  );

describe("two views of one doc", () => {
  it("show the same line and marks, and one Undo counts what was typed in either", async () => {
    const opened = await open();
    const { doc, hearing, user } = opened;
    await editAndFinish(opened);
    const { container } = render(<StudioPreviewPane />);
    const second = await waitFor(() => {
      const element = container.querySelector<HTMLElement>(".ProseMirror");
      if (!element?.textContent.includes("Week two")) throw new Error("Not drawn yet.");
      return element;
    });
    const first = opened.body;
    await waitFor(() => expect(marked(second)).toEqual(["Launch week"]));
    await user.click(barIn(second).getByRole("button", { name: "Show changes" }));
    for (const body of [first, second]) {
      expect(body.querySelectorAll(".zeke-doc-earlier")).toHaveLength(2);
    }

    // Typed in the one, unsaved, and undone from the other.
    const line = [...second.querySelectorAll("p")].find((p) => p.textContent === "Launch week")!;
    await user.click(line);
    act(() => {
      document.getSelection()!.collapse(line.firstChild, "Launch week".length);
      document.dispatchEvent(new Event("selectionchange"));
    });
    await user.keyboard(" of mine");
    await user.click(barIn(first).getByRole("button", { name: "Undo" }));
    const said = "Put back 1 paragraph. You edited 1 since, so it stays as you left it.";
    for (const body of [first, second]) await barIn(body).findByText(said);
    await hearing(() => undefined);
    const words = ["Goal", "Launch week of mine", "Quotes", "Week two"];
    expect(doc.markdown()).toEqual(words);
    for (const body of [first, second]) {
      await waitFor(() => expect(body.textContent).toBe(words.join("")));
    }
    await user.click(barIn(second).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByTestId("studio-doc-agent-bar")).toBeNull());
  });
});

describe("publishing while an agent works on the doc", () => {
  it("warns, also about a doc being made, and sends only the version that is shown", async () => {
    const requests: Array<StudioPublishRequest> = [];
    const opened = await open({ publish: (request) => requests.push(request) });
    const { doc, user, hearing } = opened;
    await hearing(() => doc.setMaker("chat-1"));
    await user.click(screen.getByRole("button", { name: "Publish to a Space" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByText(/Claude Code is still editing this doc/)).toBeTruthy();
    // The agent saves again behind the dialog: what was shown is what may go.
    const shown = `sha-${doc.version()}`;
    await edit(opened);
    await user.click(dialog.getByRole("button", { name: "Publish to Operations" }));
    expect(requests.map(({ contentSha256 }) => contentSha256)).toEqual([shown]);
  });

  it("sends the version its own save made just before", async () => {
    const requests: Array<StudioPublishRequest> = [];
    const { doc, user, body } = await open({ publish: (request) => requests.push(request) });
    await user.click(body);
    await user.keyboard("x");
    await user.click(screen.getByRole("button", { name: "Publish to a Space" }));
    const dialog = within(await screen.findByRole("dialog"));
    await user.click(dialog.getByRole("button", { name: "Publish to Operations" }));
    expect(doc.version()).toBe(2);
    expect(requests.map(({ contentSha256 }) => contentSha256)).toEqual(["sha-2"]);
  });

  it("says nothing of the kind once agents are done", async () => {
    const opened = await open();
    await editAndFinish(opened);
    await opened.user.click(screen.getByRole("button", { name: "Publish to a Space" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.queryByText(/still editing/)).toBeNull();
  });
});
