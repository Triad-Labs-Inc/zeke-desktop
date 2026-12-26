// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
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
import { docPlaceName, editedLine } from "../src/renderer/lib/spaces.ts";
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
 * Spaces with nothing open (boards 9 and 10): the four kinds, the line that
 * starts an agent in Studio, the documents opened last, the first time; and
 * New at the sidebar's foot.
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
const startPage = () => screen.findByRole("main", { name: "Start in Spaces" });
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

describe("the start page of Spaces (boards 9 and 10)", () => {
  it.each([
    ["Doc", {}],
    ["Slides", { kind: "slides" }],
    ["Sheet", { kind: "sheets" }],
    ["Whiteboard", { kind: "whiteboard" }],
  ])("makes a %s in Personal and opens it", async (name, request) => {
    const { zeke, user, main } = await start();
    await user.click(within(main).getByRole("button", { name }));
    await waitFor(() => expect(createCalls(zeke)).toEqual([request]));
    await waitFor(() => expect(screen.queryByRole("main", { name: "Start in Spaces" })).toBeNull());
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
    expect(within(main).getByRole("heading", { name: "What are you working on?" })).toBeTruthy();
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
    expect(screen.getByRole("main", { name: "Start in Spaces" })).toBeTruthy();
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

describe("New at the foot of the sidebar", () => {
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
