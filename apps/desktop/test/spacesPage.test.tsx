// @vitest-environment jsdom
import { act, cleanup, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { type UserEvent, userEvent } from "@testing-library/user-event";
import type { RunnerProviderCapability } from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DocEncoded } from "../src/docsIpc.ts";
import { App } from "../src/renderer/App.tsx";
import {
  agentLineDraftOf,
  keepAgentLineDraft,
  keepAgentLineDraftsOf,
  sendAgentLineDraft,
} from "../src/renderer/lib/agentLineDrafts.ts";
import { recordDocVisit } from "../src/renderer/lib/quickSwitcherRecents.ts";
import { docPlaceName, docsLine, editedLine, peopleLine } from "../src/renderer/lib/spaces.ts";
import { useDocs } from "../src/renderer/lib/useDocs.ts";
import { newChatDraftKey, studioStore } from "../src/renderer/lib/studioStore.ts";
import type { AccountWorkspace } from "../src/renderer/lib/workspaces.ts";
import {
  channelsView,
  engineDocs,
  engineId,
  installEditorShims,
  oneAccount,
  openDocsPlace,
  sidebar,
  workspacesAs,
} from "./docsFixtures.tsx";
import { fakeDoc } from "./fakeDocs.ts";
import { adaSpaces, fakeSpaceSummary } from "./fakeSpaces.ts";
import { emptyStudioSnapshot } from "./fakeStudio.ts";
import { adaAccount, installDialogShims, stubZeke } from "./fakeZeke.tsx";
import { stubWindowWidth } from "./windowWidth.ts";

/**
 * Spaces with nothing open: the cards, the first Space, the four kinds, the
 * line that starts an agent in Studio, the documents opened last, the first
 * time; and New and New Space in the sidebar.
 */

installDialogShims();
installEditorShims();

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  keepAgentLineDraftsOf([]);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const q1 = "60000000-0000-4000-8000-000000000001";
const channel = { channelId: "c-launch", name: "launch", role: "view" as const };
const review = fakeDoc("d-review", "Q4 business review", {
  kind: "slides",
  spaceId: q1,
  isShared: true,
});
const checklist = fakeDoc("d-checklist", "Launch checklist");
const announcement = fakeDoc("d-announcement", "Launch announcement", {
  isOwner: false,
  isShared: true,
  role: "view",
  ownerId: "u-dev",
  ownerName: "Dev Shah",
  sharedChannels: [channel],
});
const scope = { accountId: adaAccount.id, workspaceId: engineId };

const launch = (options: Parameters<typeof stubZeke>[0]) => {
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(),
    channels: channelsView(),
    docs: engineDocs([checklist, review, announcement]),
    spaces: adaSpaces([fakeSpaceSummary(q1, "Q1 planning", { memberCount: 6 })]),
    studioSnapshot: emptyStudioSnapshot(scope),
    ...options,
  });
  render(<App />);
  return { zeke, user: userEvent.setup() };
};
const startPage = () => screen.findByRole("main", { name: "Spaces" });
const goTo = async (user: UserEvent, place: string) => {
  const places = await screen.findByRole("navigation", { name: "Places" });
  await user.click(within(places).getByRole("button", { name: place }));
};
const start = async (options: Parameters<typeof stubZeke>[0] = {}) => {
  const { zeke, user } = launch(options);
  await openDocsPlace(user);
  return { zeke, user, main: await startPage() };
};
/** The same in a window too narrow for the Spaces sidebar, which stays folded. */
const startFolded = async (options: Parameters<typeof stubZeke>[0]) => {
  const { user } = launch(options);
  await goTo(user, "Spaces");
  return { user, main: await startPage() };
};
const unreachable = "Zeke could not reach the server.";
const createCalls = (zeke: Awaited<ReturnType<typeof start>>["zeke"]) =>
  zeke.docCalls.filter((call) => call.name === "createDoc").map((call) => call.args[2]);
const agentLine = (main: HTMLElement) =>
  within(main).getByRole("textbox", { name: "Describe it, and an agent makes the first draft" });

const cardsOf = (main: HTMLElement) =>
  within(within(main).getByRole("list", { name: "Your Spaces" })).getAllByRole("listitem");
/** A card's name, then its lines. */
const cardWords = (main: HTMLElement) =>
  cardsOf(main).map((card) => [
    within(card).getByRole("button").textContent,
    ...[...card.querySelectorAll("p")].map((line) => line.textContent),
  ]);
