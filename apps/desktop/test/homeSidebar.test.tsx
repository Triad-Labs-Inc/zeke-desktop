// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { ChannelsViewEncoded, UnreadViewEncoded, WorkspacesViewEncoded } from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import {
  adaAccount,
  emptyChannels,
  emptyView,
  emptyWorkspaces,
  installDialogShims,
  stubZeke,
} from "./fakeZeke.tsx";

installDialogShims();

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const oneAccount = { ...emptyView, accounts: [adaAccount] };
const engineId = "w-engine";

const workspaces: WorkspacesViewEncoded = {
  ...emptyWorkspaces,
  accounts: [
    {
      accountId: adaAccount.id,
      status: "loaded",
      workspaces: [{ id: engineId, name: "Analytical Engine", role: "member" }],
    },
  ],
  selected: { accountId: adaAccount.id, workspaceId: engineId },
};

type WorkspaceChannels = NonNullable<ChannelsViewEncoded["workspace"]>;
type ChannelEncoded = WorkspaceChannels["channels"][number];

const channel = (
  id: string,
  name: string,
  extra: Partial<ChannelEncoded> = {},
): ChannelEncoded => ({
  id,
  name,
  visibility: "public",
  isGeneral: name === "general",
  isInChannel: true,
  isCreator: false,
  memberCount: 3,
  conversation: null,
  ...extra,
});

const ada = { userId: adaAccount.id, name: "Ada Lovelace" };
const grace = { userId: "u-grace", name: "Grace Hopper" };
const alan = { userId: "u-alan", name: "Alan Turing" };
const linus = { userId: "u-linus", name: "Linus Torvalds" };

const conversation = (
  id: string,
  others: ReadonlyArray<{ userId: string; name: string }>,
  extra: Partial<NonNullable<ChannelEncoded["conversation"]>> = {},
): ChannelEncoded => ({
  ...channel(id, ""),
  visibility: "private",
  memberCount: others.length + 1 + (extra.slackPeople?.length ?? 0),
  conversation: {
    people: [ada, ...others].map((person) => ({
      ...person,
      isYou: person.userId === adaAccount.id,
      isInWorkspace: true,
    })),
    isNotes: others.length === 0 && extra.slackPeople === undefined,
    lastEntryAt: null,
    ...extra,
  },
});

const general = channel("c-general", "general");
const design = channel("c-design", "design");
const notes = conversation("d-notes", []);
const withGrace = conversation("d-grace", [grace]);
const bigGroup = conversation("d-big", [grace, alan, linus]);
const withPartner = conversation("d-partner", [grace], {
  slackPeople: [{ id: "S-ext", name: "Pat Partner", external: true, company: "Acme" }],
});

const channelsView = (
  channels: ReadonlyArray<ChannelEncoded> = [general, design, notes, bigGroup, withGrace],
): ChannelsViewEncoded => ({
  ...emptyChannels,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    channels: [...channels],
    selectedChannelId: general.id,
    viewedChannel: null,
    people: null,
    browse: null,
    candidates: null,
  },
});

const unreadView = (
  channels: ReadonlyArray<{ channelId: string; unreadCount: number; mentionCount: number }>,
): UnreadViewEncoded => ({
  _tag: "UnreadView",
  workspaces: [{ accountId: adaAccount.id, workspaceId: engineId, channels, notifySettings: [] }],
  newLine: null,
});

const sidebar = () => screen.getByRole("complementary", { name: "Workspace" });
const findList = (name: string) => waitFor(() => within(sidebar()).getByRole("list", { name }));
const rowNames = (list: HTMLElement) =>
  within(list)
    .getAllByRole("button")
    .map((button) => button.getAttribute("aria-label") ?? button.textContent);

describe("Home's sidebar sections", () => {
  it("folds a section away, shows its unread total, and remembers it after a restart", async () => {
    stubZeke({
      view: oneAccount,
      workspaces,
      channels: channelsView(),
      unread: unreadView([
        { channelId: withGrace.id, unreadCount: 2, mentionCount: 0 },
        { channelId: bigGroup.id, unreadCount: 3, mentionCount: 1 },
      ]),
    });
    const user = userEvent.setup();
    const { unmount } = render(<App />);
    await findList("Direct messages");
    const toggle = within(sidebar()).getByRole("button", { name: "Direct messages" });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(sidebar().querySelector("[data-rolled-up]")).toBeNull();

    await user.click(toggle);
    await waitFor(() =>
      expect(within(sidebar()).queryByRole("list", { name: "Direct messages" })).toBeNull(),
    );
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(sidebar().querySelector("[data-rolled-up]")?.textContent).toBe("5");
    expect(within(sidebar()).getByText(", 5 unread")).toBeTruthy();
    // The other sections stay open.
    expect(within(sidebar()).getByRole("list", { name: "Channels" })).toBeTruthy();

    unmount();
    render(<App />);
    const again = await waitFor(() =>
      within(sidebar()).getByRole("button", { name: "Direct messages" }),
    );
    expect(again.getAttribute("aria-expanded")).toBe("false");
    expect(within(sidebar()).queryByRole("list", { name: "Direct messages" })).toBeNull();
    expect(sidebar().querySelector("[data-rolled-up]")?.textContent).toBe("5");

    await user.click(again);
    expect(await findList("Direct messages")).toBeTruthy();
    expect(sidebar().querySelector("[data-rolled-up]")).toBeNull();
  });

  it("has no Agents section and no row to show more", async () => {
    const many = Array.from({ length: 12 }, (_, index) =>
      conversation(`d-${index}`, [{ userId: `u-${index}`, name: `Person ${index}` }]),
    );
    stubZeke({ view: oneAccount, workspaces, channels: channelsView([general, notes, ...many]) });
    render(<App />);
    const list = await findList("Direct messages");
    // The notes and eight others, each other with its ×.
    expect(within(list).getAllByRole("listitem")).toHaveLength(9);
    expect(within(sidebar()).queryByText(/show .* more/i)).toBeNull();
    expect(within(sidebar()).queryByRole("button", { name: /agents/i })).toBeNull();
    expect(within(sidebar()).queryByRole("heading", { name: /agents/i })).toBeNull();
  });
});

