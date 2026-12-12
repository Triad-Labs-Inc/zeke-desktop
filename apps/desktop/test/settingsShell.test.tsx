// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { WorkspaceRole, WorkspacesViewEncoded } from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { sectionAfterSwitch } from "../src/renderer/lib/settingsSections.ts";
import { adaAccount, emptyView, installDialogShims, stubZeke } from "./fakeZeke.tsx";

/*
 * J11's Settings shell: the rail's Settings gear, the sidebar's two
 * groups ("App" and "Workspace settings") with the workspace card that
 * switches workspace without leaving Settings, each role's sections, and
 * the reading measure of each section.
 */

installDialogShims();

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const engine = { id: "w-engine", name: "Analytical Engine", role: "owner" } as const;
const mill = { id: "w-mill", name: "The Mill", role: "member" } as const;
const loom = { id: "w-loom", name: "Fernhill Loom", role: "guest" } as const;

const signedIn = { ...emptyView, accounts: [adaAccount] };

/** Ada's workspaces, `workspaceId` on screen. */
const adaIn = (
  workspaceId: string,
  list: ReadonlyArray<{ id: string; name: string; role: WorkspaceRole }> = [engine, mill, loom],
): WorkspacesViewEncoded => ({
  _tag: "WorkspacesView",
  accounts: [{ accountId: adaAccount.id, status: "loaded", workspaces: [...list] }],
  selected: { accountId: adaAccount.id, workspaceId },
  notice: null,
});

const settingsPage = (section: string) => screen.findByRole("main", { name: section });
const sectionList = () => screen.getByRole("navigation", { name: "Settings sections" });
const row = (name: string) => within(sectionList()).getByRole("button", { name });
const workspaceRows = () =>
  within(within(sectionList()).getByRole("list", { name: "Workspace settings" }))
    .getAllByRole("button")
    .map((each) => each.textContent);
const railGear = () =>
  within(screen.getByRole("complementary", { name: "Zeke" })).getByRole("button", {
    name: "Settings",
  });

describe("The rail's Settings gear", () => {
  it("opens General, shows as the place on screen while open, and never toggles", async () => {
    stubZeke({ view: signedIn, workspaces: adaIn(engine.id) });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: engine.name });

    expect(railGear().getAttribute("aria-current")).toBeNull();
    expect(railGear().getAttribute("aria-keyshortcuts")).toBe("Control+,");
    await user.click(railGear());
    expect(await settingsPage("General")).toBeTruthy();
    expect(railGear().getAttribute("aria-current")).toBe("page");

    // Pressed again on another section, it stays there.
    await user.click(row("Accounts"));
    await settingsPage("Accounts");
    await user.click(railGear());
    expect(screen.getByRole("main", { name: "Accounts" })).toBeTruthy();

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("main", { name: "Accounts" })).toBeNull());
    expect(railGear().getAttribute("aria-current")).toBeNull();
  });

  it("names its shortcut in its tooltip, ⌘, on macOS", async () => {
    stubZeke({ view: signedIn, workspaces: adaIn(engine.id), titleBar: "inset" });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: engine.name });

    await user.hover(railGear());
    expect((await screen.findByRole("tooltip")).textContent).toBe("Settings · ⌘,");
    expect(railGear().getAttribute("aria-keyshortcuts")).toBe("Meta+,");
  });
});