const numbered = (count: number) =>
  Array.from({ length: count }, (_, index) => {
    const two = String(index + 1).padStart(2, "0");
    return fakeSpaceSummary(`61000000-0000-4000-8000-0000000000${two}`, `Space ${two}`);
  });

describe("the cards", () => {
  const priya = { userId: "u-priya", name: "Priya Raman" };
  const view = "60000000-0000-4000-8000-000000000002";
  const mine = "60000000-0000-4000-8000-000000000003";

  it("are Personal, then the Spaces in the person's own order, with what the lists say", async () => {
    const { zeke, user, main } = await start({
      docs: engineDocs([
        checklist,
        { ...review, editedAt: "2026-12-11T10:00:00.000Z", editedBy: priya },
        { ...review, id: "d-old", editedAt: "2026-11-01T10:00:00.000Z", editedBy: null },
      ]),
      spaces: adaSpaces([
        fakeSpaceSummary(q1, "Q1 planning", { memberCount: 6, position: "a2" }),
        fakeSpaceSummary(view, "Board materials", {
          memberCount: 4,
          role: "view",
          position: "a1",
        }),
        fakeSpaceSummary(mine, "Side project", { position: "a0" }),
      ]),
    });
    expect(cardWords(main)).toEqual([
      ["Personal", "Only you", expect.stringMatching(/^1 doc · edited /)],
      ["Side project", "Only you", "No docs yet"],
      // Someone may have put docs there that this list does not have yet.
      ["Board materials", "4 people · you can view"],
      ["Q1 planning", "6 people", expect.stringMatching(/^2 docs · Priya edited /)],
    ]);
    // The same order as the sidebar, and nothing asked for a card.
    const listed = within(sidebar()).getByRole("list", { name: "Spaces" });
    expect(
      [...listed.children].map((row) => row.querySelector("span.truncate")?.textContent),
    ).toEqual(cardWords(main).map(([name]) => name));
    expect(zeke.spaceCalls).toEqual([]);
    await user.click(within(main).getByRole("button", { name: "Board materials" }));
    expect(await screen.findByRole("main", { name: "Board materials" })).toBeTruthy();
  });

  it("leave a count out until the docs are known, and say why with Try again", async () => {
    const { workspace, ...rest } = engineDocs([]);
    if (workspace === null) throw new Error("No docs view");
    const copy = { ...rest, workspace: { ...workspace, fromCache: true } };
    const { zeke, user, main } = await start({ docs: copy });
    expect(cardWords(main)).toEqual([["Personal"], ["Q1 planning", "6 people"]]);
    expect(within(main).queryByRole("button", { name: "Try again" })).toBeNull();
    act(() =>
      zeke.pushDocs({
        ...copy,
        workspace: { ...copy.workspace, docs: [review], error: unreachable },
      }),
    );
    expect(await within(main).findByText(unreachable)).toBeTruthy();
    expect(cardWords(main)[1]).toEqual([
      "Q1 planning",
      "6 people",
      expect.stringMatching(/^1 doc · edited /),
    ]);
    await user.click(within(main).getByRole("button", { name: "Try again" }));
    expect(zeke.docCalls.map((call) => call.name)).toContain("refreshDocs");
    expect(zeke.spaceCalls.map((call) => call.name)).toContain("refreshSpaces");
  });

  it("claim nothing of a Space listed before its docs are", async () => {
    const { zeke, main } = await start({ docs: engineDocs([]) });
    expect(cardWords(main)).toEqual([
      ["Personal", "Only you", "No docs yet"],
      ["Q1 planning", "6 people"],
    ]);
    act(() => zeke.pushDocs(engineDocs([review])));
    await waitFor(() =>
      expect(cardWords(main)[1]?.[2]).toEqual(expect.stringMatching(/^1 doc · edited /)),
    );
  });

  it("show a dozen of many, then all, going on from the first that appeared", async () => {
    const { user, main } = await start({ spaces: adaSpaces(numbered(50)) });
    expect(cardsOf(main)).toHaveLength(12);
    within(main).getByRole("button", { name: "Show 39 more" }).focus();
    await user.keyboard("{Enter}");
    expect(cardsOf(main)).toHaveLength(51);
    // Personal and 11 Spaces were there.
    expect(document.activeElement).toBe(within(main).getByRole("button", { name: "Space 12" }));
    within(main).getByRole("button", { name: "Show fewer" }).focus();
    await user.keyboard("{Enter}");
    expect(cardsOf(main)).toHaveLength(12);
    expect(document.activeElement).toBe(within(main).getByRole("button", { name: "Show 39 more" }));
  });

  it("come first by key: New Space, the cards, the kinds, then the documents", async () => {
    recordDocVisit(adaAccount.id, engineId, checklist.id);
    const { main } = await start();
    expect(
      within(main)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual([
      "New Space",
      "Personal",
      "Q1 planning",
      "",
      "Doc",
      "Slides",
      "Sheet",
      "Whiteboard",
      "choose one",
      "Import file…",
      expect.stringMatching(/^Meeting Notes/),
      expect.stringMatching(/^Project Brief/),
      expect.stringMatching(/^Product Spec/),
      expect.stringMatching(/^SOP Runbook/),
      expect.stringMatching(/^Weekly Update/),
      expect.stringMatching(/^1:1 Notes/),
      expect.stringMatching(/^Launch checklist/),
    ]);
  });
});

describe("with only Personal", () => {
  const nothingYet = "Make a Space for work you share";
  const inPersonal = engineDocs([checklist]);

  it("offers the first Space, and suggests a name to type over", async () => {
    const { zeke, user, main } = await start({ docs: inPersonal, spaces: adaSpaces([]) });
    const first = within(main).getByRole("region", { name: nothingYet });
    expect(within(main).getAllByRole("button", { name: "New Space" })).toHaveLength(1);
    await user.click(within(first).getByRole("button", { name: "A client" }));
    const dialog = await screen.findByRole("dialog", { name: "New Space" });
    const name = within(dialog).getByRole<HTMLInputElement>("textbox", { name: "Name" });
    expect(name.value).toBe("Client");
    await waitFor(() => expect(document.activeElement).toBe(name));
    expect([name.selectionStart, name.selectionEnd]).toEqual([0, 6]);
    await user.keyboard("Fernhill{Enter}");
    await waitFor(() =>
      expect(zeke.spaceCalls.find((call) => call.name === "createSpace")?.args[2]).toMatchObject({
        name: "Fernhill",
      }),
    );
    expect(await screen.findByRole("main", { name: "Fernhill" })).toBeTruthy();
    // There is one now: the offer is gone for good.
    await goTo(user, "Spaces");
    expect(cardWords(await startPage()).map(([card]) => card)).toEqual(["Personal", "Fernhill"]);
    expect(screen.queryByRole("region", { name: nothingYet })).toBeNull();
  });

  it("offers no first Space while the docs already show one", async () => {
    const { zeke, main } = await start({ docs: inPersonal, spaces: adaSpaces([]) });
    expect(within(main).getByRole("region", { name: nothingYet })).toBeTruthy();
    act(() => zeke.pushDocs(engineDocs([checklist, review])));
    await waitFor(() =>
      expect(within(main).queryByRole("region", { name: nothingYet })).toBeNull(),
    );
    expect(cardWords(main).map(([card]) => card)).toEqual(["Personal"]);
    act(() =>
      zeke.pushSpaces(adaSpaces([fakeSpaceSummary(q1, "Q1 planning", { memberCount: 6 })])),
    );
    await waitFor(() =>
      expect(cardWords(main).map(([card]) => card)).toEqual(["Personal", "Q1 planning"]),
    );
  });

  it("suggests nothing from New Space itself, also after a suggestion", async () => {
    const { user, main } = await start({ docs: inPersonal, spaces: adaSpaces([]) });
    await user.click(within(main).getByRole("button", { name: "A team" }));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await user.click(within(main).getByRole("button", { name: "New Space" }));
    const dialog = await screen.findByRole("dialog", { name: "New Space" });
    expect(within(dialog).getByRole("textbox", { name: "Name" })).toHaveProperty("value", "");
  });

  it.each([
    ["still load", { status: "loading" }],
    ["are this computer's copy", { fromCache: true }],
    ["could not load", { status: "error", error: unreachable }],
    ["were left by a failed refresh", { error: unreachable }],
  ] as const)("offers no first Space while the Spaces %s", async (_why, list) => {
    const { zeke, main } = await start({ docs: inPersonal, spaces: adaSpaces([], list) });
    expect(cardWords(main).map(([card]) => card)).toEqual(["Personal"]);
    expect(within(main).queryByRole("region", { name: nothingYet })).toBeNull();
    expect(within(main).getByRole("button", { name: "New Space" })).toBeTruthy();
    act(() => zeke.pushSpaces(adaSpaces([])));
    expect(await within(main).findByRole("region", { name: nothingYet })).toBeTruthy();
  });
});

describe("making something new", () => {
  it.each([
    ["Doc", {}],
    ["Slides", { kind: "slides" }],
    ["Sheet", { kind: "sheets" }],
    ["Whiteboard", { kind: "whiteboard" }],
  ])("makes a %s in Personal and opens it", async (name, request) => {
    const { zeke, user, main } = await start();
    await user.click(within(main).getByRole("button", { name }));
    await waitFor(() => expect(createCalls(zeke)).toEqual([request]));
    await waitFor(() => expect(screen.queryByRole("main", { name: "Spaces" })).toBeNull());
  });

  it("says why when a kind could not be made, on the page too where the sidebar is folded", async () => {
    const createDocAnswer = { status: "error" as const, message: unreachable };
    const { zeke, user, main } = await start({ createDocAnswer });
    await user.click(within(main).getByRole("button", { name: "Whiteboard" }));
    expect((await within(sidebar()).findByRole("alert")).textContent).toBe(unreachable);
    expect(within(main).queryByRole("alert")).toBeNull();
    await user.click(within(main).getByRole("button", { name: "Whiteboard" }));
    await waitFor(() => expect(createCalls(zeke)).toHaveLength(2));
    cleanup();

    stubWindowWidth(900);
    const { user: again, main: folded } = await startFolded({ createDocAnswer });
    await again.click(within(folded).getByRole("button", { name: "Slides" }));
    expect((await within(folded).findByRole("alert")).textContent).toBe(unreachable);
  });

  it("still says why once the person is back, when they left before it failed", async () => {
    const { promise: createDocAnswer, resolve: answer } = Promise.withResolvers<{
      readonly status: "error";
      readonly message: string;
    }>();
    const { user, main } = await start({ createDocAnswer });
    await user.click(within(main).getByRole("button", { name: "Doc" }));
    await goTo(user, "Home");
    await act(async () => answer({ status: "error", message: unreachable }));
    await goTo(user, "Spaces");
    expect(await within(sidebar()).findByText(unreachable)).toBeTruthy();
  });

  it("lists the documents opened last, newest first, without those that are gone", async () => {
    for (const docId of [announcement.id, "d-deleted", checklist.id, review.id]) {
      recordDocVisit(adaAccount.id, engineId, docId);
    }
    const { zeke, user, main } = await start();
    const list = within(main).getByRole("region", { name: "Pick up where you left off" });
    const rows = within(list).getAllByRole("button");
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringMatching(/^Q4 business reviewQ1 planning/),
      expect.stringMatching(/^Launch checklistPersonal/),
      expect.stringMatching(/^Launch announcement#launch/),
    ]);
    await user.click(within(list).getByRole("button", { name: /^Launch checklist/ }));
    await waitFor(() =>
      expect(zeke.docCalls.find((call) => call.name === "openDoc")?.args).toContain(checklist.id),
    );
  });

  it("welcomes someone with no documents", async () => {
    const { main } = await start({ docs: engineDocs([]) });
    expect(within(main).getByRole("heading", { name: "Welcome to Spaces" })).toBeTruthy();
    expect(within(main).queryByText("Pick up where you left off")).toBeNull();
  });

  it.each([
    ["is this computer's copy", { status: "loaded", fromCache: true, error: null }],
    ["is this computer's copy, loading", { status: "loading", fromCache: true, error: null }],
    ["was left by a failed refresh", { status: "loaded", fromCache: false, error: unreachable }],
    ["could not load", { status: "error", fromCache: false, error: unreachable }],
  ] as const)("does not welcome anyone while an empty list %s", async (_why, list) => {
    const { workspace, ...view } = engineDocs([]);
    if (workspace === null) throw new Error("No docs view");
    const { main } = await start({ docs: { ...view, workspace: { ...workspace, ...list } } });
    expect(within(main).getByRole("heading", { level: 1, name: "Spaces" })).toBeTruthy();
  });
});

