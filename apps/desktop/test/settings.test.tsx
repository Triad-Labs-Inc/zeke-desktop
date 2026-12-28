// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { WorkspacesViewEncoded } from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import {
  adaAccount,
  emptyMessages,
  emptyView,
  idleUpdates,
  installDialogShims,
  installedOnMac,
  stubZeke,
  systemAppearance,
  openWorkspaceSwitcher,
} from "./fakeZeke.tsx";
import { type ZoomView, zoomViewOf } from "../src/windowZoom.ts";

installDialogShims();

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const engine = { id: "w-engine", name: "Analytical Engine", role: "owner" } as const;
const mill = { id: "w-mill", name: "The Mill", role: "member" } as const;

/** Ada's two workspaces, the Analytical Engine on screen. */
const adaWorkspaces: WorkspacesViewEncoded = {
  _tag: "WorkspacesView",
  accounts: [{ accountId: adaAccount.id, status: "loaded", workspaces: [engine, mill] }],
  selected: { accountId: adaAccount.id, workspaceId: engine.id },
  notice: null,
};

const signedIn = { ...emptyView, accounts: [adaAccount] };

/** The Settings page, under its section's name. */
const settingsPage = (section: string) => screen.findByRole("main", { name: section });

/** The list of Settings sections. */
const sectionList = () => screen.getByRole("navigation", { name: "Settings sections" });

/** The row of the section `name` in that list. */
const row = (name: string) => within(sectionList()).getByRole("button", { name });

/** Every section row, in both groups, leaving out the workspace card between them. */
const sectionRows = () =>
  within(sectionList())
    .getAllByRole("list")
    .flatMap((list) => within(list).getAllByRole("button"));

