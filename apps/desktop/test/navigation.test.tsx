// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { ChannelsViewEncoded, MessagesViewEncoded, WorkspacesViewEncoded } from "@zeke/shared";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { TitleBar } from "../src/renderer/components/title-bar.tsx";
import { useChannels } from "../src/renderer/lib/useChannels.ts";
import { useDocs } from "../src/renderer/lib/useDocs.ts";
import { useWorkspacePage } from "../src/renderer/lib/useWorkspacePage.ts";
import { useWorkspaces } from "../src/renderer/lib/useWorkspaces.ts";
import { findSelectedEntry } from "../src/renderer/lib/workspaces.ts";
import {
  adaAccount,
  emptyChannels,
  emptyMessages,
  emptyView,
  emptyWorkspaces,
  installDialogShims,
  openAccountsSettings,
  openMembers,
  stubZeke,
} from "./fakeZeke.tsx";

/*
 * The shell's navigation: the title bar's Back, Forward, Recents and
 * Search, and the rail's places, each workspace with its own history.
 */

installDialogShims();

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  // The quick switcher's recents, kept per workspace.
  localStorage.clear();
});

const oneAccount = { ...emptyView, accounts: [adaAccount] };
const engineId = "w-engine";
const compilersId = "w-compilers";

const workspacesOn = (workspaceId: string): WorkspacesViewEncoded => ({
  ...emptyWorkspaces,
  accounts: [
    {
      accountId: adaAccount.id,
      status: "loaded",
      workspaces: [
        { id: engineId, name: "Analytical Engine", role: "owner" },
        { id: compilersId, name: "Compilers", role: "member" },
      ],
    },
  ],
  selected: { accountId: adaAccount.id, workspaceId },
});

type WorkspaceChannels = NonNullable<ChannelsViewEncoded["workspace"]>;
type ChannelEncoded = WorkspaceChannels["channels"][number];

const channel = (id: string, name: string): ChannelEncoded => ({
  id,
  name,
  visibility: "public",
  isGeneral: name === "general",
  isInChannel: true,
  isCreator: false,
  memberCount: 3,
  conversation: null,
});

const withGrace: ChannelEncoded = {
  id: "d-grace",
  name: "",
  visibility: "private",
  isGeneral: false,
  isInChannel: true,
  isCreator: false,
  memberCount: 2,
  conversation: {
    people: [
      { userId: adaAccount.id, name: "Ada Lovelace", isYou: true, isInWorkspace: true },
      { userId: "u-grace", name: "Grace Hopper", isYou: false, isInWorkspace: true },
    ],
    isNotes: false,
    lastEntryAt: null,
  },
};

const general = channel("c-general", "general");
const design = channel("c-design", "design");
const ideas = channel("c-ideas", "ideas");

const channelsOf = (
  workspaceId: string,
  channels: ReadonlyArray<ChannelEncoded>,
  selectedChannelId: string,
): ChannelsViewEncoded => ({
  ...emptyChannels,
  workspace: {
    accountId: adaAccount.id,
    workspaceId,
    status: "loaded",
    channels: [...channels],
    selectedChannelId,
    viewedChannel: null,
    people: null,
    browse: null,
    candidates: null,
  },
});

const engineChannels = channelsOf(engineId, [general, design, ideas, withGrace], "c-general");
const compilersChannels = channelsOf(compilersId, [channel("c-lexers", "lexers")], "c-lexers");

/** The window on the Analytical Engine, with a main process that selects any listed channel. */
function renderEngine() {
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesOn(engineId),
    channels: engineChannels,
    selectsListedChannels: true,
  });
  render(<App />);
  return zeke;
}

/** The channels the window asked the main process to select, in order. */
const selectedIds = (zeke: ReturnType<typeof stubZeke>) =>
  zeke.channelCalls
    .filter((call) => call.name === "selectChannel")
    .map((call) => call.arguments[2]);