const claude = (status: RunnerProviderCapability["status"]): RunnerProviderCapability => ({
  provider: "claude-code",
  driverKind: "claude-code",
  providerInstanceId: "claude-code:default",
  status,
  binaryPath: "/usr/local/bin/claude",
  version: "9.9.9",
  minimumVersion: "1.0.0",
  configDir: null,
  models: ["claude-sonnet-4-6"],
  installCommand: "install claude",
  authCommand: "login claude",
  detail: "Checked",
});

/** Studio already in use, with Claude as `status` says, or not checked yet. */
const studioInUse = (status: RunnerProviderCapability["status"] | null = "ready") => ({
  ...emptyStudioSnapshot(scope),
  archivedChatCount: 1,
  capabilities: status === null ? [] : [claude(status)],
});
type Zeke = Awaited<ReturnType<typeof start>>["zeke"];
const studioArgs = (zeke: Zeke, name: string) =>
  zeke.studioCalls.filter((call) => call.name === name).map((call) => call.args[0]);
const entryOf = (accountId: string, id: string): AccountWorkspace => ({
  accountId,
  workspace: { id, name: id, role: "member" },
});
const messageBox = () => screen.findByRole("textbox", { name: "Message Studio" });
/** Words and a file already in the new thread's message box, not sent. */
const leaveWaiting = () =>
  act(() => {
    const { actions } = studioStore.getState();
    actions.startNewChat(null);
    actions.setDraft(null, "Half a thought");
    studioStore.setState({
      pendingAttachmentsByChat: {
        [newChatDraftKey]: [
          {
            name: "notes.txt",
            relativePath: "attachments/notes.txt",
            mimeType: "text/plain",
            sizeBytes: 5,
          },
        ],
      },
    });
  });