describe("Opening and closing Settings", () => {
  it("opens at General with Ctrl+, and puts the focus on its title; pressing again keeps it open", async () => {
    stubZeke({ view: signedIn, workspaces: adaWorkspaces });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: engine.name });

    await user.keyboard("{Control>},{/Control}");
    const page = await settingsPage("General");
    expect(document.activeElement).toBe(within(page).getByRole("heading", { level: 1 }));
    expect(screen.queryByRole("complementary", { name: "Workspace" })).toBeNull();

    // The installed app's menu may see the same press: it never toggles.
    await user.keyboard("{Control>},{/Control}");
    expect(await settingsPage("General")).toBeTruthy();
  });

  it("opens with ⌘, on macOS, and not with Ctrl+, there", async () => {
    stubZeke({ view: signedIn, workspaces: adaWorkspaces, titleBar: "inset" });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: engine.name });

    await user.keyboard("{Control>},{/Control}");
    expect(screen.queryByRole("main", { name: "General" })).toBeNull();
    await user.keyboard("{Meta>},{/Meta}");
    expect(await settingsPage("General")).toBeTruthy();
  });

  it("opens at the section the menu's Settings… names, and ignores a name it does not know", async () => {
    const zeke = stubZeke({ view: signedIn, workspaces: adaWorkspaces });
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: engine.name });

    act(() => zeke.pushOpenSettings("nonsense"));
    act(() => zeke.pushOpenSettings({ section: "general" }));
    expect(screen.queryByRole("navigation", { name: "Settings sections" })).toBeNull();

    act(() => zeke.pushOpenSettings("accounts"));
    expect(await settingsPage("Accounts")).toBeTruthy();
    act(() => zeke.pushOpenSettings("general"));
    expect(await settingsPage("General")).toBeTruthy();
  });

  it("opens Studio at AI Accounts, listing each AI by the name people know it by", async () => {
    const zeke = stubZeke({ view: signedIn, workspaces: adaWorkspaces });
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: engine.name });

    act(() => zeke.pushOpenSettings("studio"));
    const page = await settingsPage("Studio");
    const accounts = await within(page).findByRole("list", { name: "AI Accounts" });
    expect(
      within(accounts)
        .getAllByRole("listitem")
        .map((item) => item.getAttribute("data-provider")),
    ).toEqual(["claude-code", "codex", "antigravity", "opencode", "pi"]);
    expect(accounts.textContent).toContain("Claude");
    expect(accounts.textContent).toContain("ChatGPT");
    expect(accounts.textContent).toContain("Antigravity");
    expect(accounts.textContent).toContain("OpenCode");
    expect(accounts.textContent).toContain("Pi");
    expect(within(page).getByRole("button", { name: "Refresh" })).toBeTruthy();
  });

  it("shows General, not an empty page, for a workspace's section with no workspace selected", async () => {
    const zeke = stubZeke({
      view: signedIn,
      workspaces: { ...adaWorkspaces, selected: null },
    });
    render(<App />);
    // No workspace on screen yet: the onboarding canvas, until Settings opens.
    await screen.findByText("Loading your workspaces…");
    act(() => zeke.pushOpenSettings("slack"));
    expect(await settingsPage("General")).toBeTruthy();
    expect(screen.queryByRole("main", { name: "Slack" })).toBeNull();
    // Back leaves it by its key here too.
    await userEvent.setup().keyboard("{Control>}[[{/Control}");
    await waitFor(() => expect(screen.queryByRole("main", { name: "General" })).toBeNull());
    expect(screen.getByText("Loading your workspaces…")).toBeTruthy();
  });

  it("returns to the page that was showing with Escape and with Back", async () => {
    stubZeke({ view: signedIn, workspaces: adaWorkspaces });
    const user = userEvent.setup();
    render(<App />);
    const invite = await screen.findByRole("button", { name: "Invite" });
    await user.click(invite);
    expect(screen.getByRole("heading", { level: 1, name: "Invite people" })).toBeTruthy();

    await user.keyboard("{Control>},{/Control}");
    await settingsPage("General");
    await user.keyboard("{Escape}");
    expect(await screen.findByRole("heading", { level: 1, name: "Invite people" })).toBeTruthy();
    expect(invite.getAttribute("aria-current")).toBe("page");

    await user.keyboard("{Control>},{/Control}");
    await settingsPage("General");
    await user.click(screen.getByRole("button", { name: `Back to ${engine.name}` }));
    expect(await screen.findByRole("heading", { level: 1, name: "Invite people" })).toBeTruthy();
  });

  it("gives the focus back to the very element that had it", async () => {
    stubZeke({ view: signedIn, workspaces: adaWorkspaces });
    const user = userEvent.setup();
    render(<App />);
    const newMessage = await screen.findByRole("button", { name: "New message" });
    act(() => newMessage.focus());
    expect(document.activeElement).toBe(newMessage);

    await user.keyboard("{Control>},{/Control}");
    await settingsPage("General");
    await user.click(screen.getByRole("button", { name: `Back to ${engine.name}` }));
    await waitFor(() => expect(screen.queryByRole("main", { name: "General" })).toBeNull());
    // The workspace's sidebar stayed mounted underneath: the same button, not a new one.
    expect(document.activeElement).toBe(newMessage);
  });

  it("does not open over a dialog, from the key or the menu, and keeps what was typed", async () => {
    const zeke = stubZeke({ view: signedIn, workspaces: adaWorkspaces });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Create or join" }));
    await user.click(await screen.findByRole("menuitem", { name: "Create a workspace" }));
    const dialog = await screen.findByRole("dialog", { name: "Create a workspace" });
    const field = within(dialog).getByRole("textbox", { name: "Workspace name" });
    await user.type(field, "Difference Engine");

    await user.keyboard("{Control>},{/Control}");
    act(() => zeke.pushOpenSettings("general"));
    expect(screen.queryByRole("navigation", { name: "Settings sections" })).toBeNull();
    expect(screen.getByRole("dialog", { name: "Create a workspace" })).toBe(dialog);
    expect(field).toHaveProperty("value", "Difference Engine");

    // Once the dialog has closed, both open Settings again.
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    act(() => zeke.pushOpenSettings("accounts"));
    expect(await settingsPage("Accounts")).toBeTruthy();
  });

  it("closes only the confirmation when Escape is pressed over Settings", async () => {
    const zeke = stubZeke({
      view: signedIn,
      workspaces: adaWorkspaces,
      messages: {
        ...emptyMessages,
        unsentCounts: [
          {
            accountId: adaAccount.id,
            workspaceId: engine.id,
            channelId: "c-general",
            waiting: 1,
            notSent: 0,
            gone: 0,
          },
        ],
      },
    });
    const user = userEvent.setup();
    render(<App />);
    act(() => zeke.pushOpenSettings("accounts"));
    const page = await settingsPage("Accounts");

    await user.click(within(page).getByRole("button", { name: `Sign out ${adaAccount.email}` }));
    expect(await screen.findByRole("alertdialog")).toBeTruthy();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(screen.getByRole("main", { name: "Accounts" })).toBe(page);
    expect(zeke.calls).toEqual([]);

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("main", { name: "Accounts" })).toBeNull());
  });

  it("closes when a workspace is picked in the rail, and shows that workspace", async () => {
    const zeke = stubZeke({
      view: signedIn,
      workspaces: adaWorkspaces,
      answerWorkspaces: {
        selectWorkspace: {
          ...adaWorkspaces,
          selected: { accountId: adaAccount.id, workspaceId: mill.id },
        },
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: engine.name });
    act(() => zeke.pushOpenSettings("general"));
    await settingsPage("General");

    const switcher = await openWorkspaceSwitcher(user);
    await user.click(within(switcher).getByRole("menuitem", { name: mill.name }));
    expect(await screen.findByRole("heading", { level: 2, name: mill.name })).toBeTruthy();
    expect(screen.queryByRole("navigation", { name: "Settings sections" })).toBeNull();
    expect(zeke.workspaceCalls).toEqual([
      { name: "selectWorkspace", arguments: [adaAccount.id, mill.id] },
    ]);
  });

  it("closes when the selection moves without a click, as when an invite link is joined", async () => {
    const zeke = stubZeke({ view: signedIn, workspaces: adaWorkspaces });
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: engine.name });
    act(() => zeke.pushOpenSettings("general"));
    await settingsPage("General");

    act(() =>
      zeke.pushWorkspaces({
        ...adaWorkspaces,
        selected: { accountId: adaAccount.id, workspaceId: mill.id },
      }),
    );
    expect(await screen.findByRole("heading", { level: 2, name: mill.name })).toBeTruthy();
    expect(screen.queryByRole("main", { name: "General" })).toBeNull();

    // Going back to the first workspace does not bring Settings back.
    act(() => zeke.pushWorkspaces(adaWorkspaces));
    expect(await screen.findByRole("heading", { level: 2, name: engine.name })).toBeTruthy();
    expect(screen.queryByRole("navigation", { name: "Settings sections" })).toBeNull();
  });

  it("stays on Accounts when the selection moves, as when signing out moves it", async () => {
    const zeke = stubZeke({ view: signedIn, workspaces: adaWorkspaces });
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: engine.name });
    act(() => zeke.pushOpenSettings("accounts"));
    await settingsPage("Accounts");

    act(() =>
      zeke.pushWorkspaces({
        ...adaWorkspaces,
        selected: { accountId: adaAccount.id, workspaceId: mill.id },
      }),
    );
    expect(await screen.findByRole("button", { name: `Back to ${mill.name}` })).toBeTruthy();
    expect(screen.getByRole("main", { name: "Accounts" })).toBeTruthy();
  });

  it("gives the focus back when the selection moves while Settings has it", async () => {
    const zeke = stubZeke({ view: signedIn, workspaces: adaWorkspaces });
    const user = userEvent.setup();
    render(<App />);
    const newMessage = await screen.findByRole("button", { name: "New message" });
    act(() => newMessage.focus());
    await user.keyboard("{Control>},{/Control}");
    const page = await settingsPage("General");
    expect(document.activeElement).toBe(within(page).getByRole("heading", { level: 1 }));

    act(() =>
      zeke.pushWorkspaces({
        ...adaWorkspaces,
        selected: { accountId: adaAccount.id, workspaceId: mill.id },
      }),
    );
    expect(await screen.findByRole("heading", { level: 2, name: mill.name })).toBeTruthy();
    expect(document.activeElement).toBe(newMessage);
  });

  it("stays open when the first answer with the workspaces arrives after it opened", async () => {
    const firstAnswer = Promise.withResolvers<WorkspacesViewEncoded>();
    const zeke = stubZeke({
      view: signedIn,
      workspaces: adaWorkspaces,
      getWorkspaces: () => firstAnswer.promise,
    });
    render(<App />);
    act(() => zeke.pushOpenSettings("general"));
    await settingsPage("General");

    await act(async () => firstAnswer.resolve(adaWorkspaces));
    expect(screen.getByRole("button", { name: `Back to ${engine.name}` })).toBeTruthy();
    expect(screen.getByRole("main", { name: "General" })).toBeTruthy();
  });
});

