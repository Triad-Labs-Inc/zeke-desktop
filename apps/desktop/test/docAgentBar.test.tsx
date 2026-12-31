// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { markdownToDoc } from "@zeke/doc-format/markdown";
import { readStudioDocBlocks } from "@zeke/doc-format/studioDocAgents";
import type { DocAccessRole } from "@zeke/shared/docRules";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DocAgentRunDetailEncoded } from "../src/docsIpc.ts";
import { App } from "../src/renderer/App.tsx";
import {
  channelsView,
  engineDocs,
  engineId,
  installEditorShims,
  oneAccount,
  openDocsPlace,
  workspacesAs,
} from "./docsFixtures.tsx";
import { fakeDoc } from "./fakeDocs.ts";
import { adaSpaces, fakeSpaceSummary } from "./fakeSpaces.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";

/** What everybody in a Space sees of what an agent changed in its doc, and how they undo it. */

installDialogShims();
installEditorShims();

const scrolled = vi.fn<() => void>();

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  scrolled.mockReset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const spaceId = "60000000-0000-4000-8000-000000000001";
/** A line goes by itself after a week. */
const at = new Date(Date.now() - 60 * 60 * 1_000).toISOString();
const { update } = markdownToDoc("Ship on Friday.\n\nTell everyone.\n\nCelebrate.")!;
const { blocks } = readStudioDocBlocks({ title: "Launch plan", update });
const idOf = (start: string) => blocks.find(({ markdown }) => markdown.startsWith(start))!.id;
const saying = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });

type Encoded = DocAgentRunDetailEncoded;
const markOf = (start: string, before: string | null, key = "0"): Encoded["marks"][number] => ({
  key,
  kind: "changed",
  blockId: idOf(start),
  before: before === null ? null : saying(before),
  wasKind: "paragraph",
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
    summary: { added: 0, changed: 3, moved: 0, removed: 0, noun: "paragraph", renamed: false },
    changedAt: at,
    undone: null,
    ...extra,
  },
  marks: [markOf("Ship", "Ship on Monday."), markOf("Tell", "Tell the team.", "1")],
});
const twoOfThree = {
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
} as const;
/** Undone but for what Jonah edited. */
const leftOne = (): Encoded => ({
  ...maya({ undone: twoOfThree }),
  marks: [markOf("Tell", "Tell the team.")],
});

const open = async ({
  role = "edit",
  runs = [maya()],
  isInSpace = true,
}: {
  readonly role?: DocAccessRole;
  readonly runs?: ReadonlyArray<Encoded>;
  readonly isInSpace?: boolean;
} = {}) => {
  vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(scrolled);
  const doc = fakeDoc("d-plan", "Launch plan", {
    spaceId: isInSpace ? spaceId : null,
    isShared: isInSpace,
    role,
  });
  const server = { runs };
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(),
    channels: channelsView(),
    docs: engineDocs([doc]),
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
  await user.click(await within(nav).findByRole("button", { name: /^Launch plan/ }));
  const page = await screen.findByRole("main", { name: "Launch plan" });
  await waitFor(() =>
    expect(page.querySelector(".ProseMirror")?.textContent).toContain("Ship on Friday."),
  );
  return { zeke, user, page, server, view };
};

const bar = () => screen.findByRole("group", { name: "Agents’ changes" });
const button = (name: string) => screen.getByRole("button", { name });
const wordsOf = async () =>
  [...(await bar()).querySelectorAll("p")].map(({ textContent }) => textContent);
const drawn = (page: HTMLElement) =>
  [...page.querySelectorAll(".zeke-doc-change")].map(({ textContent }) => textContent);
const earlier = (page: HTMLElement) =>
  [...page.querySelectorAll(".zeke-doc-earlier__words")].map(({ textContent }) => textContent);
const undoCalls = (zeke: Awaited<ReturnType<typeof open>>["zeke"]) =>
  zeke.docCalls.filter(({ name }) => name === "undoDocAgentRun").map(({ args }) => args);