describe("the agent line, with Studio ready", () => {
  it("starts one thread with the words and what a new thread preselects, and opens it", async () => {
    const { zeke, user, main } = await start({ studioSnapshot: studioInUse() });
    await user.type(agentLine(main), "  A plan for the offsite  {Enter}{Enter}");
    await waitFor(() => expect(studioArgs(zeke, "startStudioRun")).toHaveLength(1));
    const target = {
      providerInstanceId: "claude-code:default",
      provider: "claude-code",
      model: "claude-sonnet-4-6",
      options: { permissionMode: "supervised" },
    };
    expect(studioArgs(zeke, "createStudioChat")).toHaveLength(1);
    expect(studioArgs(zeke, "createStudioChat")[0]).toMatchObject({
      lastTarget: target,
      projectId: null,
      expectedScope: scope,
    });
    const [run] = studioArgs(zeke, "startStudioRun");
    expect(run).toMatchObject({ prompt: "A plan for the offsite", target });
    const opened = studioStore.getState().selectedChatId;
    expect(opened).not.toBeNull();
    expect(run).toMatchObject({ chatId: opened });
    const box = await messageBox();
    expect(box).toHaveProperty("value", "");
    await waitFor(() => expect(document.activeElement).toBe(box));
  });

  it("neither sends nor clears what waits in the new thread's message box", async () => {
    const { zeke, user, main } = await start({ studioSnapshot: studioInUse() });
    leaveWaiting();
    await user.type(agentLine(main), "A plan{Enter}");
    await waitFor(() => expect(studioArgs(zeke, "startStudioRun")).toHaveLength(1));
    const [run] = studioArgs(zeke, "startStudioRun");
    expect(run).toMatchObject({ prompt: "A plan" });
    expect(run).not.toHaveProperty("attachments");
    expect(await messageBox()).toHaveProperty("value", "");
    const { draftsByChat, pendingAttachmentsByChat } = studioStore.getState();
    expect(draftsByChat[newChatDraftKey]).toBe("Half a thought");
    expect(pendingAttachmentsByChat[newChatDraftKey]).toHaveLength(1);
  });

  it("keeps the words, under what waited, when the thread could not be made", async () => {
    const { zeke, user, main } = await start({
      studioSnapshot: studioInUse(),
      studioHandlers: {
        createStudioChat: () =>
          Promise.resolve({ ok: false, error: "storage_error", message: "Studio is busy." }),
      },
    });
    leaveWaiting();
    await user.type(agentLine(main), "A plan{Enter}{Enter}");
    expect(await screen.findByText("Studio is busy.")).toBeTruthy();
    expect(await messageBox()).toHaveProperty("value", "Half a thought\n\nA plan");
    expect(studioArgs(zeke, "createStudioChat")).toHaveLength(1);
    expect(studioArgs(zeke, "startStudioRun")).toEqual([]);
  });

  it("keeps the words in the new thread when its agent could not start", async () => {
    const { user, main } = await start({
      studioSnapshot: studioInUse(),
      studioHandlers: { startStudioRun: () => Promise.reject(new Error("gone")) },
    });
    leaveWaiting();
    await user.type(agentLine(main), "A plan{Enter}");
    expect(await screen.findByText("Could not send message. Try again.")).toBeTruthy();
    expect(studioStore.getState().selectedChatId).not.toBeNull();
    expect(await messageBox()).toHaveProperty("value", "A plan");
    expect(studioStore.getState().draftsByChat[newChatDraftKey]).toBe("Half a thought");
  });
});