const sidebar = () => screen.getByRole("complementary", { name: "Workspace" });
const places = () => screen.getByRole("navigation", { name: "Places" });
const placeButton = (name: string) => within(places()).getByRole("button", { name });
const isCurrent = (element: HTMLElement) => element.getAttribute("aria-current") === "page";
const backButton = () => screen.getByRole("button", { name: "Go back" });
const forwardButton = () => screen.getByRole("button", { name: "Go forward" });
const isOff = (button: HTMLElement) => button.getAttribute("aria-disabled") === "true";
const currentChannel = () =>
  within(sidebar())
    .getAllByRole("button")
    .find(isCurrent)
    // A channel's "#" is its icon's.
    ?.textContent?.replace(/^#/, "");
const pickInSidebar = (user: ReturnType<typeof userEvent.setup>, name: string | RegExp) =>
  user.click(within(sidebar()).getByRole("button", { name }));

async function openSearch(
  user: ReturnType<typeof userEvent.setup>,
  workspace = "Analytical Engine",
) {
  await user.click(await screen.findByRole("button", { name: `Search ${workspace}` }));
  const dialog = await screen.findByRole("dialog", { name: `Search ${workspace}` });
  const field = within(dialog).getByRole("combobox", { name: "Jump to a channel or person" });
  await waitFor(() => expect(document.activeElement).toBe(field));
  return { dialog, field };
}

/**
 * The places and people matched, without the closing "Search all messages
 * & files" row: a channel's `#` included and a person's initial (their
 * avatar) left out.
 */
const matchNames = (dialog: HTMLElement) =>
  within(within(dialog).getByRole("listbox", { name: "Matches" }))
    .queryAllByRole("option")
    .filter((option) => !(option.textContent ?? "").startsWith("Search all messages"))
    .map((option) => {
      const words = option.cloneNode(true);
      if (!(words instanceof HTMLElement)) {
        return null;
      }
      for (const avatar of words.querySelectorAll('[data-slot="avatar"]')) avatar.remove();
      return words.textContent;
    });

async function openRecents(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "Recents" }));
  return screen.findByRole("menu", { name: "Recents" });
}

