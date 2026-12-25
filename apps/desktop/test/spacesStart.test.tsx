// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DocEncoded } from "../src/docsIpc.ts";
import { App } from "../src/renderer/App.tsx";
import { recordDocVisit } from "../src/renderer/lib/quickSwitcherRecents.ts";
import { docPlaceName, editedLine } from "../src/renderer/lib/spaces.ts";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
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

const start = async (options: Parameters<typeof stubZeke>[0] = {}) => {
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
  const user = userEvent.setup();
  await openDocsPlace(user);
  const main = await screen.findByRole("main", { name: "Start in Spaces" });
  return { zeke, user, main };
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

  it("says why on the page when a kind could not be made, and lets the person try again", async () => {
    const { zeke, user, main } = await start({
      createDocAnswer: { status: "error", message: unreachable },
    });
    await user.click(within(main).getByRole("button", { name: "Whiteboard" }));
    expect((await within(main).findByRole("alert")).textContent).toBe(unreachable);
    await user.click(within(main).getByRole("button", { name: "Whiteboard" }));
    await waitFor(() => expect(createCalls(zeke)).toHaveLength(2));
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

  it("welcomes someone with no documents, but not while the list could not load", async () => {
    const { main } = await start({ docs: engineDocs([]) });
    expect(within(main).getByRole("heading", { name: "Welcome to Spaces" })).toBeTruthy();
    expect(within(main).queryByText("Pick up where you left off")).toBeNull();
    cleanup();

    const none = engineDocs([]);
    const { main: failed } = await start({
      docs: {
        ...none,
        workspace:
          none.workspace === null
            ? null
            : { ...none.workspace, status: "error", error: unreachable },
      },
    });
    expect(within(failed).getByRole("heading", { name: "What are you working on?" })).toBeTruthy();
  });
});

describe("the agent line", () => {
  it("opens a new Studio thread with the words in its message box, sending nothing", async () => {
    const { zeke, user, main } = await start();
    await user.type(agentLine(main), "  A plan for the offsite  {Enter}");
    const box = await screen.findByRole("textbox", { name: "Message Studio" });
    expect(box).toHaveProperty("value", "A plan for the offsite");
    await waitFor(() => expect(document.activeElement).toBe(box));
    expect(studioStore.getState().newChatProjectId).toBeNull();
    const names = zeke.studioCalls.map((call) => call.name);
    expect(names).not.toContain("createStudioChat");
    expect(names).not.toContain("startStudioRun");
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
    act(() => {
      studioStore.getState().actions.startNewChat(null);
      studioStore.getState().actions.setDraft(null, "Half a thought");
    });
    await user.type(agentLine(main), "A plan{Enter}");
    expect(await screen.findByRole("textbox", { name: "Message Studio" })).toHaveProperty(
      "value",
      "Half a thought\n\nA plan",
    );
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