describe("the agent line, when something comes first", () => {
  it.each([
    ["its AI is signed out", "signed_out" as const, 1],
    ["its AI has not been checked yet", null, 0],
  ])("puts the words in a new thread's message box while %s", async (_why, status, cards) => {
    const { zeke, user, main } = await start({ studioSnapshot: studioInUse(status) });
    await user.type(agentLine(main), "A plan{Enter}{Enter}");
    const box = await messageBox();
    expect(box).toHaveProperty("value", "A plan");
    // Not the box's yet: a second quick Return would send it.
    expect(document.activeElement).not.toBe(box);
    expect(studioArgs(zeke, "createStudioChat")).toEqual([]);
    // Why not, where the message box says it; nothing is known yet while unchecked.
    expect(screen.queryAllByRole("region", { name: "Claude setup" })).toHaveLength(cards);
  });

  it("waits in the message box while another message is being sent", async () => {
    const { zeke, user, main } = await start({ studioSnapshot: studioInUse() });
    act(() => studioStore.setState({ sending: true }));
    await user.type(agentLine(main), "A plan{Enter}");
    expect(await messageBox()).toHaveProperty("value", "A plan");
    expect(studioArgs(zeke, "createStudioChat")).toEqual([]);
  });

  it("shows setup first where Studio was never set up, and keeps the words through it", async () => {
    const { user, main } = await start();
    await user.type(agentLine(main), "A plan");
    await user.click(within(main).getByRole("button", { name: "Start in Studio" }));
    expect(await screen.findByRole("region", { name: "Set up Studio" })).toBeTruthy();
    act(() => studioStore.getState().actions.completeOnboarding());
    expect(await screen.findByRole("region", { name: "Studio home" })).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Message Studio" })).toHaveProperty(
      "value",
      "A plan",
    );
  });

  it("leaves words already waiting for a new thread above the new ones", async () => {
    const { user, main } = await start();
    leaveWaiting();
    await user.type(agentLine(main), "A plan{Enter}");
    expect(await screen.findByRole("textbox", { name: "Message Studio" })).toHaveProperty(
      "value",
      "Half a thought\n\nA plan",
    );
  });

  it("keeps what is written while the person looks elsewhere, until it is taken", async () => {
    const { user, main } = await start();
    await user.type(agentLine(main), "A plan");
    await goTo(user, "Inbox");
    await goTo(user, "Spaces");
    expect(agentLine(await startPage())).toHaveProperty("value", "A plan");
    await user.type(agentLine(await startPage()), "{Enter}");
    expect(await messageBox()).toHaveProperty("value", "A plan");
    await goTo(user, "Spaces");
    expect(agentLine(await startPage())).toHaveProperty("value", "");
  });

  it("has the words back when the workspace changed before the thread could start", async () => {
    const made = Promise.withResolvers<{
      readonly ok: false;
      readonly error: "scope_mismatch";
      readonly message: string;
    }>();
    const { zeke, user, main } = await start({
      studioSnapshot: studioInUse(),
      studioHandlers: {
        createStudioChat: () => made.promise,
      },
    });
    await user.type(agentLine(main), "A plan{Enter}");
    await waitFor(() => expect(studioArgs(zeke, "createStudioChat")).toHaveLength(1));
    const { actions } = studioStore.getState();
    act(() => actions.setScope({ ...scope, workspaceId: "w-other" }));
    act(() => actions.setScope(scope));
    await act(async () => made.resolve({ ok: false, error: "scope_mismatch", message: "Moved." }));
    await goTo(user, "Spaces");
    await waitFor(async () =>
      expect(agentLine(await startPage())).toHaveProperty("value", "A plan"),
    );
  });

  it("is each workspace's own, and forgotten once its account signs out", () => {
    const [here, there, theirs] = [
      entryOf("ada", "w1"),
      entryOf("ada", "w2"),
      entryOf("grace", "w1"),
    ];
    keepAgentLineDraft(here, "Here");
    keepAgentLineDraft(theirs, "Theirs");
    expect([here, there, theirs].map(agentLineDraftOf)).toEqual(["Here", "", "Theirs"]);
    keepAgentLineDraftsOf(["ada"]);
    expect([here, there, theirs].map(agentLineDraftOf)).toEqual(["Here", "", ""]);
  });

  it("gives words back that Studio did not take, but not after a sign-out here meanwhile", async () => {
    const entry = entryOf("ada", "w1");
    const send = async (meanwhile: () => void) => {
      keepAgentLineDraft(entry, " A plan ");
      const taken = Promise.withResolvers<boolean>();
      const sent = sendAgentLineDraft(entry, () => taken.promise);
      expect(agentLineDraftOf(entry)).toBe("");
      meanwhile();
      taken.resolve(false);
      await sent;
      return agentLineDraftOf(entry);
    };
    expect(await send(() => keepAgentLineDraftsOf(["ada", "grace"]))).toBe("A plan");
    expect(
      await send(() => {
        keepAgentLineDraftsOf(["grace"]);
        // Back in the same account before the answer.
        keepAgentLineDraftsOf(["ada", "grace"]);
      }),
    ).toBe("");
  });

  it("does nothing while empty, and is not there without Studio", async () => {
    const { user, main } = await start();
    await user.type(agentLine(main), "   {Enter}");
    expect(within(main).getByRole("button", { name: "Start in Studio" })).toHaveProperty(
      "disabled",
      true,
    );
    expect(screen.getByRole("main", { name: "Spaces" })).toBeTruthy();
    cleanup();

    const { main: without } = await start({
      studioSnapshot: { ...emptyStudioSnapshot(scope), enabled: false },
    });
    expect(within(without).queryByRole("textbox")).toBeNull();
    expect(within(without).getByRole("button", { name: "Doc" })).toBeTruthy();
  });
});