describe("Back and Forward", () => {
  it("walk the channels and places visited, and a new visit drops what was ahead", async () => {
    const zeke = renderEngine();
    const user = userEvent.setup();
    await waitFor(() => expect(currentChannel()).toBe("general"));
    expect(isOff(backButton())).toBe(true);
    expect(isOff(forwardButton())).toBe(true);

    await pickInSidebar(user, "design");
    await waitFor(() => expect(currentChannel()).toBe("design"));
    await user.click(placeButton("Inbox"));
    expect(await screen.findByRole("main", { name: "Inbox" })).toBeTruthy();
    expect(isCurrent(placeButton("Inbox"))).toBe(true);

    await user.click(backButton());
    await waitFor(() => expect(currentChannel()).toBe("design"));
    expect(isCurrent(placeButton("Home"))).toBe(true);
    await user.click(backButton());
    await waitFor(() => expect(currentChannel()).toBe("general"));
    expect(isOff(backButton())).toBe(true);
    expect(isOff(forwardButton())).toBe(false);

    await user.click(forwardButton());
    await waitFor(() => expect(currentChannel()).toBe("design"));
    // Going back and forth asked for each stop's channel, and recorded no stop of its own.
    expect(selectedIds(zeke)).toEqual(["c-design", "c-general", "c-design"]);
    expect(isOff(forwardButton())).toBe(false);

    await user.click(placeButton("Invite"));
    expect(await screen.findByRole("heading", { level: 1, name: "Invite people" })).toBeTruthy();
    expect(isOff(forwardButton())).toBe(true);
    await user.click(backButton());
    await waitFor(() => expect(currentChannel()).toBe("design"));
  });

  it("return to Inbox when a different channel is opened from Inbox", async () => {
    renderEngine();
    const user = userEvent.setup();
    await waitFor(() => expect(currentChannel()).toBe("general"));
    await pickInSidebar(user, "design");
    await waitFor(() => expect(currentChannel()).toBe("design"));
    await user.click(placeButton("Inbox"));
    expect(await screen.findByRole("main", { name: "Inbox" })).toBeTruthy();

    // The Inbox's list takes the sidebar's place: search opens another channel.
    const { field } = await openSearch(user);
    await user.type(field, "ideas");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(currentChannel()).toBe("ideas"));
    await user.click(backButton());
    expect(await screen.findByRole("main", { name: "Inbox" })).toBeTruthy();
  });

  it("answer ⌘[ and ⌘] (Ctrl here), and do nothing at either end", async () => {
    renderEngine();
    const user = userEvent.setup();
    await waitFor(() => expect(currentChannel()).toBe("general"));
    expect(backButton().getAttribute("aria-keyshortcuts")).toBe("Control+[");
    expect(forwardButton().getAttribute("aria-keyshortcuts")).toBe("Control+]");
    await user.keyboard("{Control>}[[{/Control}");
    expect(currentChannel()).toBe("general");

    await pickInSidebar(user, "design");
    await waitFor(() => expect(currentChannel()).toBe("design"));
    await user.keyboard("{Control>}[[{/Control}");
    await waitFor(() => expect(currentChannel()).toBe("general"));
    await user.keyboard("{Control>}]{/Control}");
    await waitFor(() => expect(currentChannel()).toBe("design"));
  });

  it("keep each workspace's history to itself, and Back works at once on returning", async () => {
    const zeke = renderEngine();
    const user = userEvent.setup();
    await waitFor(() => expect(currentChannel()).toBe("general"));
    await pickInSidebar(user, "design");
    await waitFor(() => expect(currentChannel()).toBe("design"));
    expect(isOff(backButton())).toBe(false);

    act(() => {
      zeke.pushWorkspaces(workspacesOn(compilersId));
      zeke.pushChannels(compilersChannels);
    });
    await waitFor(() => expect(currentChannel()).toBe("lexers"));
    // Nothing visited in the Engine is offered here.
    expect(isOff(backButton())).toBe(true);
    const recents = await openRecents(user);
    expect(
      within(recents)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual(["#lexers"]);
    await user.keyboard("{Escape}");

    // The workspaces arrive before the Engine's channels, as they do.
    act(() => zeke.pushWorkspaces(workspacesOn(engineId)));
    act(() =>
      zeke.pushChannels(channelsOf(engineId, [general, design, ideas, withGrace], "c-design")),
    );
    await waitFor(() => expect(currentChannel()).toBe("design"));
    expect(isOff(backButton())).toBe(false);
    expect(isOff(forwardButton())).toBe(true);
    // The first press goes back: no stop was recorded while the channels loaded.
    await user.click(backButton());
    await waitFor(() => expect(currentChannel()).toBe("general"));
    expect(isOff(backButton())).toBe(true);
    expect(isOff(forwardButton())).toBe(false);
  });

  it("keep place and Forward when returning to a workspace left outside Home", async () => {
    const zeke = renderEngine();
    const user = userEvent.setup();
    await waitFor(() => expect(currentChannel()).toBe("general"));
    await user.click(placeButton("DMs"));
    await pickInSidebar(user, /^Grace Hopper/);
    await waitFor(() => expect(currentChannel()).toMatch(/Grace Hopper/));
    await user.click(placeButton("Inbox"));
    await screen.findByRole("main", { name: "Inbox" });
    await user.click(backButton());
    await waitFor(() => expect(currentChannel()).toMatch(/Grace Hopper/));
    expect(isOff(forwardButton())).toBe(false);

    act(() => {
      zeke.pushWorkspaces(workspacesOn(compilersId));
      zeke.pushChannels(compilersChannels);
    });
    await waitFor(() => expect(currentChannel()).toBe("lexers"));

    act(() => zeke.pushWorkspaces(workspacesOn(engineId)));
    act(() =>
      zeke.pushChannels(channelsOf(engineId, [general, design, ideas, withGrace], "d-grace")),
    );
    await waitFor(() => expect(currentChannel()).toMatch(/Grace Hopper/));
    expect(isCurrent(placeButton("DMs"))).toBe(true);
    expect(isOff(forwardButton())).toBe(false);
    await user.click(forwardButton());
    expect(await screen.findByRole("main", { name: "Inbox" })).toBeTruthy();
  });

  it("skip a channel that has gone, and keep Forward", async () => {
    const zeke = renderEngine();
    const user = userEvent.setup();
    await waitFor(() => expect(currentChannel()).toBe("general"));
    await pickInSidebar(user, "design");
    await waitFor(() => expect(currentChannel()).toBe("design"));
    await pickInSidebar(user, "ideas");
    await waitFor(() => expect(currentChannel()).toBe("ideas"));
    await user.click(placeButton("Inbox"));
    await screen.findByRole("main", { name: "Inbox" });

    // Design is left (elsewhere, or deleted): the main process lists it no more.
    act(() => zeke.pushChannels(channelsOf(engineId, [general, ideas, withGrace], "c-ideas")));
    await user.click(backButton());
    await waitFor(() => expect(currentChannel()).toBe("ideas"));
    await user.click(backButton());
    await waitFor(() => expect(currentChannel()).toBe("general"));
    expect(isOff(backButton())).toBe(true);
    expect(selectedIds(zeke).filter((id) => id === "c-design")).toHaveLength(1);

    await user.click(forwardButton());
    await waitFor(() => expect(currentChannel()).toBe("ideas"));
    await user.click(forwardButton());
    expect(await screen.findByRole("main", { name: "Inbox" })).toBeTruthy();
    expect(isOff(forwardButton())).toBe(true);
    // Recents forget it too.
    const recents = await openRecents(user);
    expect(within(recents).queryByRole("menuitem", { name: "#design" })).toBeNull();
  });

  it("step twice on two quick presses, before the first stop's channel arrives", async () => {
    const zeke = renderEngine();
    const user = userEvent.setup();
    await waitFor(() => expect(currentChannel()).toBe("general"));
    await pickInSidebar(user, "design");
    await waitFor(() => expect(currentChannel()).toBe("design"));
    await pickInSidebar(user, "ideas");
    await waitFor(() => expect(currentChannel()).toBe("ideas"));

    // Each press renders, and no answer from the main process comes in between.
    act(() => void fireEvent.click(backButton()));
    act(() => void fireEvent.click(backButton()));
    await waitFor(() => expect(currentChannel()).toBe("general"));
    expect(isOff(backButton())).toBe(true);
    expect(selectedIds(zeke)).toEqual(["c-design", "c-ideas", "c-design", "c-general"]);

    await user.click(forwardButton());
    await waitFor(() => expect(currentChannel()).toBe("design"));
    await user.click(forwardButton());
    await waitFor(() => expect(currentChannel()).toBe("ideas"));
    expect(isOff(forwardButton())).toBe(true);
  });

  it("keep Forward when Back reaches DMs with nothing picked while a conversation is selected", async () => {
    renderEngine();
    const user = userEvent.setup();
    await waitFor(() => expect(currentChannel()).toBe("general"));
    await user.click(placeButton("DMs"));
    await screen.findByRole("main", { name: "Direct messages" });
    await user.click(placeButton("Inbox"));
    await screen.findByRole("main", { name: "Inbox" });
    await user.click(placeButton("DMs"));
    await pickInSidebar(user, /^Grace Hopper/);
    await waitFor(() => expect(currentChannel()).toMatch(/Grace Hopper/));

    await user.click(backButton());
    await screen.findByRole("main", { name: "Inbox" });
    // DMs as it was left, with Grace still selected: her conversation shows.
    await user.click(backButton());
    await waitFor(() => expect(currentChannel()).toMatch(/Grace Hopper/));
    expect(isCurrent(placeButton("DMs"))).toBe(true);
    expect(isOff(forwardButton())).toBe(false);

    await user.click(forwardButton());
    expect(await screen.findByRole("main", { name: "Inbox" })).toBeTruthy();
    await user.click(forwardButton());
    await waitFor(() => expect(currentChannel()).toMatch(/Grace Hopper/));
    expect(isOff(forwardButton())).toBe(true);
  });

  it("close Settings, as every move in the workspace does", async () => {
    renderEngine();
    const user = userEvent.setup();
    await waitFor(() => expect(currentChannel()).toBe("general"));
    await pickInSidebar(user, "design");
    await waitFor(() => expect(currentChannel()).toBe("design"));

    // Back only closes it, and is itself again after that.
    await openAccountsSettings(user);
    await user.click(backButton());
    await waitFor(() => expect(screen.queryByRole("main", { name: "Accounts" })).toBeNull());
    expect(currentChannel()).toBe("design");
    await user.click(backButton());
    await waitFor(() => expect(currentChannel()).toBe("general"));

    await openAccountsSettings(user);
    await user.keyboard("{Control>}]{/Control}");
    await waitFor(() => expect(screen.queryByRole("main", { name: "Accounts" })).toBeNull());
    await waitFor(() => expect(currentChannel()).toBe("design"));
  });
});

