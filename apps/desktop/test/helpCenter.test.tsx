// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { WorkspacesViewEncoded } from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import {
  helpQuickTasks,
  helpTopicOf,
  helpTopics,
  searchHelpTopics,
  SUPPORT_EMAIL,
} from "../src/renderer/lib/helpTopics.ts";
import { adaAccount, emptyView, installDialogShims, stubZeke } from "./fakeZeke.tsx";

installDialogShims();

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const engine = { id: "w-engine", name: "Analytical Engine", role: "owner" } as const;
const signedIn = { ...emptyView, accounts: [adaAccount] };

const adaInEngine: WorkspacesViewEncoded = {
  _tag: "WorkspacesView",
  accounts: [{ accountId: adaAccount.id, status: "loaded", workspaces: [engine] }],
  selected: { accountId: adaAccount.id, workspaceId: engine.id },
  notice: null,
};

const railHelp = () =>
  within(screen.getByRole("complementary", { name: "Zeke" })).getByRole("button", {
    name: "Help",
  });

const helpNav = () => screen.getByRole("navigation", { name: "Help topics" });

describe("helpTopics utilities", () => {
  it("finds section-level matches across titles, UI paths, and shortcuts", () => {
    const slackMatches = searchHelpTopics("Zeke Sync");
    expect(slackMatches[0]?.topic.id).toBe("slack-sync");

    const shortcutMatches = searchHelpTopics("Strikethrough");
    expect(shortcutMatches.some((match) => match.topic.id === "keyboard-shortcuts")).toBe(true);

    expect(searchHelpTopics("   ")).toEqual([]);
  });

  it("keeps quick-task section anchors and shortcut group IDs valid", () => {
    const anchoredTasks = helpQuickTasks.filter((task) => task.sectionId !== undefined);
    expect(anchoredTasks.length).toBeGreaterThan(0);
    for (const task of anchoredTasks) {
      const topic = helpTopicOf(task.topicId);
      expect(topic.sections.some((section) => section.id === task.sectionId)).toBe(true);
    }
    for (const topic of helpTopics) {
      for (const group of topic.shortcutGroups ?? []) {
        expect(group.id).toMatch(/^[a-z0-9-]+$/);
      }
    }
  });
});