const openNew = async (options?: Parameters<typeof stubZeke>[0]) => {
  const started = await start(options);
  await started.user.click(within(sidebar()).getByRole("button", { name: "New" }));
  return started;
};

describe("New beside the sidebar's title", () => {
  it("has everything: the kinds, files, a folder and a Space", async () => {
    await openNew();
    const menu = await screen.findByRole("menu");
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual([
      expect.stringMatching(/^Doc/),
      expect.stringMatching(/^Slides/),
      expect.stringMatching(/^Sheet/),
      expect.stringMatching(/^Whiteboard/),
      "Choose files…",
      "New from template…",
      "Import file…",
      "New folder",
      "New Space",
    ]);
  });

  it("makes any kind in Personal", async () => {
    const { zeke, user } = await openNew();
    await user.click(await screen.findByRole("menuitem", { name: /^Sheet/ }));
    await waitFor(() => expect(createCalls(zeke)).toEqual([{ kind: "sheets" }]));
  });

  it("names a folder, or a Space", async () => {
    const { user } = await openNew();
    await user.click(await screen.findByRole("menuitem", { name: "New folder" }));
    const folder = await screen.findByRole("dialog", { name: "New folder" });
    await user.click(within(folder).getByRole("button", { name: "Cancel" }));
    await user.click(within(sidebar()).getByRole("button", { name: "New" }));
    await user.click(await screen.findByRole("menuitem", { name: "New Space" }));
    expect(await screen.findByRole("dialog", { name: "New Space" })).toBeTruthy();
  });

  it("says why in the sidebar when it could not make one", async () => {
    const { user } = await openNew({
      createDocAnswer: { status: "error", message: unreachable },
    });
    await user.click(await screen.findByRole("menuitem", { name: /^Slides/ }));
    expect(await within(sidebar()).findByText(unreachable)).toBeTruthy();
  });
});