describe("Recents", () => {
  it("lists the places visited in the workspace, newest first, and goes to one", async () => {
    const zeke = renderEngine();
    const user = userEvent.setup();
    await waitFor(() => expect(currentChannel()).toBe("general"));
    await pickInSidebar(user, "design");
    await waitFor(() => expect(currentChannel()).toBe("design"));
    await user.click(placeButton("Inbox"));
    await screen.findByRole("main", { name: "Inbox" });

    const recents = await openRecents(user);
    const entries = within(recents).getAllByRole("menuitem");
    expect(entries.map((entry) => entry.textContent)).toEqual(["Inbox", "#design", "#general"]);
    expect(entries[0]?.getAttribute("aria-current")).toBe("page");

    await user.click(within(recents).getByRole("menuitem", { name: "#general" }));
    await waitFor(() => expect(currentChannel()).toBe("general"));
    await waitFor(() => expect(screen.queryByRole("menu", { name: "Recents" })).toBeNull());
    expect(selectedIds(zeke)).toEqual(["c-design", "c-general"]);
    // A recent is a new stop: Back returns to the Inbox.
    await user.click(backButton());
    expect(await screen.findByRole("main", { name: "Inbox" })).toBeTruthy();
  });

  it("closes Settings when it goes to a place", async () => {
    renderEngine();
    const user = userEvent.setup();
    await waitFor(() => expect(currentChannel()).toBe("general"));
    await pickInSidebar(user, "design");
    await waitFor(() => expect(currentChannel()).toBe("design"));

    await openAccountsSettings(user);
    const recents = await openRecents(user);
    await user.click(within(recents).getByRole("menuitem", { name: "#general" }));
    await waitFor(() => expect(screen.queryByRole("main", { name: "Accounts" })).toBeNull());
    await waitFor(() => expect(currentChannel()).toBe("general"));
  });
});

