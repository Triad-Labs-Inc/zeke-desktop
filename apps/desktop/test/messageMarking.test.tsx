// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  ChannelsViewEncoded,
  MessagesViewEncoded,
  UnreadViewEncoded,
  WorkspacesViewEncoded,
} from "@zeke/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { offersMarkUnread } from "../src/renderer/components/message-marking.tsx";
import {
  adaAccount,
  emptyChannels,
  emptyMessages,
  emptyView,
  emptyWorkspaces,
  installDialogShims,
  stubZeke,
} from "./fakeZeke.tsx";

/*
 * "Copy link" and "Mark unread" in a message's More menu, the U key, the
 * plain words after a copy, and the "NEW" line where the unread view puts
 * it after a mark. The fake main process records the calls; a test pushes
 * the view the real one would.
 */

installDialogShims();

vi.stubEnv("TZ", "UTC");
const now = new Date("2026-11-25T12:00:00.000Z");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const engineId = "w-engine";
const ada = { userId: adaAccount.id, name: "Ada Lovelace" };
const grace = { userId: "u-grace", name: "Grace Hopper" };

type WorkspaceChannels = NonNullable<ChannelsViewEncoded["workspace"]>;
type ChannelEncoded = WorkspaceChannels["channels"][number];
type ChannelMessages = NonNullable<MessagesViewEncoded["channel"]>;
type MessageEncoded = ChannelMessages["messages"][number];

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

const general: ChannelEncoded = {
  id: "c-general",
  name: "general",
  visibility: "public",
  isGeneral: true,
  isInChannel: true,
  isCreator: false,
  memberCount: 3,
  conversation: null,
};

const channelsView = (channel: ChannelEncoded = general): ChannelsViewEncoded => ({
  ...emptyChannels,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    channels: [channel],
    selectedChannelId: channel.id,
    viewedChannel: null,
    people: null,
    browse: null,
    candidates: null,
  },
});

const message = (
  sequence: number,
  text: string,
  author = grace,
  extra: Partial<MessageEncoded> = {},
): MessageEncoded => {
  const own = author.userId === adaAccount.id;
  return {
    id: `m-${sequence}`,
    sequence,
    position: sequence,
    author,
    isOwn: own,
    text,
    sentAt: new Date(now.getTime() - 3_600_000 + sequence * 60_000).toISOString(),
    event: null,
    thread: null,
    reply: null,
    mentions: null,
    mentionsReader: false,
    editedAt: null,
    change: 0,
    canEdit: own,
    deleted: false,
    reactions: [],
    ...extra,
  };
};

const messagesView = (): MessagesViewEncoded => ({
  ...emptyMessages,
  channel: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    channelId: general.id,
    status: "loaded",
    messages: [message(1, "Message 1"), message(2, "Message 2", ada), message(3, "Message 3")],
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
});

const unreadView = (unreadCount: number, afterSequence: number | null): UnreadViewEncoded => ({
  _tag: "UnreadView",
  workspaces: [
    {
      accountId: adaAccount.id,
      workspaceId: engineId,
      channels: unreadCount === 0 ? [] : [{ channelId: general.id, unreadCount, mentionCount: 0 }],
      notifySettings: [],
    },
  ],
  newLine:
    afterSequence === null
      ? null
      : { accountId: adaAccount.id, workspaceId: engineId, channelId: general.id, afterSequence },
});

function renderList(options: Partial<Parameters<typeof stubZeke>[0]> = {}) {
  const zeke = stubZeke({
    view: { ...emptyView, accounts: [adaAccount] },
    workspaces,
    channels: channelsView(),
    messages: messagesView(),
    unread: unreadView(0, null),
    ...options,
  });
  render(<App />);
  return zeke;
}

const mainList = () => screen.findByRole("region", { name: "Messages in #general" });
const mainBox = () =>
  screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message #general" });
const rowOf = (list: HTMLElement, text: string) =>
  within(list)
    .getAllByRole("listitem")
    .find((item) => item.textContent?.includes(text))!;

/** Opens the More menu of `row` and returns the menu. */
async function openMore(user: ReturnType<typeof userEvent.setup>, row: HTMLElement) {
  await user.hover(row);
  await user.click(
    within(within(row).getByRole("toolbar", { name: "Message actions" })).getByRole("button", {
      name: "More",
    }),
  );
  return screen.findByRole("menu");
}

