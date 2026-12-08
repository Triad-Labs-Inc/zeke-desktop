// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import {
  channel,
  type ChannelEncoded,
  channelsView,
  design,
  engineId,
  general,
  oneAccount,
  plans,
  workspacesAs,
} from "./channelFixtures.tsx";
import { adaAccount, installDialogShims, openBrowseChannels, stubZeke } from "./fakeZeke.tsx";

/*
 * Browse channels, the workspace's channel directory on a page of its own:
 * its tabs and search, and what each row offers.
 */

installDialogShims();

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const lounge = channel("c-lounge", "lounge", {
  isInChannel: false,
  memberCount: 1,
  description: "Coffee and chat",
});
const history = channel("c-history", "history", {
  isInChannel: false,
  archivedAt: "2026-11-30T12:00:00.000Z",
  description: "The old engine",
});
const oldPlans = channel("c-old-plans", "old-plans", {
  archivedAt: "2026-11-29T12:00:00.000Z",
});

/** The public channels as the server lists them: #plans is private, so not here. */
const publicChannels: ReadonlyArray<ChannelEncoded> = [design, general, history, lounge];

const browsing = (
  browse: ReadonlyArray<ChannelEncoded> = publicChannels,
  channels: ReadonlyArray<ChannelEncoded> = [general, design, plans],
) =>
  channelsView(general, {
    channels: [...channels],
    browse: { status: "loaded", channels: [...browse] },
  });

/** The window, with Browse channels answered by `view`. */
const renderBrowse = (
  view = browsing(),
  answers: NonNullable<Parameters<typeof stubZeke>[0]>["answerChannels"] = {},
) => {
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs("member"),
    channels: channelsView(),
    answerChannels: { browseChannels: view, ...answers },
  });
  render(<App />);
  return zeke;
};

/** The names of the channels the list shows, in order. */
const rowNames = (page: HTMLElement, list: string) =>
  within(within(page).getByRole("list", { name: list }))
    .getAllByRole("listitem")
    .map((row) => within(row).getAllByRole("button")[0]?.textContent);

const tab = (page: HTMLElement, name: RegExp) =>
  within(within(page).getByRole("tablist", { name: "Show channels" })).getByRole("tab", { name });