describe("Hiding a conversation from the sidebar", () => {
  it("hides it with the row's ×, and picking the row still shows it", async () => {
    const zeke = stubZeke({ view: oneAccount, workspaces, channels: channelsView() });
    const user = userEvent.setup();
    render(<App />);
    const list = await findList("Direct messages");
    expect(within(list).queryByRole("button", { name: /^Hide conversation with Ada/ })).toBeNull();

    await user.click(
      within(list).getByRole("button", { name: "Hide conversation with Grace Hopper" }),
    );
    await waitFor(() =>
      expect(zeke.channelCalls.map((call) => call.name)).toContain("hideConversation"),
    );
    expect(zeke.channelCalls.find((call) => call.name === "hideConversation")?.arguments).toEqual([
      adaAccount.id,
      engineId,
      withGrace.id,
    ]);
    expect(zeke.channelCalls.some((call) => call.name === "selectChannel")).toBe(false);

    await user.click(within(list).getByRole("button", { name: "Grace Hopper" }));
    await waitFor(() =>
      expect(zeke.channelCalls.find((call) => call.name === "selectChannel")?.arguments).toEqual([
        adaAccount.id,
        engineId,
        withGrace.id,
      ]),
    );
  });

  it("keeps row padding constant on hover/focus so the hide button overlays without shifting text", async () => {
    stubZeke({ view: oneAccount, workspaces, channels: channelsView() });
    render(<App />);
    const list = await findList("Direct messages");
    const rowButton = within(list).getByRole("button", { name: "Grace Hopper" });
    expect(rowButton.className).not.toContain("group-hover/row:pr-");
    expect(rowButton.className).not.toContain("group-focus-within/row:pr-");
  });
});

describe("Favorites", () => {
  it("stars the channel on screen from its header, and it moves under Favorites", async () => {
    const starred = channelsView([{ ...general, isFavorite: true }, design, notes, withGrace]);
    const zeke = stubZeke({
      view: oneAccount,
      workspaces,
      channels: channelsView([general, design, notes, withGrace]),
      answerChannels: { setChannelFavorite: starred },
    });
    const user = userEvent.setup();
    render(<App />);
    const channels = await findList("Channels");
    expect(rowNames(channels)).toEqual(["#general", "#design"]);
    expect(within(sidebar()).queryByRole("list", { name: "Favorites" })).toBeNull();

    const main = screen.getByRole("main");
    await user.click(await within(main).findByRole("button", { name: "Add to favorites" }));
    expect(zeke.channelCalls.find((call) => call.name === "setChannelFavorite")?.arguments).toEqual(
      [adaAccount.id, engineId, general.id, true],
    );
    const favorites = await findList("Favorites");
    expect(rowNames(favorites)).toEqual(["#general"]);
    expect(rowNames(within(sidebar()).getByRole("list", { name: "Channels" }))).toEqual([
      "#design",
    ]);
    expect(within(main).getByRole("button", { name: "Remove from favorites" })).toBeTruthy();
  });
});

describe("Group direct messages in the sidebar", () => {
  it("shows two avatars, the first two names and +N, the whole title for screen readers", async () => {
    stubZeke({
      view: oneAccount,
      workspaces,
      channels: channelsView([general, notes, bigGroup, withPartner]),
    });
    render(<App />);
    const list = await findList("Direct messages");
    const big = within(list).getByRole("button", {
      name: "Grace Hopper, Alan Turing, Linus Torvalds, 4 people",
    });
    expect(big.querySelector("[data-group-avatars]")?.children).toHaveLength(2);
    expect(within(big).getByText("Grace Hopper, Alan Turing")).toBeTruthy();
    expect(within(big).getByText("+1")).toBeTruthy();
    expect(big.querySelector("[title]")?.getAttribute("title")).toBe(
      "Grace Hopper, Alan Turing, Linus Torvalds",
    );
    // The notes keep "(you)", a Slack Connect group its company.
    expect(within(list).getByRole("button", { name: "Ada Lovelace (you)" })).toBeTruthy();
    const partner = within(list).getByRole("button", { name: /· Acme, 3 people$/ });
    expect(partner.querySelector("[data-group-avatars]")?.children).toHaveLength(2);
  });
});