/** The items of the list, as text, with "NEW" where the line is. */
const listRows = async () =>
  within(await mainList())
    .getAllByRole("listitem")
    .map((row) => {
      const line = within(row).queryByRole("separator", { name: "New messages" });
      const text = within(row).getByText(/^Message \d+$/).textContent ?? "";
      return line === null ? text : `NEW ${text}`;
    });

describe("Copy link", () => {
  it("asks the main process for the message's link, and says it was copied", async () => {
    const zeke = renderList();
    const user = userEvent.setup();
    const menu = await openMore(user, rowOf(await mainList(), "Message 1"));
    await user.click(within(menu).getByRole("menuitem", { name: "Copy link" }));
    expect(zeke.copyMessageLinkCalls).toEqual([
      { workspaceId: engineId, channelId: general.id, messageId: "m-1" },
    ]);
    await waitFor(() => expect(screen.getByText("Link copied.")).toBeTruthy());
  });

  it("says plainly when the link could not be copied", async () => {
    renderList({ copyMessageLinkAnswer: false });
    const user = userEvent.setup();
    const menu = await openMore(user, rowOf(await mainList(), "Message 2"));
    await user.click(within(menu).getByRole("menuitem", { name: "Copy link" }));
    await waitFor(() => expect(screen.getByText("Zeke could not copy the link.")).toBeTruthy());
  });
});

describe("Mark unread", () => {
  it("in More marks someone else's message unread, and draws NEW where the view puts it", async () => {
    const zeke = renderList();
    const user = userEvent.setup();
    expect(await listRows()).toEqual(["Message 1", "Message 2", "Message 3"]);
    const menu = await openMore(user, rowOf(await mainList(), "Message 1"));
    const item = within(menu).getByRole("menuitem", { name: /Mark unread/ });
    expect(item.getAttribute("aria-keyshortcuts")).toBe("U");
    await user.click(item);
    expect(zeke.markUnreadCalls).toEqual([
      { accountId: adaAccount.id, workspaceId: engineId, channelId: general.id, messageId: "m-1" },
    ]);
    // The main process's unread view moves the line back to the message.
    act(() => zeke.pushUnread(unreadView(2, 0)));
    await waitFor(async () =>
      expect(await listRows()).toEqual(["NEW Message 1", "Message 2", "Message 3"]),
    );
  });

  it("U marks the row under the pointer, never the person's own, and never while typing", async () => {
    const zeke = renderList();
    const list = await mainList();
    const user = userEvent.setup();
    await user.hover(rowOf(list, "Message 2"));
    await user.keyboard("u");
    expect(zeke.markUnreadCalls).toEqual([]);
    await user.click(mainBox());
    await user.hover(rowOf(list, "Message 3"));
    await user.keyboard("u");
    expect(mainBox().value).toBe("u");
    expect(zeke.markUnreadCalls).toEqual([]);
    within(within(rowOf(list, "Message 3")).getByRole("toolbar"))
      .getByRole("button", { name: "More" })
      .focus();
    await user.keyboard("u");
    expect(zeke.markUnreadCalls.map((call) => call.messageId)).toEqual(["m-3"]);
  });

  it("is never offered on what the Slack history copy wrote, in its band or above it", () => {
    expect(offersMarkUnread(message(1, "Message 1"))).toBe(true);
    expect(offersMarkUnread(message(1, "Message 1", grace, { copiedFromSlack: true }))).toBe(false);
    expect(
      offersMarkUnread(
        message(1, "Message 1", grace, { copiedFromSlack: true, slackHistory: true }),
      ),
    ).toBe(false);
  });

  it("is not offered in a channel the person is only viewing", async () => {
    const zeke = renderList({ channels: channelsView({ ...general, isInChannel: false }) });
    const list = await mainList();
    const user = userEvent.setup();
    const menu = await openMore(user, rowOf(list, "Message 1"));
    expect(within(menu).queryByRole("menuitem", { name: /Mark unread/ })).toBeNull();
    expect(within(menu).getByRole("menuitem", { name: "Copy link" })).toBeTruthy();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await user.hover(rowOf(list, "Message 1"));
    await user.keyboard("u");
    expect(zeke.markUnreadCalls).toEqual([]);
  });
});