describe("Browse channels", () => {
  it("loads the public channels with the person's own, active ones under All", async () => {
    const zeke = renderBrowse();
    const user = userEvent.setup();
    const page = await openBrowseChannels(user);
    expect(zeke.channelCalls).toContainEqual({
      name: "browseChannels",
      arguments: [adaAccount.id, engineId],
    });
    await within(page).findByRole("list", { name: "All channels" });
    // general first, the private #plans the person is in, never the archived one.
    expect(rowNames(page, "All channels")).toEqual([
      expect.stringContaining("general"),
      expect.stringContaining("design"),
      expect.stringContaining("lounge"),
      expect.stringContaining("plans"),
    ]);
    expect(within(page).getByRole("banner").textContent).toContain("4 channels");
    expect(tab(page, /^All/).textContent).toContain("(4)");
    expect(tab(page, /^Joined/).textContent).toContain("(3)");
    expect(tab(page, /^Not joined/).textContent).toContain("(1)");
    expect(tab(page, /^Archived/).textContent).toContain("(1)");
    const loungeRow = within(page).getByRole("button", { name: /lounge.*1 person/ });
    expect(loungeRow.textContent).toContain("1 person");
    expect(loungeRow.textContent).toContain("Coffee and chat");
  });

  it("never lists a private channel the person is not in", async () => {
    const secret = channel("c-secret", "secret", { visibility: "private", isInChannel: false });
    // Even should one reach the window, the directory only adds the person's own.
    renderBrowse(browsing(publicChannels, [general, design]));
    const user = userEvent.setup();
    const page = await openBrowseChannels(user);
    await within(page).findByRole("list", { name: "All channels" });
    expect(page.textContent).not.toContain("plans");
    expect(page.textContent).not.toContain(secret.name);
  });

  it("shows each tab's channels, and archived ones with a pill and Preview", async () => {
    renderBrowse(browsing(publicChannels, [general, design, plans, oldPlans]));
    const user = userEvent.setup();
    const page = await openBrowseChannels(user);
    await within(page).findByRole("list", { name: "All channels" });

    await user.click(tab(page, /^Joined/));
    expect(rowNames(page, "Joined channels")).toEqual([
      expect.stringContaining("general"),
      expect.stringContaining("design"),
      expect.stringContaining("plans"),
    ]);
    await user.click(tab(page, /^Not joined/));
    expect(rowNames(page, "Not joined channels")).toEqual([expect.stringContaining("lounge")]);
    await user.click(tab(page, /^Archived/));
    const archived = within(page).getByRole("list", { name: "Archived channels" });
    expect(within(archived).getAllByText("Archived")).toHaveLength(2);
    expect(within(archived).getByRole("button", { name: "Preview #history" })).toBeTruthy();
    expect(within(archived).getByRole("button", { name: "Open #old-plans" })).toBeTruthy();
    expect(within(archived).queryByRole("button", { name: /^Join/ })).toBeNull();
  });

  it("narrows at once by name or description, and clears the search", async () => {
    const zeke = renderBrowse();
    const user = userEvent.setup();
    const page = await openBrowseChannels(user);
    await within(page).findByRole("list", { name: "All channels" });
    const calls = zeke.channelCalls.length;
    const search = within(page).getByRole("searchbox", { name: "Search channels" });

    await user.type(search, "#des");
    expect(rowNames(page, "All channels")).toEqual([expect.stringContaining("design")]);
    await user.clear(search);
    await user.type(search, "coffee");
    expect(rowNames(page, "All channels")).toEqual([expect.stringContaining("lounge")]);
    expect(tab(page, /^Joined/).textContent).toContain("(0)");
    // The search is the window's alone: nothing was asked of the main process.
    expect(zeke.channelCalls).toHaveLength(calls);

    await user.clear(search);
    await user.type(search, "zzz");
    expect(within(page).getByRole("status").textContent).toBe("No channels match “zzz”.");
    await user.click(within(page).getByRole("button", { name: "Clear search" }));
    expect(search).toHaveProperty("value", "");
    expect(document.activeElement).toBe(search);
    expect(rowNames(page, "All channels")).toHaveLength(4);

    await user.type(search, "lou");
    await user.keyboard("{Escape}");
    expect(search).toHaveProperty("value", "");
  });

  it("joins a channel in place, keeping Join pending until the answer arrives", async () => {
    const joined = { ...lounge, isInChannel: true, memberCount: 2 };
    let finishJoin!: (view: ReturnType<typeof browsing>) => void;
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: browsing(),
      answerChannels: { browseChannels: browsing() },
    });
    const joinSpy = vi.spyOn(window.zeke, "joinChannel").mockImplementation(
      () =>
        new Promise((resolve) => {
          finishJoin = resolve;
        }),
    );
    const user = userEvent.setup();
    render(<App />);
    const page = await openBrowseChannels(user);
    const joinButton = await within(page).findByRole("button", { name: "Join #lounge" });
    await user.click(joinButton);
    expect(joinButton.getAttribute("aria-busy")).toBe("true");
    // A second click while pending does not fire a duplicate join.
    await user.click(joinButton);
    expect(joinSpy).toHaveBeenCalledTimes(1);
    expect(joinSpy).toHaveBeenCalledWith(adaAccount.id, engineId, lounge.id);

    const nextView = browsing([design, general, history, joined], [general, design, joined, plans]);
    finishJoin(nextView);
    expect(await within(page).findByRole("button", { name: "Joined, leave #lounge" })).toBeTruthy();
    // Still on the page.
    expect(screen.getByRole("main", { name: "Browse channels" })).toBe(page);
  });

  it("leaves a channel from Joined only after the confirmation", async () => {
    const zeke = renderBrowse(browsing(), {
      leaveChannel: browsing(publicChannels, [general, plans]),
    });
    const user = userEvent.setup();
    const page = await openBrowseChannels(user);
    const joined = await within(page).findByRole("button", { name: "Joined, leave #design" });
    expect(joined.textContent).toContain("Joined");
    await user.click(joined);
    const confirm = await screen.findByRole("alertdialog", { name: "Leave #design?" });
    expect(confirm.textContent).toContain("You can join it again from Browse channels.");
    expect(zeke.channelCalls.some((call) => call.name === "leaveChannel")).toBe(false);
    await user.click(within(confirm).getByRole("button", { name: "Leave" }));
    expect(zeke.channelCalls.at(-1)).toEqual({
      name: "leaveChannel",
      arguments: [adaAccount.id, engineId, design.id],
    });
    // The public channel the person left is one they can join again.
    expect(await within(page).findByRole("button", { name: "Join #design" })).toBeTruthy();
  });

  it("keeps Joined off in #general, which nobody leaves, and says why", async () => {
    renderBrowse();
    const user = userEvent.setup();
    const page = await openBrowseChannels(user);
    const joined = await within(page).findByRole("button", { name: "Joined #general" });
    expect(joined.getAttribute("aria-disabled")).toBe("true");
    await user.hover(joined);
    expect((await screen.findByRole("tooltip")).textContent).toBe("Everyone stays in #general");
  });

  it("previews a channel the person is not in, and opens one they are in", async () => {
    const zeke = renderBrowse(browsing(), {
      selectChannel: {
        ...browsing(),
        workspace: { ...browsing().workspace!, selectedChannelId: design.id },
      },
    });
    const user = userEvent.setup();
    let page = await openBrowseChannels(user);
    await user.click(await within(page).findByRole("button", { name: /^#?design/ }));
    expect(zeke.channelCalls.at(-1)).toEqual({
      name: "selectChannel",
      arguments: [adaAccount.id, engineId, design.id],
    });
    expect(await screen.findByRole("heading", { level: 1, name: "design" })).toBeTruthy();

    page = await openBrowseChannels(user);
    await user.click(await within(page).findByRole("button", { name: "Preview #lounge" }));
    expect(zeke.channelCalls.at(-1)).toEqual({
      name: "viewChannel",
      arguments: [adaAccount.id, engineId, lounge.id],
    });
  });

  it("previews an archived public channel read-only without offering Join", async () => {
    const viewingArchived = {
      ...browsing(),
      workspace: {
        ...browsing().workspace!,
        selectedChannelId: history.id,
        viewedChannel: history,
      },
    };
    renderBrowse(browsing(), { viewChannel: viewingArchived });
    const user = userEvent.setup();
    const page = await openBrowseChannels(user);
    await user.click(await within(page).findByRole("tab", { name: /^Archived/ }));
    await user.click(await within(page).findByRole("button", { name: "Preview #history" }));
    expect(await screen.findByRole("heading", { level: 1, name: "history" })).toBeTruthy();
    expect(screen.getByText("You are viewing archived #history")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Join #history" })).toBeNull();
  });

  it("says it is loading, when nothing is there, and offers Try again when unreachable", async () => {
    const zeke = stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("member"),
      channels: channelsView(),
    });
    render(<App />);
    const user = userEvent.setup();
    const page = await openBrowseChannels(user);
    expect(within(page).getByRole("status").textContent).toBe("Loading the channels…");

    act(() =>
      zeke.pushChannels(
        channelsView(general, { channels: [], browse: { status: "loaded", channels: [] } }),
      ),
    );
    expect(within(page).getByRole("status").textContent).toBe("There are no channels yet.");

    act(() =>
      zeke.pushChannels(channelsView(general, { browse: { status: "unreachable", channels: [] } })),
    );
    expect(within(page).getByRole("alert").textContent).toBe("Zeke could not load the channels.");
    const before = zeke.channelCalls.filter((call) => call.name === "browseChannels").length;
    await user.click(within(page).getByRole("button", { name: "Try again" }));
    await waitFor(() =>
      expect(zeke.channelCalls.filter((call) => call.name === "browseChannels")).toHaveLength(
        before + 1,
      ),
    );
  });

  it("says when the person has joined no channel, or is in every one", async () => {
    renderBrowse(browsing([general, design], [general, design]));
    const user = userEvent.setup();
    const page = await openBrowseChannels(user);
    await within(page).findByRole("list", { name: "All channels" });
    await user.click(tab(page, /^Not joined/));
    expect(within(page).getByRole("status").textContent).toBe("You are in every public channel.");
    await user.click(tab(page, /^Archived/));
    expect(within(page).getByRole("status").textContent).toBe("No channels are archived.");
  });
});
