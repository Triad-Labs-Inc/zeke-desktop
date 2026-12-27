// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { MessagesViewEncoded, WorkspaceRole } from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { studioStore } from "../src/renderer/lib/studioStore.ts";
import {
  channelsView,
  engineId,
  general,
  oneAccount,
  slackView,
  workspacesAs,
} from "./channelFixtures.tsx";
import { emptyStudioSnapshot, type FakeStudioOptions } from "./fakeStudio.ts";
import { adaAccount, emptyMessages, installDialogShims, stubZeke } from "./fakeZeke.tsx";

installDialogShims();

afterEach(() => {
  cleanup();
  studioStore.getState().actions.resetForTests();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const alone = { ...general, memberCount: 1 };

const noMessages: MessagesViewEncoded = {
  ...emptyMessages,
  channel: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    channelId: alone.id,
    status: "loaded",
    messages: [],
    hasOlder: false,
    olderStatus: "idle",
    unsent: [],
    unsentReplies: [],
    thread: null,
    sendQueueStatus: "idle",
    queueFull: null,
    savedOnComputer: true,
    edits: [],
    deletes: [],
    editAvailability: "available",
    moderates: false,
    reactionFailures: [],
  },
};

const launch = ({
  enabled = true,
  role = "owner",
  memberCount = 1,
  studioHandlers = {},
}: {
  enabled?: boolean;
  role?: WorkspaceRole;
  memberCount?: number;
  studioHandlers?: FakeStudioOptions["studioHandlers"];
} = {}) => {
  const shown = { ...alone, memberCount };
  stubZeke({
    view: oneAccount,
    workspaces: workspacesAs(role),
    channels: channelsView(shown, { channels: [shown] }),
    messages: noMessages,
    slack: slackView(false),
    studioSnapshot: {
      ...emptyStudioSnapshot({ accountId: adaAccount.id, workspaceId: engineId }),
      enabled,
    },
    studioHandlers,
  });
  return { ...render(<App />), user: userEvent.setup() };
};
const soloCard = () => screen.findByRole("region", { name: "You’re the first one here" });
const welcome = () => screen.findByRole("heading", { name: "Welcome to #general" });

const buttonsOf = (card: HTMLElement) =>
  within(card)
    .getAllByRole("button")
    .map((button) => button.getAttribute("aria-label") ?? button.textContent);

describe("an empty #general with nobody else in it", () => {
  it("offers Studio first, then inviting, with Slack underneath", async () => {
    const { user } = launch();
    const card = await soloCard();
    expect(buttonsOf(card)).toEqual(["Dismiss", "Try Studio", "Invite teammates", "Connect Slack"]);
    expect(card.textContent).toContain(
      "Start working privately with your AI in Studio, or invite your teammates to join you here.",
    );
    await user.click(within(card).getByRole("button", { name: "Try Studio" }));
    // Studio as its place in the rail opens it: setup first, where it was never set up.
    expect(await screen.findByRole("region", { name: "Set up Studio" })).toBeTruthy();
  });

  it("goes to the Invite page", async () => {
    const { user } = launch();
    await user.click(within(await soloCard()).getByRole("button", { name: "Invite teammates" }));
    expect(await screen.findByRole("heading", { level: 1, name: /Invite/ })).toBeTruthy();
  });

  it("only invites where Studio is off", async () => {
    launch({ enabled: false });
    const card = await soloCard();
    expect(buttonsOf(card)).toEqual(["Dismiss", "Invite teammates", "Connect Slack"]);
    expect(card.textContent).not.toContain("Studio");
  });

  it("shows the welcome, with no button to press, while Studio cannot say whether it is on", async () => {
    launch({ studioHandlers: { getStudioSnapshot: () => Promise.reject(new Error("Not yet")) } });
    expect(await welcome()).toBeTruthy();
    await waitFor(() => expect(studioStore.getState().snapshotError).not.toBeNull());
    expect(screen.getByRole("heading", { name: "Welcome to #general" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "You’re the first one here" })).toBeNull();
  });

  it("stays away once dismissed, the next time too", async () => {
    const { user, unmount } = launch();
    await user.click(within(await soloCard()).getByRole("button", { name: "Dismiss" }));
    expect(await welcome()).toBeTruthy();
    unmount();
    launch();
    expect(await welcome()).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try Studio" })).toBeNull();
  });

  it.each([
    ["a member, who may not invite", { role: "member" as const }],
    ["an owner whose team has joined", { memberCount: 2 }],
  ])("welcomes %s without the card", async (_who, options) => {
    launch(options);
    expect(await welcome()).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try Studio" })).toBeNull();
  });
});