describe("The Settings sidebar", () => {
  it("names the way back after the workspace, lists the sections and marks the one shown", async () => {
    const zeke = stubZeke({ view: signedIn, workspaces: adaWorkspaces });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: engine.name });
    act(() => zeke.pushOpenSettings("general"));
    await settingsPage("General");

    const sidebar = screen.getByRole("complementary", { name: "Settings" });
    expect(within(sidebar).getByRole("button", { name: `Back to ${engine.name}` })).toBeTruthy();
    expect(within(sidebar).getByRole("heading", { name: "Settings" })).toBeTruthy();
    const rows = sectionRows();
    // The app's sections, then the selected workspace's, under "Workspace settings".
    expect(rows.map((each) => each.textContent)).toEqual([
      "General",
      "Appearance",
      "Notifications",
      "Accounts",
      // The private Studio's AI Accounts, thread titles and default permissions.
      "Studio",
      "Updates",
      // An owner's or admin's: workspace management and deletion.
      "Workspace",
      "Members",
      "Slack",
      // An owner's: the workspace's link previews.
      "Messages",
      // Everyone's but a guest's: the workspace's custom emoji.
      "Emoji",
      // An owner's or admin's: the workspace's public doc links.
      "Docs",
    ]);
    expect(rows.map((each) => each.getAttribute("aria-current"))).toEqual([
      "page",
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
    expect(within(sectionList()).getByRole("list", { name: "App" }).textContent).toBe(
      "GeneralAppearanceNotificationsAccountsStudioUpdates",
    );
    expect(
      within(sectionList()).getByRole("list", { name: "Workspace settings" }).textContent,
    ).toBe("WorkspaceMembersSlackMessagesEmojiDocs");

    await user.click(row("Accounts"));
    const page = await settingsPage("Accounts");
    expect(page.textContent).toContain("The Google accounts signed in to Zeke on this computer.");
    expect(row("Accounts").getAttribute("aria-current")).toBe("page");
    expect(row("General").getAttribute("aria-current")).toBeNull();
    // Moving between sections leaves the focus in the list.
    expect(document.activeElement).toBe(row("Accounts"));
  });

  it("moves between the rows with the arrow keys, Home and End", async () => {
    const zeke = stubZeke({ view: signedIn, workspaces: adaWorkspaces });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: engine.name });
    act(() => zeke.pushOpenSettings("general"));
    await settingsPage("General");

    row("General").focus();
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(row("Appearance"));
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(row("Notifications"));
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(row("Accounts"));
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(row("Studio"));
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(row("Updates"));
    // On into the workspace's group, whose last row stays the last.
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(row("Workspace"));
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(row("Members"));
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(row("Slack"));
    // The workspace card between the groups is for Tab, not the arrows.
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(row("Messages"));
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(row("Emoji"));
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(row("Docs"));
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(row("Docs"));
    await user.keyboard(
      "{ArrowUp}{ArrowUp}{ArrowUp}{ArrowUp}{ArrowUp}{ArrowUp}{ArrowUp}{ArrowUp}{ArrowUp}{ArrowUp}{ArrowUp}",
    );
    expect(document.activeElement).toBe(row("General"));
    await user.keyboard("{Home}");
    expect(document.activeElement).toBe(row("General"));
    await user.keyboard("{End}");
    expect(document.activeElement).toBe(row("Docs"));
    await user.keyboard(
      "{ArrowUp}{ArrowUp}{ArrowUp}{ArrowUp}{ArrowUp}{ArrowUp}{ArrowUp}{ArrowUp}{Enter}",
    );
    expect(await settingsPage("Accounts")).toBeTruthy();
  });

  it("keeps the one Update ready card at the column's foot", async () => {
    const zeke = stubZeke({
      view: signedIn,
      workspaces: adaWorkspaces,
      updates: { ...idleUpdates, status: "ready", newVersion: "0.2.0" },
    });
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: engine.name });
    act(() => zeke.pushOpenSettings("general"));
    await settingsPage("General");

    expect(screen.getAllByRole("heading", { name: "Update ready" })).toHaveLength(1);
    expect(screen.queryByRole("complementary", { name: "Workspace" })).toBeNull();
  });
});