describe("Search", () => {
  it("names the workspace with its shortcut, and jumps to a channel from the quick switcher", async () => {
    const zeke = renderEngine();
    const user = userEvent.setup();
    const search = await screen.findByRole("button", { name: "Search Analytical Engine" });
    expect(search.getAttribute("aria-keyshortcuts")).toBe("Control+K");
    expect(search.textContent).toContain("Ctrl+K");

    const { dialog, field } = await openSearch(user);
    await user.type(field, "des");
    expect(matchNames(dialog)).toEqual(["#design"]);
    await user.keyboard("{Enter}");
    await waitFor(() => expect(currentChannel()).toBe("design"));
    expect(selectedIds(zeke)).toEqual(["c-design"]);
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Search Analytical Engine" })).toBeNull(),
    );
  });

  it("opens with Ctrl+K, lists people too, and closes with Escape, typed text and all", async () => {
    renderEngine();
    const user = userEvent.setup();
    await screen.findByRole("button", { name: "Search Analytical Engine" });
    await user.keyboard("{Control>}k{/Control}");
    const dialog = await screen.findByRole("dialog", { name: "Search Analytical Engine" });
    const field = within(dialog).getByRole<HTMLInputElement>("combobox");
    await user.type(field, "grace");
    expect(within(dialog).getByRole("option", { name: "Grace Hopper" })).toBeTruthy();
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Search Analytical Engine" })).toBeNull(),
    );
  });

  it("walks the matches with the arrow keys, and Enter opens the highlighted one", async () => {
    const zeke = renderEngine();
    const user = userEvent.setup();
    await waitFor(() => expect(currentChannel()).toBe("general"));
    const { dialog } = await openSearch(user);
    // Nothing visited yet but the channel on screen: the rest of the workspace,
    // then the Browse channels action.
    expect(matchNames(dialog)).toEqual(["#design", "#ideas", "Grace Hopper", "Browse channels"]);
    await user.keyboard("{ArrowDown}");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(currentChannel()).toBe("ideas"));
    expect(selectedIds(zeke)).toEqual(["c-ideas"]);
  });

  it("opens empty each time, in this workspace and another", async () => {
    const zeke = renderEngine();
    const user = userEvent.setup();
    let { field, dialog } = await openSearch(user);
    await user.type(field, "des");
    expect(matchNames(dialog)).toEqual(["#design"]);
    // Closed with the text still in it.
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Search Analytical Engine" })).toBeNull(),
    );

    ({ field, dialog } = await openSearch(user));
    expect(field).toHaveProperty("value", "");
    expect(matchNames(dialog)).toHaveLength(4);
    await user.type(field, "gra");
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Search Analytical Engine" })).toBeNull(),
    );

    act(() => {
      zeke.pushWorkspaces(workspacesOn(compilersId));
      zeke.pushChannels(compilersChannels);
    });
    ({ field, dialog } = await openSearch(user, "Compilers"));
    expect(field).toHaveProperty("value", "");
    await user.type(field, "lex");
    expect(matchNames(dialog)).toEqual(["#lexers"]);
  });

  it("closes Settings when it opens a channel", async () => {
    renderEngine();
    const user = userEvent.setup();
    await waitFor(() => expect(currentChannel()).toBe("general"));
    await openAccountsSettings(user);
    const { field } = await openSearch(user);
    await user.type(field, "ideas{Enter}");
    await waitFor(() => expect(screen.queryByRole("main", { name: "Accounts" })).toBeNull());
    await waitFor(() => expect(currentChannel()).toBe("ideas"));
  });
});