describe("The Settings sidebar's groups", () => {
  it.each([
    ["owner", engine.id, ["Workspace", "Slack", "Messages", "Emoji", "Docs"]],
    ["admin", engine.id, ["Workspace", "Slack", "Messages", "Emoji", "Docs"]],
    ["member", mill.id, ["Slack", "Emoji"]],
    ["guest", loom.id, ["Slack"]],
  ] as const)("lists an %s's workspace sections, in order", async (role, workspaceId, rows) => {
    const list = [{ ...engine, role: role === "admin" ? "admin" : "owner" }, mill, loom] as const;
    const zeke = stubZeke({ view: signedIn, workspaces: adaIn(workspaceId, list) });
    render(<App />);
    act(() => zeke.pushOpenSettings("general"));
    await settingsPage("General");

    expect(within(sectionList()).getByRole("heading", { name: "App" })).toBeTruthy();
    expect(within(sectionList()).getByRole("heading", { name: "Workspace settings" })).toBeTruthy();
    expect(workspaceRows()).toEqual(rows);
  });

  it("has no Workspace settings with no workspace selected", async () => {
    const zeke = stubZeke({ view: signedIn, workspaces: { ...adaIn(engine.id), selected: null } });
    render(<App />);
    await screen.findByText("Loading your workspaces…");
    act(() => zeke.pushOpenSettings("general"));
    await settingsPage("General");

    expect(within(sectionList()).queryByRole("heading", { name: "Workspace settings" })).toBeNull();
    expect(within(sectionList()).getAllByRole("list")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Back" })).toBeTruthy();
  });

  it("shows a lone workspace as a card, not a button", async () => {
    const zeke = stubZeke({ view: signedIn, workspaces: adaIn(engine.id, [engine]) });
    render(<App />);
    act(() => zeke.pushOpenSettings("general"));
    await settingsPage("General");

    expect(within(sectionList()).queryByRole("button", { name: /Switch workspace/ })).toBeNull();
    expect(sectionList().textContent).toContain(`A${engine.name}Owner`);
  });
});

/** Opens Settings at `section` and the workspace card's list. */
const openSwitcher = async (
  zeke: ReturnType<typeof stubZeke>,
  user: ReturnType<typeof userEvent.setup>,
  section: "general" | "workspace" | "slack" | "messages" | "emoji",
  title: string,
) => {
  act(() => zeke.pushOpenSettings(section));
  await settingsPage(title);
  await user.click(within(sectionList()).getByRole("button", { name: /Switch workspace/ }));
  return screen.findByRole("dialog", { name: "Switch workspace" });
};

describe("The workspace card in Settings", () => {
  it("says the role and where the workspace is among the active account's, and filters them", async () => {
    const zeke = stubZeke({ view: signedIn, workspaces: adaIn(engine.id) });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: engine.name });

    const switcher = await openSwitcher(zeke, user, "general", "General");
    const card = within(sectionList()).getByRole("button", { name: /Switch workspace/ });
    expect(card.getAttribute("aria-label")).toBe(`Switch workspace: ${engine.name}, Owner, 1 of 3`);
    expect(card.textContent).toContain("Owner · 1 of 3");
    expect(within(switcher).getByText(`${adaAccount.email} · Signed in`)).toBeTruthy();
    // Each by its name and the role there; the picture's initial is decoration.
    expect(
      within(switcher).getByRole("option", { name: `${engine.name}, Owner, current workspace` }),
    ).toBeTruthy();
    expect(within(switcher).getByRole("option", { name: `${mill.name}, Member` })).toBeTruthy();
    expect(within(switcher).getByRole("option", { name: `${loom.name}, Guest` })).toBeTruthy();
    expect(within(switcher).getAllByRole("option")).toHaveLength(3);

    await user.type(within(switcher).getByRole("combobox", { name: "Search workspaces" }), "mill");
    await waitFor(() => expect(within(switcher).getAllByRole("option")).toHaveLength(1));
    expect(within(switcher).getByRole("option", { name: `${mill.name}, Member` })).toBeTruthy();
  });

  it("switches workspace and keeps Settings open on the same section", async () => {
    const zeke = stubZeke({
      view: signedIn,
      workspaces: adaIn(engine.id),
      answerWorkspaces: { selectWorkspace: adaIn(mill.id) },
    });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: engine.name });

    const switcher = await openSwitcher(zeke, user, "slack", "Slack");
    await user.click(within(switcher).getByRole("option", { name: new RegExp(mill.name) }));

    expect(await screen.findByRole("button", { name: `Back to ${mill.name}` })).toBeTruthy();
    expect(screen.getByRole("main", { name: "Slack" })).toBeTruthy();
    expect(row("Slack").getAttribute("aria-current")).toBe("page");
    expect(zeke.workspaceCalls).toEqual([
      { name: "selectWorkspace", arguments: [adaAccount.id, mill.id] },
    ]);
    expect(
      within(sectionList()).getByRole("button", { name: /Switch workspace/ }).textContent,
    ).toContain("Member · 2 of 3");
  });

  it("falls back to the first section the new role lists", async () => {
    const zeke = stubZeke({
      view: signedIn,
      workspaces: adaIn(engine.id),
      answerWorkspaces: { selectWorkspace: adaIn(mill.id) },
    });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: engine.name });

    // The Workspace section is an owner's or admin's: a member lands on Slack.
    const switcher = await openSwitcher(zeke, user, "workspace", "Workspace");
    await user.click(within(switcher).getByRole("option", { name: new RegExp(mill.name) }));
    expect(await settingsPage("Slack")).toBeTruthy();
    expect(screen.getByRole("button", { name: `Back to ${mill.name}` })).toBeTruthy();
  });

  it("closes Settings when the selection moves anywhere else meanwhile", async () => {
    const zeke = stubZeke({ view: signedIn, workspaces: adaIn(engine.id) });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: engine.name });

    const switcher = await openSwitcher(zeke, user, "slack", "Slack");
    // The answer never comes; an invite moves the selection to the Loom.
    window.zeke.selectWorkspace = () => new Promise(() => {});
    await user.click(within(switcher).getByRole("option", { name: new RegExp(mill.name) }));
    act(() => zeke.pushWorkspaces(adaIn(loom.id)));
    expect(await screen.findByRole("heading", { level: 2, name: loom.name })).toBeTruthy();
    expect(screen.queryByRole("navigation", { name: "Settings sections" })).toBeNull();
  });

  it("clears the stay-open target when selectWorkspace fails so a later external move still closes Settings", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const zeke = stubZeke({ view: signedIn, workspaces: adaIn(engine.id) });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: engine.name });

    const switcher = await openSwitcher(zeke, user, "slack", "Slack");
    window.zeke.selectWorkspace = () => Promise.reject(new Error("offline"));
    await user.click(within(switcher).getByRole("option", { name: new RegExp(mill.name) }));
    // Let the failed select settle so the pending stay-open target clears.
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Switch workspace" })).toBeNull(),
    );

    act(() => zeke.pushWorkspaces(adaIn(mill.id)));
    expect(await screen.findByRole("heading", { level: 2, name: mill.name })).toBeTruthy();
    expect(screen.queryByRole("navigation", { name: "Settings sections" })).toBeNull();
  });

  it("keeps Settings open when clicking another section while a switcher move is in flight", async () => {
    const zeke = stubZeke({ view: signedIn, workspaces: adaIn(engine.id) });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: engine.name });

    const switcher = await openSwitcher(zeke, user, "slack", "Slack");
    let finish!: (view: WorkspacesViewEncoded) => void;
    window.zeke.selectWorkspace = () =>
      new Promise<WorkspacesViewEncoded>((resolve) => {
        finish = resolve;
      });
    await user.click(within(switcher).getByRole("option", { name: new RegExp(mill.name) }));
    await user.click(row("Notifications"));
    await settingsPage("Notifications");

    act(() => finish(adaIn(mill.id)));
    expect(await screen.findByRole("button", { name: `Back to ${mill.name}` })).toBeTruthy();
    expect(screen.getByRole("main", { name: "Notifications" })).toBeTruthy();
  });
});