describe("Settings' Appearance section", () => {
  it("names the theme after its row and checks the chosen theme", async () => {
    const zeke = stubZeke({ view: signedIn });
    render(<App />);
    act(() => zeke.pushOpenSettings("appearance"));
    const page = await settingsPage("Appearance");

    expect(within(page).getByRole("heading", { level: 2, name: "Theme" })).toBeTruthy();
    const group = within(page).getByRole("radiogroup", { name: "Theme" });
    const radios = within(group).getAllByRole("radio");
    expect(radios.map((radio) => radio.getAttribute("aria-label"))).toEqual([
      "System",
      "Light",
      "Dark",
    ]);
    const system = within(group).getByRole("radio", { name: "System" });
    await waitFor(() => expect(system.getAttribute("aria-checked")).toBe("true"));
    // The chosen picture says Active; the others their quiet word.
    expect(within(system).getByText("Active")).toBeTruthy();
    expect(within(group).getByRole("radio", { name: "Light" }).textContent).toBe("LightPaper");
    expect(within(group).getByRole("radio", { name: "Dark" }).textContent).toBe("DarkCharcoal");
    expect(page.textContent).toContain("How Zeke looks on this computer only.");
  });

  it("chooses a theme with a click and with the arrow keys", async () => {
    const zeke = stubZeke({ view: signedIn });
    const user = userEvent.setup();
    render(<App />);
    act(() => zeke.pushOpenSettings("appearance"));
    const page = await settingsPage("Appearance");

    const group = within(page).getByRole("radiogroup", { name: "Theme" });
    await user.click(within(group).getByRole("radio", { name: "Dark" }));
    expect(zeke.appearanceCalls).toEqual([{ name: "setTheme", theme: "dark" }]);
    const dark = within(group).getByRole("radio", { name: "Dark" });
    await waitFor(() => expect(dark.getAttribute("aria-checked")).toBe("true"));
    expect(within(dark).getByText("Active")).toBeTruthy();
    expect(within(group).queryAllByText("Active")).toHaveLength(1);

    // Arrow keys wrap, as in any radio group: from Dark to System.
    dark.focus();
    await user.keyboard("{ArrowRight}");
    expect(zeke.appearanceCalls).toEqual([
      { name: "setTheme", theme: "dark" },
      { name: "setTheme", theme: "system" },
    ]);
  });

  it("chooses a font, with its name read for each sample", async () => {
    const zeke = stubZeke({ view: signedIn });
    const user = userEvent.setup();
    render(<App />);
    act(() => zeke.pushOpenSettings("appearance"));
    const page = await settingsPage("Appearance");

    const group = within(page).getByRole("radiogroup", { name: "Font" });
    expect(
      within(group)
        .getAllByRole("radio")
        .map((radio) => radio.getAttribute("aria-label")),
    ).toEqual(["Default", "OpenDyslexic", "Mono"]);
    await user.click(within(group).getByRole("radio", { name: "OpenDyslexic" }));
    expect(zeke.appearanceCalls).toEqual([{ name: "setFont", font: "opendyslexic" }]);
    await waitFor(() =>
      expect(
        within(group).getByRole("radio", { name: "OpenDyslexic" }).getAttribute("aria-checked"),
      ).toBe("true"),
    );
  });

  it("zooms the window, and follows a zoom from the menu", async () => {
    const zeke = stubZeke({ view: signedIn });
    const user = userEvent.setup();
    render(<App />);
    act(() => zeke.pushOpenSettings("appearance"));
    const page = await settingsPage("Appearance");

    const group = await within(page).findByRole("group", { name: "Size of everything" });
    const shown = () => within(group).getByRole("status").textContent;
    expect(shown()).toBe("100%");
    await user.click(within(group).getByRole("button", { name: "Zoom in" }));
    await waitFor(() => expect(shown()).toBe("110%"));
    const isDisabled = (name: string) =>
      within(group).getByRole("button", { name }).getAttribute("aria-disabled") === "true";
    act(() => zeke.pushZoomLevel(3));
    await waitFor(() => expect(shown()).toBe("173%"));
    expect(isDisabled("Zoom in")).toBe(true);
    act(() => zeke.pushZoomLevel(-0.5));
    await waitFor(() => expect(shown()).toBe("91%"));
    // The last press leaves the button its focus, though it does nothing more.
    await user.click(within(group).getByRole("button", { name: "Zoom out" }));
    await waitFor(() => expect(shown()).toBe("83%"));
    expect(isDisabled("Zoom out")).toBe(true);
    expect(document.activeElement).toBe(within(group).getByRole("button", { name: "Zoom out" }));
    await user.click(within(group).getByRole("button", { name: "Reset" }));
    await waitFor(() => expect(shown()).toBe("100%"));
  });

  it("shows the newest zoom when an older answer comes late", async () => {
    const zeke = stubZeke({ view: signedIn });
    const slow = Promise.withResolvers<ZoomView>();
    render(<App />);
    act(() => zeke.pushOpenSettings("appearance"));
    const page = await settingsPage("Appearance");
    const group = await within(page).findByRole("group", { name: "Size of everything" });

    vi.spyOn(window.zeke, "getZoom").mockReturnValueOnce(slow.promise);
    act(() => zeke.pushZoomLevel(1));
    act(() => zeke.pushZoomLevel(2));
    await waitFor(() => expect(within(group).getByRole("status").textContent).toBe("144%"));
    await act(async () => slow.resolve(zoomViewOf(1)));
    expect(within(group).getByRole("status").textContent).toBe("144%");
  });

  it("moves the chosen theme when the menu bar chooses one, and shows the notice", async () => {
    const zeke = stubZeke({ view: signedIn });
    render(<App />);
    act(() => zeke.pushOpenSettings("appearance"));
    const page = await settingsPage("Appearance");

    act(() =>
      zeke.pushAppearance({ ...systemAppearance, theme: "light", notice: "Could not save." }),
    );
    const group = within(page).getByRole("radiogroup", { name: "Theme" });
    expect(within(group).getByRole("radio", { name: "Light" }).getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(within(page).getByRole("alert").textContent).toBe("Could not save.");
    expect(zeke.appearanceCalls).toEqual([]);
  });
});

/** Opens Settings at General and resolves to the Desktop group, once its macOS rows are drawn. */
const openMacGroup = async (zeke: ReturnType<typeof stubZeke>) => {
  act(() => zeke.pushOpenSettings("general"));
  const page = await settingsPage("General");
  const group = await within(page).findByRole("region", { name: "Desktop" });
  await within(group).findByRole("switch", { name: "Keep Zeke running when the window is closed" });
  return group;
};

describe("The account menu's Font", () => {
  it("chooses a font without leaving the page", async () => {
    const zeke = stubZeke();
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("button", { name: "Continue with Google" });
    await user.click(screen.getByRole("button", { name: "Account menu" }));
    await user.click(await screen.findByRole("menuitem", { name: /^Font/ }));
    const fonts = await screen.findByRole("menu", { name: /^Font/ });
    expect(
      within(fonts).getByRole("menuitemradio", { name: "Default" }).getAttribute("aria-checked"),
    ).toBe("true");
    await user.click(within(fonts).getByRole("menuitemradio", { name: "Mono" }));
    expect(zeke.appearanceCalls).toEqual([{ name: "setFont", font: "mono" }]);
  });
});

describe("Settings' Desktop group", () => {
  it("shows only spellcheck off macOS", async () => {
    const zeke = stubZeke({ view: signedIn });
    render(<App />);
    act(() => zeke.pushOpenSettings("general"));
    const page = await settingsPage("General");
    await waitFor(() => expect(zeke.macOptionCalls).toContainEqual({ name: "getMacOptions" }));
    const group = within(page).getByRole("region", { name: "Desktop" });
    expect(within(group).getAllByRole("switch")).toHaveLength(1);
    expect(
      within(group).getByRole("switch", { name: "Spellcheck in message composer" }),
    ).toBeTruthy();
  });

  it("shows the macOS switches, named after their rows and described by their lines", async () => {
    const zeke = stubZeke({ view: signedIn, macOptions: installedOnMac });
    render(<App />);
    const group = await openMacGroup(zeke);

    const atLogin = within(group).getByRole("switch", { name: "Launch Zeke when you log in" });
    expect(atLogin.getAttribute("aria-checked")).toBe("false");
    expect(atLogin.hasAttribute("disabled")).toBe(false);
    expect(atLogin.getAttribute("aria-describedby")).not.toBeNull();
    expect(
      document.getElementById(atLogin.getAttribute("aria-describedby") ?? "")?.textContent,
    ).toBe("So messages and notifications are there from the start.");

    const keepRunning = within(group).getByRole("switch", {
      name: "Keep Zeke running when the window is closed",
    });
    expect(keepRunning.getAttribute("aria-checked")).toBe("true");
    expect(
      document.getElementById(keepRunning.getAttribute("aria-describedby") ?? "")?.textContent,
    ).toBe("Notifications keep arriving. Quit from the Dock or with ⌘Q.");

    const scene = within(group).getByRole("switch", { name: "Hide messages in Mission Control" });
    expect(scene.getAttribute("aria-checked")).toBe("true");
    expect(document.getElementById(scene.getAttribute("aria-describedby") ?? "")?.textContent).toBe(
      "Swipe up and Zeke shows whether anything needs you instead.",
    );
  });

  it("turns each option on and off with its switch", async () => {
    const zeke = stubZeke({ view: signedIn, macOptions: installedOnMac });
    const user = userEvent.setup();
    render(<App />);
    const group = await openMacGroup(zeke);

    const atLogin = within(group).getByRole("switch", { name: "Launch Zeke when you log in" });
    await user.click(atLogin);
    await waitFor(() => expect(atLogin.getAttribute("aria-checked")).toBe("true"));
    const keepRunning = within(group).getByRole("switch", {
      name: "Keep Zeke running when the window is closed",
    });
    await user.click(keepRunning);
    await waitFor(() => expect(keepRunning.getAttribute("aria-checked")).toBe("false"));
    const scene = within(group).getByRole("switch", { name: "Hide messages in Mission Control" });
    await user.click(scene);
    await waitFor(() => expect(scene.getAttribute("aria-checked")).toBe("false"));
    expect(zeke.macOptionCalls.filter((call) => call.name !== "getMacOptions")).toEqual([
      { name: "setOpenAtLogin", on: true },
      { name: "setKeepRunning", on: false },
      { name: "setMissionControlScene", on: false },
    ]);
  });

  it("disables the login switch in a development run, and says why", async () => {
    const zeke = stubZeke({
      view: signedIn,
      macOptions: { ...installedOnMac, canChangeOpenAtLogin: false },
    });
    const user = userEvent.setup();
    render(<App />);
    const group = await openMacGroup(zeke);

    const atLogin = within(group).getByRole("switch", { name: "Launch Zeke when you log in" });
    expect(atLogin.hasAttribute("disabled")).toBe(true);
    expect(
      document.getElementById(atLogin.getAttribute("aria-describedby") ?? "")?.textContent,
    ).toContain("Only the installed app can open at login.");
    await user.click(atLogin);
    expect(zeke.macOptionCalls.filter((call) => call.name !== "getMacOptions")).toEqual([]);
    // Keeping Zeke running still works there.
    expect(
      within(group)
        .getByRole("switch", { name: "Keep Zeke running when the window is closed" })
        .hasAttribute("disabled"),
    ).toBe(false);
  });

  it("shows what macOS did, with the notice, when it refuses the login item", async () => {
    const zeke = stubZeke({
      view: signedIn,
      macOptions: installedOnMac,
      answerMacOptions: {
        setOpenAtLogin: { ...installedOnMac, notice: "macOS did not change this." },
      },
    });
    const user = userEvent.setup();
    render(<App />);
    const group = await openMacGroup(zeke);

    const atLogin = within(group).getByRole("switch", { name: "Launch Zeke when you log in" });
    await user.click(atLogin);
    expect((await screen.findByRole("alert")).textContent).toBe("macOS did not change this.");
    expect(atLogin.getAttribute("aria-checked")).toBe("false");
  });

  it("asks again when the window gets focus, and follows a pushed view", async () => {
    const zeke = stubZeke({ view: signedIn, macOptions: installedOnMac });
    render(<App />);
    const group = await openMacGroup(zeke);
    const asked = zeke.macOptionCalls.length;

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(zeke.macOptionCalls.length).toBe(asked + 1));

    act(() => zeke.pushMacOptions({ ...installedOnMac, openAtLogin: true }));
    expect(
      within(group)
        .getByRole("switch", { name: "Launch Zeke when you log in" })
        .getAttribute("aria-checked"),
    ).toBe("true");
  });

  it("shows nothing new when asking again on focus fails", async () => {
    const zeke = stubZeke({ view: signedIn, macOptions: installedOnMac });
    render(<App />);
    const group = await openMacGroup(zeke);
    const failed = vi.fn<typeof window.zeke.getMacOptions>(() =>
      Promise.reject(new Error("main process gone")),
    );
    window.zeke.getMacOptions = failed;
    vi.spyOn(console, "error").mockImplementation(() => {});

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(failed).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByRole("alert")).toBeNull();
    expect(within(group).getByRole("switch", { name: "Launch Zeke when you log in" })).toBeTruthy();
  });
});