describe("The title bar's keys", () => {
  it("stay quiet while a dialog is open", async () => {
    const zeke = renderEngine();
    const user = userEvent.setup();
    await waitFor(() => expect(currentChannel()).toBe("general"));
    await pickInSidebar(user, "design");
    await waitFor(() => expect(currentChannel()).toBe("design"));

    await openSearch(user);
    await user.keyboard("{Control>}[[{/Control}");
    await user.keyboard("{Control>}k{/Control}");
    expect(screen.getByRole("dialog", { name: "Search Analytical Engine" })).toBeTruthy();
    expect(selectedIds(zeke)).toEqual(["c-design"]);
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Search Analytical Engine" })).toBeNull(),
    );
    expect(currentChannel()).toBe("design");
  });
});

/** The title bar over docs and Settings, which the last line names. */
function TitleBarOverDocs() {
  const workspaces = useWorkspaces();
  const channels = useChannels();
  const entry = findSelectedEntry(workspaces.view);
  const docs = useDocs(entry);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const closeSettings = () => setSettingsOpen(false);
  const pages = useWorkspacePage(entry, channels, closeSettings);
  return (
    <>
      <TitleBar
        workspaces={workspaces}
        channels={channels}
        unread={undefined}
        pages={pages}
        docs={docs}
        closeSettings={settingsOpen ? closeSettings : null}
        onOpenSettings={() => setSettingsOpen(true)}
        hasConnectedAgents={false}
        hasConnections={false}
        onSearchWorkspace={pages.openSearch}
        sidebarShown
        onToggleSidebar={null}
      />
      <button
        type="button"
        onClick={() => {
          pages.go("docs");
          docs.open("the board");
        }}
      >
        Open the board
      </button>
      <button type="button" onClick={() => docs.openFromBoard("the plan")}>
        Open its card
      </button>
      <button type="button" onClick={() => setSettingsOpen(true)}>
        Open Settings
      </button>
      <p data-testid="shown">{`${settingsOpen ? "Settings over " : ""}${docs.openDocId}`}</p>
    </>
  );
}