const title = () => within(sidebar()).getByRole("button", { name: "Spaces" });

describe("the title of the sidebar", () => {
  it("opens the page, is marked while it shows, and closes the sidebar folded over it", async () => {
    const { user } = await start();
    expect(title().getAttribute("aria-current")).toBe("page");
    await user.click(within(sidebar()).getByRole("button", { name: /^Q1 planning/ }));
    expect(title().getAttribute("aria-current")).toBeNull();
    await user.click(title());
    expect(await startPage()).toBeTruthy();
    cleanup();

    stubWindowWidth(900);
    const { user: again, main } = await startFolded({});
    await again.click(within(main).getByRole("button", { name: "Show Spaces sidebar" }));
    title().focus();
    await again.keyboard("{Enter}");
    const show = await within(main).findByRole("button", { name: "Show Spaces sidebar" });
    // The page was there already, so nothing on it takes the focus.
    await waitFor(() => expect(document.activeElement).toBe(show));
  });
});

it("shown late in a workspace left meanwhile, asks nothing of the one on screen", () => {
  stubZeke({});
  const { result, rerender } = renderHook(({ entry }) => useDocs(entry), {
    initialProps: { entry: entryOf("ada", "w1") },
  });
  act(() => result.current.showSpaces({ kind: "space", spaceId: q1 }));
  const { showSpaces } = result.current;
  rerender({ entry: entryOf("ada", "w2") });
  act(() => result.current.open("d-ended"));
  const { openRequest } = result.current;
  act(() => showSpaces(null));
  expect(result.current).toMatchObject({ openRequest, openDocId: "d-ended" });
  // It did what it was asked, where it was asked.
  rerender({ entry: entryOf("ada", "w1") });
  expect(result.current.spacesPage).toBeNull();
  act(() => result.current.showSpaces(null));
  expect(result.current.openRequest).toBe(openRequest + 1);
});

