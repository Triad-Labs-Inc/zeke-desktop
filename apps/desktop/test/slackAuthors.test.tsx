// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type {
  ChannelsViewEncoded,
  MessagesViewEncoded,
  WorkspaceRole,
  WorkspacesViewEncoded,
} from "@zeke/shared";
import { slackMessageRefusal } from "@zeke/shared/workspacePermissions";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { avatarTint } from "../src/renderer/lib/avatarTint.ts";
import { layoutMessages } from "../src/renderer/lib/messageGroups.ts";
import {
  adaAccount,
  emptyChannels,
  emptyMessages,
  emptyView,
  emptyWorkspaces,
  installDialogShims,
  stubZeke,
} from "./fakeZeke.tsx";

/**
 * Messages from a linked Slack channel in the window: someone only in
 * Slack (their name, the "Slack" tag, their company), a Slack app (the
 * "Slack app" tag, a square picture, "Open in Slack"), their profile card
 * and its "Invite to Zeke", and grouping by Slack person. Names invented.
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
  vi.restoreAllMocks();
});

const engineId = "w-engine";

const workspacesAs = (role: WorkspaceRole): WorkspacesViewEncoded => ({
  ...emptyWorkspaces,
  accounts: [
    {
      accountId: adaAccount.id,
      status: "loaded",
      workspaces: [{ id: engineId, name: "Analytical Engine", role }],
    },
  ],
  selected: { accountId: adaAccount.id, workspaceId: engineId },
});

type WorkspaceChannels = NonNullable<ChannelsViewEncoded["workspace"]>;
type ChannelMessages = NonNullable<MessagesViewEncoded["channel"]>;
type MessageEncoded = ChannelMessages["messages"][number];

const general: WorkspaceChannels["channels"][number] = {
  id: "c-general",
  name: "general",
  visibility: "public",
  isGeneral: true,
  isInChannel: true,
  isCreator: false,
  memberCount: 3,
  conversation: null,
};

const channelsView: ChannelsViewEncoded = {
  ...emptyChannels,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    channels: [general],
    selectedChannelId: general.id,
    viewedChannel: null,
    people: null,
    browse: null,
    candidates: null,
  },
};

const dana = {
  slackPersonId: "s-dana",
  name: "Dana Okafor",
  kind: "person",
  company: null,
  hasPicture: false,
} as const;
const pat = {
  slackPersonId: "s-pat",
  name: "Pat Partner",
  kind: "person",
  company: "Example Partner",
  hasPicture: false,
} as const;
const northwind = {
  slackPersonId: "s-northwind",
  name: "Northwind Alerts",
  kind: "app",
  company: null,
  hasPicture: false,
} as const;
const permalink = "https://example-team.slack.com/archives/C0000GEN01/p1700000100000100";

const fromSlack = (
  sequence: number,
  minute: number,
  slackAuthor: MessageEncoded["slackAuthor"],
  text: string,
  extra: Partial<MessageEncoded> = {},
): MessageEncoded => ({
  id: `m-${sequence}`,
  sequence,
  author: null,
  isOwn: false,
  text,
  sentAt: `2026-11-25T10:${String(minute).padStart(2, "0")}:00.000Z`,
  event: null,
  thread: null,
  reply: null,
  mentions: null,
  mentionsReader: false,
  editedAt: null,
  change: 0,
  canEdit: false,
  deleted: false,
  reactions: [],
  ...(slackAuthor === undefined ? {} : { slackAuthor }),
  ...extra,
});

const messages = [
  fromSlack(1, 31, dana, "Can someone send me the renewal dates?"),
  fromSlack(2, 32, dana, "For next quarter."),
  fromSlack(3, 35, pat, "Hello from the partner"),
  fromSlack(4, 40, northwind, "Deploy finished: api 4.12.0 is live.", { openInSlack: permalink }),
];

const messagesView: MessagesViewEncoded = {
  ...emptyMessages,
  channel: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    channelId: general.id,
    status: "loaded",
    messages,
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

const show = async (role: WorkspaceRole) => {
  const zeke = stubZeke({
    view: { ...emptyView, accounts: [adaAccount] },
    workspaces: workspacesAs(role),
    channels: channelsView,
    messages: messagesView,
  });
  render(<App />);
  const list = await screen.findByRole("region", { name: "Messages in #general" });
  return { zeke, list, items: within(list).getAllByRole("listitem") };
};

describe("messages from Slack", () => {
  it("show someone only in Slack with their Slack name and the Slack tag, grouped as one person", async () => {
    const { items } = await show("member");
    const [first, grouped, partner] = [items[0]!, items[1]!, items[2]!];
    expect(within(first).getByRole("button", { name: "Dana Okafor" })).toBeTruthy();
    expect(first.textContent).toContain("Slack");
    expect(first.textContent).not.toContain("Slack app");
    expect(first.textContent).not.toContain("Deleted account");
    // The second message groups under the first: no name, read to a screen reader.
    expect(within(grouped).queryByRole("button", { name: "Dana Okafor" })).toBeNull();
    expect(within(grouped).getByText("Dana Okafor").className).toContain("sr-only");
    // Someone of another company: their company after the name.
    expect(partner.textContent).toContain("· Example Partner");
    // A long company gives way: it truncates, and the tag never shrinks.
    expect(within(partner).getByText("· Example Partner").className).toContain("truncate");
    expect(within(partner).getByText("Slack").className).toContain("shrink-0");
  });

  it("shows an app with the Slack app tag, a square picture and Open in Slack, through the main process", async () => {
    const { zeke, items } = await show("member");
    const app = items[3]!;
    expect(app.textContent).toContain("Slack app");
    expect(within(app).getByText("N").className).toContain(avatarTint(null));
    expect(app.querySelector(".rounded-lg")).not.toBeNull();
    fireEvent.click(within(app).getByRole("button", { name: "Open in Slack" }));
    // It names the message: the main process opens the address it holds.
    await waitFor(() =>
      expect(zeke.messageCalls).toContainEqual({
        name: "openInSlack",
        arguments: [adaAccount.id, engineId, general.id, "m-4"],
      }),
    );
    expect(zeke.messageCalls.some((call) => call.name === "openMessageLink")).toBe(false);
  });

  it("asks for a Slack picture only through the app's scheme, by ids, and only for an author with one", async () => {
    stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces: workspacesAs("member"),
      channels: channelsView,
      messages: {
        ...messagesView,
        channel: {
          ...messagesView.channel!,
          messages: [
            fromSlack(1, 31, { ...dana, hasPicture: true }, "With a picture"),
            fromSlack(2, 35, pat, "Without one"),
          ],
        },
      },
    });
    const { container } = render(<App />);
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    const [withPicture, without] = within(list).getAllByRole("listitem");
    const sources = Array.from(container.querySelectorAll("img"), (image) =>
      image.getAttribute("src"),
    );
    expect(withPicture!.querySelector("img")?.getAttribute("src")).toBe(
      `zeke-file://slack-picture/${adaAccount.id}/${engineId}/s-dana`,
    );
    expect(without!.querySelector("img")).toBeNull();
    // Tinted from the Slack person's id, as the People tab tints them.
    expect(within(without!).getByText("P").className).toContain(avatarTint("s-pat"));
    expect(sources.every((source) => source?.startsWith("zeke-file://") ?? true)).toBe(true);
  });

  it("draws someone only in Slack among a thread's repliers with their Slack name and picture, by ids", async () => {
    stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces: workspacesAs("member"),
      channels: channelsView,
      messages: {
        ...messagesView,
        channel: {
          ...messagesView.channel!,
          messages: [
            fromSlack(1, 31, dana, "A question with replies", {
              thread: {
                replyCount: 3,
                lastReplyAt: "2026-11-25T11:30:00.000Z",
                lastReplySequence: 4,
                recentRepliers: [
                  { userId: "slack:s-dana", name: "Dana Okafor", hasPicture: true },
                  { userId: "slack:s-pat", name: "Pat Partner", hasPicture: false },
                  { userId: adaAccount.id, name: "Ada Lovelace" },
                ],
                following: false,
                lastSeenSequence: 0,
                hasNew: false,
              },
            }),
          ],
        },
      },
    });
    render(<App />);
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    const line = within(list).getByRole("button", { name: /3 replies/ });
    const pictures = Array.from(line.querySelectorAll("img"), (image) => image.getAttribute("src"));
    // Only the replier with a picture asks for one, through the app's scheme.
    expect(pictures).toEqual([`zeke-file://slack-picture/${adaAccount.id}/${engineId}/s-dana`]);
    // Their initials on their Slack person's tint, as their messages show them.
    expect(within(line).getByText("P").className).toContain(avatarTint("s-pat"));
    expect(within(line).getByText("A").className).toContain(avatarTint(adaAccount.id));
  });

  it("opens their profile card from the name, with Invite to Zeke only for someone who may invite", async () => {
    const user = userEvent.setup();
    const { items } = await show("member");
    await user.click(within(items[0]!).getByRole("button", { name: "Dana Okafor" }));
    // The card is named by the person's name on it.
    const card = await screen.findByRole("dialog", { name: "Dana Okafor" });
    expect(card.textContent).toContain("Only in Slack");
    expect(card.textContent).toContain(
      "Dana writes from Slack and sees your replies there. No direct messages from Zeke yet.",
    );
    expect(within(card).queryByRole("button", { name: "Invite to Zeke" })).toBeNull();
    cleanup();

    const asOwner = await show("owner");
    await user.click(within(asOwner.items[0]!).getByRole("button", { name: "Dana Okafor" }));
    const ownerCard = await screen.findByRole("dialog", { name: "Dana Okafor" });
    await user.click(within(ownerCard).getByRole("button", { name: "Invite to Zeke" }));
    // The Members page, where invite links are made.
    await screen.findByRole("heading", { name: "Members" });
  });

  it("says the name is expanded while its card is open, and gives the focus back to the name, also when the picture opened it", async () => {
    const user = userEvent.setup();
    const { items } = await show("member");
    const name = within(items[0]!).getByRole("button", { name: "Dana Okafor" });
    expect(name.getAttribute("aria-expanded")).toBe("false");
    await user.click(name);
    await screen.findByRole("dialog", { name: "Dana Okafor" });
    expect(name.getAttribute("aria-expanded")).toBe("true");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Dana Okafor" })).toBeNull());
    expect(name.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(name);

    // The picture is hidden from screen readers: it hands both to the name.
    const picture = items[0]!.querySelector<HTMLElement>("button[aria-hidden='true']")!;
    await user.click(picture);
    await screen.findByRole("dialog", { name: "Dana Okafor" });
    expect(name.getAttribute("aria-expanded")).toBe("true");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Dana Okafor" })).toBeNull());
    expect(document.activeElement).toBe(name);
    expect(picture.getAttribute("aria-expanded")).toBeNull();
  });

  it("never shows Invite to Zeke for an app", async () => {
    const user = userEvent.setup();
    const { items } = await show("owner");
    await user.click(within(items[3]!).getByRole("button", { name: "Northwind Alerts" }));
    const card = await screen.findByRole("dialog", { name: "Northwind Alerts" });
    expect(card.textContent).toContain("An app in Slack.");
    expect(within(card).queryByRole("button", { name: "Invite to Zeke" })).toBeNull();
  });
});

describe("changing a message from Slack", () => {
  it("offers no Edit, Delete or reaction on it, even to its matched author and a moderator, and says to do it in Slack", async () => {
    const user = userEvent.setup();
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces: workspacesAs("owner"),
      channels: channelsView,
      messages: {
        ...messagesView,
        channel: {
          ...messagesView.channel!,
          moderates: true,
          messages: [
            fromSlack(1, 31, undefined, "Written in Slack", {
              author: { userId: adaAccount.id, name: "Ada Lovelace" },
              isOwn: true,
              fromSlack: true,
              reactions: [
                {
                  emoji: "👀",
                  count: 1,
                  reacted: false,
                  people: [{ userId: "slack:s-dana", name: "Dana Okafor" }],
                },
              ],
            }),
          ],
        },
      },
    });
    render(<App />);
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    const row = within(list).getAllByRole("listitem")[0]!;
    const pill = within(row).getByRole("button", { name: /1 reaction/ });
    expect(pill.hasAttribute("disabled") || pill.getAttribute("aria-disabled") === "true").toBe(
      true,
    );
    expect(within(row).queryByRole("button", { name: "Add reaction" })).toBeNull();
    await user.hover(row);
    const bar = within(row).getByRole("toolbar", { name: "Message actions" });
    expect(within(bar).queryByRole("button", { name: /reaction/i })).toBeNull();
    await user.click(within(bar).getByRole("button", { name: "More" }));
    const menu = await screen.findByRole("menu");
    const items = within(menu).getAllByRole("menuitem");
    // Its matched author would edit and delete it: both are there, off, saying why.
    expect(items.map((item) => item.textContent)).toEqual([
      `Edit message, ${slackMessageRefusal}`,
      "Copy text",
      `Delete message…, ${slackMessageRefusal}`,
    ]);
    expect(items.map((item) => item.getAttribute("aria-disabled"))).toEqual(["true", null, "true"]);
    await user.keyboard("{Escape}");
    await user.hover(row);
    await user.keyboard("e");
    await user.keyboard("{Backspace}");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(
      zeke.messageCalls.filter((call) =>
        ["editMessage", "deleteMessage", "setReaction"].includes(call.name),
      ),
    ).toEqual([]);
  });
});

describe("a moderator's More menu on a message from Slack", () => {
  it("shows Delete off with the reason, and no Edit, as on someone else's message", async () => {
    const user = userEvent.setup();
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces: workspacesAs("owner"),
      channels: channelsView,
      messages: {
        ...messagesView,
        channel: {
          ...messagesView.channel!,
          moderates: true,
          messages: [fromSlack(1, 31, dana, "Written in Slack", { fromSlack: true })],
        },
      },
    });
    render(<App />);
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    const row = within(list).getAllByRole("listitem")[0]!;
    await user.hover(row);
    const bar = within(row).getByRole("toolbar", { name: "Message actions" });
    await user.click(within(bar).getByRole("button", { name: "More" }));
    const menu = await screen.findByRole("menu");
    const items = within(menu).getAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "Copy text",
      `Delete message…, ${slackMessageRefusal}`,
    ]);
    expect(items[1]!.getAttribute("aria-disabled")).toBe("true");
    await user.click(items[1]!);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(zeke.messageCalls.some((call) => call.name === "deleteMessage")).toBe(false);
  });

  it("shows neither to a member who is not its author", async () => {
    const user = userEvent.setup();
    stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces: workspacesAs("member"),
      channels: channelsView,
      messages: {
        ...messagesView,
        channel: {
          ...messagesView.channel!,
          messages: [fromSlack(1, 31, dana, "Written in Slack", { fromSlack: true })],
        },
      },
    });
    render(<App />);
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    const row = within(list).getAllByRole("listitem")[0]!;
    await user.hover(row);
    const bar = within(row).getByRole("toolbar", { name: "Message actions" });
    await user.click(within(bar).getByRole("button", { name: "More" }));
    const menu = await screen.findByRole("menu");
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual(["Copy text"]);
  });
});

describe("grouping", () => {
  it("groups by Slack person, never two people only in Slack together", () => {
    const layout = layoutMessages(
      [
        fromSlack(1, 1, dana, "a"),
        fromSlack(2, 2, dana, "b"),
        fromSlack(3, 3, pat, "c"),
        fromSlack(4, 4, undefined, "d"),
        fromSlack(5, 5, undefined, "e"),
      ],
      { now },
    );
    expect(layout.map((entry) => entry.startsGroup)).toEqual([true, false, true, true, true]);
  });
});