describe("The rail's places", () => {
  it("DMs lists the direct messages alone, and shows a conversation once one is picked", async () => {
    renderEngine();
    const user = userEvent.setup();
    await waitFor(() => expect(currentChannel()).toBe("general"));
    await user.click(placeButton("DMs"));
    expect(isCurrent(placeButton("DMs"))).toBe(true);
    expect(within(sidebar()).queryByRole("heading", { name: "Channels" })).toBeNull();
    expect(within(sidebar()).getByRole("heading", { name: "Direct messages" })).toBeTruthy();
    // A channel, not a conversation, is selected: a quiet line instead.
    expect(await screen.findByRole("main", { name: "Direct messages" })).toBeTruthy();

    await pickInSidebar(user, /^Grace Hopper/);
    await waitFor(() => expect(currentChannel()).toMatch(/Grace Hopper/));
    expect(screen.queryByRole("main", { name: "Direct messages" })).toBeNull();
    expect(isCurrent(placeButton("DMs"))).toBe(true);

    await user.click(placeButton("Home"));
    expect(within(sidebar()).getByRole("heading", { name: "Channels" })).toBeTruthy();
  });

  it("Invite shows the Invite page, and Home goes back to the channel", async () => {
    renderEngine();
    const user = userEvent.setup();
    await waitFor(() => expect(currentChannel()).toBe("general"));
    await user.click(placeButton("Invite"));
    expect(await screen.findByRole("heading", { level: 1, name: "Invite people" })).toBeTruthy();
    expect(isCurrent(placeButton("Invite"))).toBe(true);
    await user.click(placeButton("Home"));
    await waitFor(() => expect(currentChannel()).toBe("general"));
  });

  it("Invite is a stop for Back and Forward, and Members, in Settings, is none", async () => {
    renderEngine();
    const user = userEvent.setup();
    await waitFor(() => expect(currentChannel()).toBe("general"));
    await user.click(
      within(await openMembers(user)).getByRole("button", { name: "Invite people" }),
    );
    expect(await screen.findByRole("heading", { level: 1, name: "Invite people" })).toBeTruthy();
    expect(screen.queryByRole("main", { name: "Members" })).toBeNull();
    await user.click(backButton());
    await waitFor(() => expect(currentChannel()).toBe("general"));
    expect(isOff(backButton())).toBe(true);
    await user.click(forwardButton());
    expect(await screen.findByRole("heading", { level: 1, name: "Invite people" })).toBeTruthy();

    // Members covers Invite, which is there again after it.
    await user.click(within(screen.getByRole("main")).getByRole("button", { name: /^Members/ }));
    expect(await screen.findByRole("main", { name: "Members" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Back to Analytical Engine" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Invite people" })).toBeTruthy();
    expect((await openRecents(user)).textContent).not.toContain("Members");
  });

  it("Back only closes Settings while it is open, and steps back after that", async () => {
    renderEngine();
    const user = userEvent.setup();
    await waitFor(() => expect(currentChannel()).toBe("general"));
    await user.click(placeButton("Inbox"));
    expect(await screen.findByRole("main", { name: "Inbox" })).toBeTruthy();
    await openMembers(user);
    await user.click(backButton());
    expect(await screen.findByRole("main", { name: "Inbox" })).toBeTruthy();
    expect(screen.queryByRole("main", { name: "Members" })).toBeNull();
    await user.click(backButton());
    await waitFor(() => expect(currentChannel()).toBe("general"));

    // At the first stop too, where Back has nowhere else to go.
    await openMembers(user);
    await user.keyboard("{Control>}[[{/Control}");
    await waitFor(() => expect(screen.queryByRole("main", { name: "Members" })).toBeNull());
    expect(currentChannel()).toBe("general");
    expect(isOff(backButton())).toBe(true);
  });

  it("Back under Settings leaves the doc opened from a whiteboard's card as it is", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesOn(engineId),
      channels: engineChannels,
      selectsListedChannels: true,
    });
    render(<TitleBarOverDocs />);
    const user = userEvent.setup();
    await screen.findByRole("button", { name: "Search Analytical Engine" });
    await user.click(screen.getByRole("button", { name: "Open the board" }));
    await user.click(screen.getByRole("button", { name: "Open its card" }));
    await user.click(screen.getByRole("button", { name: "Open Settings" }));
    expect(screen.getByTestId("shown").textContent).toBe("Settings over the plan");
    await user.click(backButton());
    expect(screen.getByTestId("shown").textContent).toBe("the plan");
    await user.click(backButton());
    expect(screen.getByTestId("shown").textContent).toBe("the board");
  });
});