describe("Choosing the section after Settings' switcher moves", () => {
  it("keeps an app section, keeps a listed section, and falls back otherwise", () => {
    expect(sectionAfterSwitch("updates", "guest")).toBe("updates");
    expect(sectionAfterSwitch("messages", "admin")).toBe("messages");
    expect(sectionAfterSwitch("messages", "member")).toBe("slack");
    expect(sectionAfterSwitch("emoji", "guest")).toBe("slack");
    expect(sectionAfterSwitch("workspace", "guest")).toBe("slack");
    expect(sectionAfterSwitch("docs", "owner")).toBe("docs");
    expect(sectionAfterSwitch("docs", "member")).toBe("slack");
  });
});

describe("The Settings page's measure", () => {
  it.each([
    ["general", "General", "max-w-[640px]"],
    ["notifications", "Notifications", "max-w-[640px]"],
    ["messages", "Messages", "max-w-[640px]"],
    ["docs", "Docs", "max-w-[640px]"],
    ["slack", "Slack", "max-w-[760px]"],
    ["emoji", "Emoji", "max-w-[760px]"],
  ] as const)("is %s wide as its section asks", async (section, title, measure) => {
    const zeke = stubZeke({ view: signedIn, workspaces: adaIn(engine.id) });
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: engine.name });
    act(() => zeke.pushOpenSettings(section));
    const page = await settingsPage(title);

    const column = within(page).getByRole("heading", { level: 1 }).parentElement?.parentElement;
    expect(column?.classList.contains(measure)).toBe(true);
  });
});