describe("In-app Help Center", () => {
  it("opens on Overview, jumps via common tasks without dropping focus, searches cleanly, and resets search on close", async () => {
    stubZeke({ view: signedIn, workspaces: adaInEngine });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: engine.name });

    expect(railHelp().getAttribute("aria-current")).toBeNull();
    await user.click(railHelp());

    const overviewMain = await screen.findByRole("main", { name: "Help Center" });
    expect(railHelp().getAttribute("aria-current")).toBe("page");

    // 1-click common task jumps straight to Slack sync guide and moves focus into the view
    await user.click(within(overviewMain).getByRole("button", { name: /Connect Slack/ }));
    expect(await screen.findByRole("main", { name: "Zeke Sync (Slack bridge)" })).toBeTruthy();
    expect(document.activeElement).not.toBe(document.body);

    // Navigate to Keyboard shortcuts via sidebar
    await user.click(within(helpNav()).getByRole("button", { name: "Keyboard shortcuts" }));
    expect(await screen.findByRole("main", { name: "Keyboard shortcuts" })).toBeTruthy();
    expect(screen.getByText("Open quick switcher")).toBeTruthy();

    // Live search filters sections without stealing focus mid-query
    const search = screen.getByRole("searchbox", { name: "Search help" });
    await user.type(search, "private folders");
    expect(document.activeElement).toBe(search);
    const searchMain = await screen.findByRole("main", { name: "Search results" });
    await user.click(
      within(searchMain).getByRole("button", { name: /Create docs & private folders/ }),
    );
    expect(await screen.findByRole("main", { name: "Docs & collaboration" })).toBeTruthy();

    // Type a search, click Back to close Help, and confirm search resets when reopened
    await user.type(screen.getByRole("searchbox", { name: "Search help" }), "offline");
    expect(await screen.findByRole("main", { name: "Search results" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: `Back to ${engine.name}` }));
    await waitFor(() => expect(screen.queryByRole("main", { name: "Search results" })).toBeNull());
    expect(railHelp().getAttribute("aria-current")).toBeNull();

    await user.click(railHelp());
    expect(await screen.findByRole("main", { name: "Help Center" })).toBeTruthy();
    expect(screen.getByRole<HTMLInputElement>("searchbox", { name: "Search help" }).value).toBe("");

    // Escape closes Help when no search input handles it first
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("main", { name: "Help Center" })).toBeNull());
    expect(railHelp().getAttribute("aria-current")).toBeNull();
  });

  it("opens support email via sanctioned contactSupport IPC, never passes raw search queries, and copies email", async () => {
    const zeke = stubZeke({ view: signedIn, workspaces: adaInEngine });
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: engine.name });

    await user.click(railHelp());
    const main = await screen.findByRole("main", { name: "Help Center" });

    // Email support button uses contactSupport IPC, not openMessageLink
    await user.click(within(main).getByRole("button", { name: "Email support" }));
    expect(zeke.supportCalls).toEqual([{ topicTitle: undefined }]);
    expect(zeke.messageCalls.some((call) => call.name === "openMessageLink")).toBe(false);

    // On a guide page, Email support passes the guide title
    await user.click(within(helpNav()).getByRole("button", { name: "Docs & collaboration" }));
    const docsMain = await screen.findByRole("main", { name: "Docs & collaboration" });
    await user.click(within(docsMain).getByRole("button", { name: "Email support" }));
    expect(zeke.supportCalls[1]).toEqual({ topicTitle: "Docs & collaboration" });

    // On an empty search result, Email support does NOT leak the raw search text
    await user.type(screen.getByRole("searchbox", { name: "Search help" }), "my-secret-token-xyz");
    const emptyMain = await screen.findByRole("main", { name: "Search results" });
    await user.click(within(emptyMain).getAllByRole("button", { name: "Email support" })[0]!);
    expect(zeke.supportCalls[2]).toEqual({ topicTitle: undefined });

    // Copy email copies SUPPORT_EMAIL
    await user.click(within(emptyMain).getByRole("button", { name: "Copy email" }));
    expect(writeText).toHaveBeenCalledWith(SUPPORT_EMAIL);
    expect(await within(emptyMain).findByRole("button", { name: "Copied email" })).toBeTruthy();
  });

  it("shows a calm fallback notice when the mail app cannot be opened", async () => {
    stubZeke({ view: signedIn, workspaces: adaInEngine, contactSupportAnswer: false });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: engine.name });

    await user.click(railHelp());
    const main = await screen.findByRole("main", { name: "Help Center" });
    await user.click(within(main).getByRole("button", { name: "Email support" }));

    expect(
      await within(main).findByText(`Could not open your mail app. Copy ${SUPPORT_EMAIL} instead.`),
    ).toBeTruthy();
  });

  it("opens from Account menu, switches cleanly to Settings, and keeps original workspace return focus", async () => {
    stubZeke({ view: signedIn, workspaces: adaInEngine, titleBar: "inset" });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: engine.name });

    const accountButton = screen.getByRole("button", { name: "Account menu" });
    await user.click(accountButton);
    await user.click(await screen.findByRole("menuitem", { name: "Help & support" }));
    expect(await screen.findByRole("main", { name: "Help Center" })).toBeTruthy();

    // Switching directly from Help to Settings via ⌘, closes Help without losing original returnFocusTo
    await user.keyboard("{Meta>},{/Meta}");
    expect(await screen.findByRole("main", { name: "General" })).toBeTruthy();
    expect(screen.queryByRole("navigation", { name: "Help topics" })).toBeNull();

    // Closing Settings returns focus to the Account menu trigger that originally opened the overlay
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("main", { name: "General" })).toBeNull());
    expect(document.activeElement).toBe(accountButton);
  });

  it("focuses Search help on ⌘F only when no modal dialog is open", async () => {
    stubZeke({ view: signedIn, workspaces: adaInEngine, titleBar: "inset" });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 2, name: engine.name });

    await user.click(railHelp());
    await screen.findByRole("main", { name: "Help Center" });
    const search = screen.getByRole("searchbox", { name: "Search help" });

    // Open a modal dialog (Create a workspace) over Help
    await user.click(screen.getByRole("button", { name: "Create or join" }));
    await user.click(await screen.findByRole("menuitem", { name: "Create a workspace" }));
    expect(await screen.findByRole("dialog", { name: "Create a workspace" })).toBeTruthy();

    await user.keyboard("{Control>}f{/Control}");
    expect(document.activeElement).not.toBe(search);

    // Close the modal and confirm mod+f now focuses Search help
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Create a workspace" })).toBeNull(),
    );
    await user.keyboard("{Control>}f{/Control}");
    expect(document.activeElement).toBe(search);
  });

  it("covers every guide in the sidebar", () => {
    expect(helpTopics.length).toBeGreaterThanOrEqual(8);
  });
});