describe("the line over a doc an agent changed", () => {
  it("says whose agent changed how much, and shows it in the doc and hides it again", async () => {
    const { user, page } = await open();
    expect((await wordsOf())[0]).toMatch(/^Maya changed 3 things with Claude Code.+/);
    expect((await bar()).querySelector("time")?.dateTime).toBe(at);
    expect(drawn(page)).toEqual([]);

    await user.click(button("Show changes"));
    await waitFor(() => expect(drawn(page)).toEqual(["Ship on Friday.", "Tell everyone."]));
    expect(earlier(page)).toEqual(["Ship on Monday.", "Tell the team."]);
    // Looking at it is not a reason to lose one's place.
    expect(scrolled).not.toHaveBeenCalled();
    expect(button("Hide changes").getAttribute("aria-expanded")).toBe("true");
    await user.click(button("Hide changes"));
    await waitFor(() => expect(drawn(page)).toEqual([]));
  });

  it("undoes it for everyone, says what stays and why, and shows that", async () => {
    const { zeke, user, page } = await open();
    await bar();
    await user.click(button("Undo"));
    await waitFor(async () =>
      expect(await wordsOf()).toEqual(["2 changes undone. 1 kept, because Jonah edited it."]),
    );
    expect(undoCalls(zeke)).toEqual([[adaAccount.id, engineId, "d-plan", maya().run.id]]);
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    // The focus stays on the line, not on a button that is gone.
    expect(document.activeElement).toBe(button("Close"));

    await user.click(button("Show it"));
    await waitFor(() => expect(earlier(page)).toEqual(["Tell the team."]));
    await waitFor(() => expect(scrolled).toHaveBeenCalled());
    await user.click(button("Copy the earlier wording"));
    expect(await navigator.clipboard.readText()).toBe("Tell the team.");
    expect(button("Hide it")).toBeTruthy();
  });

  it("follows what others undo and what agents change next, without a click", async () => {
    const { zeke, server } = await open();
    await bar();
    const { id: accountId } = adaAccount;
    const changed = { accountId, workspaceId: engineId };
    server.runs = [leftOne()];
    act(() => zeke.pushDocAgentRunsChanged({ ...changed, docId: "d-other" }));
    expect((await wordsOf())[0]).toMatch(/^Maya changed/);
    act(() => zeke.pushDocAgentRunsChanged({ ...changed, docId: "d-plan" }));
    await waitFor(async () => expect((await wordsOf())[0]).toMatch(/^2 changes undone/));
    // Back online, any doc may be another.
    server.runs = [];
    act(() => zeke.pushDocAgentRunsChanged({ ...changed, docId: null }));
    await waitFor(() =>
      expect(screen.queryByRole("group", { name: "Agents’ changes" })).toBeNull(),
    );
  });

  it.each(["view", "comment"] as const)(
    "shows someone who may only %s the changes, but no Undo and no earlier words",
    async (role) => {
      const hidden: Encoded = { ...maya(), marks: [markOf("Ship", null)] };
      const { user, page } = await open({ role, runs: [hidden] });
      await bar();
      expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
      await user.click(button("Show changes"));
      await waitFor(() => expect(drawn(page)).toEqual(["Ship on Friday."]));
      expect(earlier(page)).toEqual([]);
    },
  );

  it("goes for the person who closes it, also when the doc opens again", async () => {
    const first = await open();
    await bar();
    await first.user.click(button("Close"));
    expect(screen.queryByRole("group", { name: "Agents’ changes" })).toBeNull();
    expect(undoCalls(first.zeke)).toEqual([]);
    first.view.unmount();
    vi.restoreAllMocks();

    const { zeke } = await open();
    await waitFor(() =>
      expect(zeke.docCalls.some(({ name }) => name === "listDocAgentRuns")).toBe(true),
    );
    await act(() => Promise.resolve());
    expect(screen.queryByRole("group", { name: "Agents’ changes" })).toBeNull();
  });

  it("reads what agents changed once as the doc opens, and nothing after it closed", async () => {
    const { zeke, view, server } = await open();
    await bar();
    const lists = () => zeke.docCalls.filter(({ name }) => name === "listDocAgentRuns");
    expect(lists()).toHaveLength(1);
    server.runs = [];
    view.unmount();
    const { id: accountId } = adaAccount;
    zeke.pushDocAgentRunsChanged({ accountId, workspaceId: engineId, docId: null });
    expect(lists()).toHaveLength(1);
  });

  it("is over a doc in Personal just the same, and undoes there", async () => {
    const { zeke, user, page } = await open({ isInSpace: false });
    await bar();
    await user.click(button("Show changes"));
    await waitFor(() => expect(drawn(page)).toEqual(["Ship on Friday.", "Tell everyone."]));
    await user.click(button("Undo"));
    await waitFor(() => expect(undoCalls(zeke)).toHaveLength(1));
  });
});