it("is one stop of Back and Forward", async () => {
  const { user } = await start();
  await goTo(user, "Inbox");
  await user.click(screen.getByRole("button", { name: "Go back" }));
  expect(await startPage()).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Go forward" }));
  expect(screen.queryByRole("main", { name: "Spaces" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Go back" }));
  expect(await startPage()).toBeTruthy();
});

describe("a card's words", () => {
  const now = new Date(2026, 11, 16, 12, 0);
  const ada = { userId: "u-ada", name: "Ada Lovelace" };
  const line = (editedBy: NonNullable<DocEncoded["editedBy"]> | null, alone: boolean) =>
    docsLine(
      { count: 1, latest: { editedAt: now.toISOString(), editedBy } },
      {
        known: false,
        viewerId: "u-ada",
        now,
        alone,
      },
    );

  it("say who edited last, but not that it was you where you are alone", () => {
    expect(line(ada, true)).toBe("1 doc · edited just now");
    expect(line(ada, false)).toBe("1 doc · you edited just now");
    expect(line({ userId: "u-you", name: "You Chen" }, false)).toBe("1 doc · You edited just now");
    expect(line(null, false)).toBe("1 doc · edited just now");
  });

  it("say who is in it, and what a person who can't edit may do", () => {
    expect(peopleLine({ memberCount: 1, role: "edit" })).toBe("Only you");
    expect(peopleLine({ memberCount: 6, role: "edit" })).toBe("6 people");
    expect(peopleLine({ memberCount: 4, role: "comment" })).toBe("4 people · you can comment");
  });
});

describe("the words of a recent document", () => {
  const now = new Date(2026, 11, 16, 12, 0);
  const line = (at: Date, editedBy: NonNullable<DocEncoded["editedBy"]> | null) =>
    editedLine({ editedAt: at.toISOString(), editedBy }, "u-ada", now);
  const jonah = { userId: "u-jonah", name: "Jonah Okafor" };

  it("say who edited it and when", () => {
    expect(line(now, jonah)).toBe("Jonah edited just now");
    expect(line(new Date(2026, 11, 16, 9, 40), { userId: "u-ada", name: "Ada Lovelace" })).toMatch(
      /^You edited at 0?9:40/,
    );
    expect(line(new Date(2026, 11, 15, 9, 0), jonah)).toBe("Jonah edited yesterday");
    expect(line(new Date(2026, 11, 14, 9, 0), jonah)).toMatch(/^Jonah edited on \S+$/);
    expect(line(now, null)).toBe("Edited just now");
  });

  it("say where it lives", () => {
    const spaces = [{ id: q1, name: "Q1 planning" }];
    expect(docPlaceName(review, spaces)).toBe("Q1 planning");
    expect(docPlaceName(review, [])).toBe("In a Space");
    expect(docPlaceName(checklist, spaces)).toBe("Personal");
    expect(docPlaceName(announcement, spaces)).toBe("#launch");
    expect(docPlaceName({ ...announcement, sharedChannels: [] }, spaces)).toBe("Shared with me");
  });
});