describe("Settings with nobody signed in", () => {
  it("opens from the menu, chooses a theme, and offers Add account", async () => {
    const zeke = stubZeke();
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("button", { name: "Continue with Google" });

    await user.click(screen.getByRole("button", { name: "Account menu" }));
    await user.click(await screen.findByRole("menuitem", { name: "Settings" }));
    const general = await settingsPage("General");
    expect(screen.getByRole("button", { name: "Back" })).toBeTruthy();
    expect(general.textContent).toContain("Desktop behavior on this computer.");
    await user.click(row("Appearance"));
    const appearance = await settingsPage("Appearance");
    await user.click(within(appearance).getByRole("radio", { name: "Light" }));
    expect(zeke.appearanceCalls).toEqual([{ name: "setTheme", theme: "light" }]);

    await user.click(row("Accounts"));
    const accounts = await settingsPage("Accounts");
    expect(accounts.textContent).toContain(
      "The Google accounts signed in to Zeke on this computer.",
    );
    expect(accounts.textContent).toContain("No accounts yet.");
    await user.click(within(accounts).getByRole("button", { name: "Add account" }));
    expect(zeke.calls).toEqual([{ name: "startSignIn" }]);

    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByRole("button", { name: "Continue with Google" })).toBeTruthy();
  });
});