/** A notification's click on `channelId`, its message not named (a plain reply's thread). */
const revealing = (channelId: string, id: number): MessagesViewEncoded => ({
  ...emptyMessages,
  channel: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    channelId,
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
    reveal: { messageId: null, id },
  },
});

describe("A notification's click", () => {
  it("for a channel shows it in Home, from DMs", async () => {
    const zeke = renderEngine();
    const user = userEvent.setup();
    await waitFor(() => expect(currentChannel()).toBe("general"));
    await user.click(placeButton("DMs"));
    await pickInSidebar(user, /^Grace Hopper/);
    await waitFor(() => expect(currentChannel()).toMatch(/Grace Hopper/));

    // The main process selects the channel, then asks for its message.
    act(() =>
      zeke.pushChannels(channelsOf(engineId, [general, design, ideas, withGrace], "c-design")),
    );
    act(() => zeke.pushMessages(revealing("c-design", 1)));
    await waitFor(() => expect(isCurrent(placeButton("Home"))).toBe(true));
    await waitFor(() => expect(currentChannel()).toBe("design"));
    expect(screen.queryByRole("main", { name: "Direct messages" })).toBeNull();
    expect(await screen.findByRole("heading", { level: 1, name: /design/ })).toBeTruthy();

    // Pressing Back goes straight back to Grace, without an empty DMs stop in between.
    await user.click(backButton());
    await waitFor(() => expect(currentChannel()).toMatch(/Grace Hopper/));
    expect(isCurrent(placeButton("DMs"))).toBe(true);
  });

  it("for the channel already selected behind DMs shows it in Home too", async () => {
    const zeke = renderEngine();
    const user = userEvent.setup();
    await waitFor(() => expect(currentChannel()).toBe("general"));
    await user.click(placeButton("DMs"));
    await screen.findByRole("main", { name: "Direct messages" });

    act(() => zeke.pushMessages(revealing("c-general", 2)));
    await waitFor(() => expect(isCurrent(placeButton("Home"))).toBe(true));
    expect(screen.queryByRole("main", { name: "Direct messages" })).toBeNull();
    await waitFor(() => expect(currentChannel()).toBe("general"));
  });

  it("for a conversation stays in DMs", async () => {
    const zeke = renderEngine();
    const user = userEvent.setup();
    await waitFor(() => expect(currentChannel()).toBe("general"));
    await user.click(placeButton("DMs"));
    await screen.findByRole("main", { name: "Direct messages" });

    act(() =>
      zeke.pushChannels(channelsOf(engineId, [general, design, ideas, withGrace], "d-grace")),
    );
    act(() => zeke.pushMessages(revealing("d-grace", 3)));
    await waitFor(() => expect(currentChannel()).toMatch(/Grace Hopper/));
    expect(isCurrent(placeButton("DMs"))).toBe(true);
  });
});

const browseRow = () => within(sidebar()).getByRole("button", { name: /^Browse channels/ });

describe("Browse channels", () => {
  it("opens from Search, marks its sidebar row, and Back returns to the channel", async () => {
    renderEngine();
    const user = userEvent.setup();
    await waitFor(() => expect(currentChannel()).toBe("general"));
    const { field, dialog } = await openSearch(user);
    await user.type(field, "browse");
    expect(matchNames(dialog)).toEqual(["Browse channels"]);
    await user.keyboard("{Enter}");

    expect(await screen.findByRole("main", { name: "Browse channels" })).toBeTruthy();
    expect(isCurrent(browseRow())).toBe(true);
    await user.click(backButton());
    await waitFor(() => expect(currentChannel()).toBe("general"));
    expect(isCurrent(browseRow())).toBe(false);
    await user.click(forwardButton());
    expect(await screen.findByRole("main", { name: "Browse channels" })).toBeTruthy();
  });

  it("is not offered in Search for a person query", async () => {
    renderEngine();
    const user = userEvent.setup();
    const { field, dialog } = await openSearch(user);
    await user.type(field, "@gr");
    expect(matchNames(dialog)).not.toContain("Browse channels");
  });
});
