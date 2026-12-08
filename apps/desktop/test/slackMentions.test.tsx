// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { button as buttonPrimitive } from "@ui-sdk/core/button";
import { mount } from "@ui-sdk/core/testing";
import type {
  ChannelsViewEncoded,
  LiveViewEncoded,
  MembersViewEncoded,
  MessagesViewEncoded,
  SlackViewEncoded,
  WorkspacesViewEncoded,
} from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { useMentionSources } from "../src/renderer/lib/useMentionSources.ts";
import type { ChannelsController } from "../src/renderer/lib/useChannels.ts";
import type { MembersController } from "../src/renderer/lib/useMembers.ts";
import type { AccountWorkspace } from "../src/renderer/lib/workspaces.ts";
import {
  adaAccount,
  emptyChannels,
  emptyLive,
  emptyMembers,
  emptyMessages,
  emptyView,
  emptyWorkspaces,
  installDialogShims,
  stubZeke,
} from "./fakeZeke.tsx";

/**
 * Mentioning Slack-only people in the window: linked Slack channels (external
 * Slack Connect participants + internal Slack-only teammates), Slack-bridged
 * DMs, thread panel replies, message editing, optimistic unsent Slack chips,
 * lazy picker avatars, and `useMentionSources` memoization stability.
 */

installDialogShims();

const like = {
  type: async (box: HTMLElement, text: string) => {
    const typer = mount(buttonPrimitive, {}, "<root></root>");
    box.focus();
    await act(() => typer.type(text));
    typer.unmount();
  },
  keys: async (box: HTMLElement, ...names: Array<string>) => {
    const typer = mount(buttonPrimitive, {}, "<root></root>");
    box.focus();
    await act(() => typer.keys(...names));
    typer.unmount();
  },
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const engineId = "w-engine";
const ada = { userId: adaAccount.id, name: "Ada Lovelace" };
const grace = { userId: "u-grace", name: "Grace Hopper" };
const linus = { userId: "u-linus", name: "Linus Torvalds" };
const mary = { userId: "u-mary", name: "Mary Shelley" };

const nadiaId = "11111111-1111-4111-8111-111111111111";
const jonahId = "22222222-2222-4222-8222-222222222222";
const deactivatedId = "33333333-3333-4333-8333-333333333333";

const workspacesView: WorkspacesViewEncoded = {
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
type ChannelMessages = NonNullable<MessagesViewEncoded["channel"]>;
type MessageEncoded = ChannelMessages["messages"][number];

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

const general = channel("c-general", "general");
const sharedChannel = channel("c-shared", "shared-partner", {
  slack: { channelName: "shared-partner", shared: true, synced: true, botPosts: true },
});
const slackBridgedDm = channel("c-slack-dm", "", {
  visibility: "private",
  memberCount: 2,
  conversation: {
    people: [{ ...ada, isYou: true, isInWorkspace: true }],
    slackPeople: [
      {
        id: nadiaId,
        name: "Nadia Rivera",
        external: true,
        company: "Example Partner",
        hasPicture: true,
      },
    ],
    slack: {
      kind: "im",
      external: true,
      broughtInByUserId: ada.userId,
      broughtInByName: ada.name,
      linkedAt: "2026-11-20T00:00:00.000Z",
    },
    isNotes: false,
    lastEntryAt: null,
  },
});

const person = (who: { userId: string; name: string }) => ({
  ...who,
  email: `${who.userId}@example.invalid`,
  image: null,
  role: "member" as const,
  isYou: who.userId === ada.userId,
});

const member = (who: { userId: string; name: string }) => ({
  ...person(who),
  accessEndsAt: null,
  joinedAt: "2026-11-01T00:00:00.000Z",
  accessEnded: false,
});

const membersView: MembersViewEncoded = {
  ...emptyMembers,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    members: [member(ada), member(grace), member(linus), member(mary)],
    invites: null,
    createdInvite: null,
  },
};

const liveView: LiveViewEncoded = {
  ...emptyLive,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    connection: "connected",
    presence: [{ userId: grace.userId, presence: "online" }],
    othersOffline: true,
    typing: null,
  },
};

const slackConnectedView: SlackViewEncoded = {
  _tag: "SlackView",
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    connection: {
      available: true,
      workspace: {
        teamName: "Engine",
        status: "connected",
        connectedByName: ada.name,
        connectedAt: "2026-11-01T00:00:00.000Z",
        disconnectedBy: null,
        bot: { state: "ready" },
        dmSync: { allowed: true },
        sharedChannels: { enabled: true, hasScopes: true },
      },
      account: {
        status: "connected",
        revokedReason: null,
        connectedAt: "2026-11-01T00:00:00.000Z",
      },
    },
    connecting: "idle",
    canRetryFinish: false,
    connectingPurpose: "workspace",
    disconnecting: false,
    disconnectingAccount: false,
    refreshing: false,
    refreshFailure: null,
    disconnectAccountFailure: null,
    disconnectAccountRemoveCopies: false,
    people: null,
    channels: null,
    autoSync: null,
    switchingAutoSync: false,
    autoSyncSwitchFailure: null,
    switchingDmPolicy: false,
    dmPolicyFailure: null,
    switchingDmSync: false,
    dmSyncFailure: null,
    switchingSharedChannels: false,
    sharedChannelsFailure: null,
  },
  notice: null,
};

const message = (
  sequence: number,
  text: string,
  mentions: MessageEncoded["mentions"] = null,
): MessageEncoded => ({
  id: `m-${sequence}`,
  sequence,
  position: sequence,
  author: grace,
  isOwn: false,
  text,
  sentAt: "2026-11-25T11:00:00.000Z",
  event: null,
  thread: null,
  reply: null,
  mentions,
  mentionsReader: false,
  editedAt: null,
  change: 0,
  canEdit: false,
  deleted: false,
  reactions: [],
});

const messagesView = (
  selected: ChannelEncoded,
  extra: Partial<ChannelMessages> = {},
): MessagesViewEncoded => ({
  ...emptyMessages,
  channel: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    channelId: selected.id,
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
    ...extra,
  },
});

const textBox = (name: string) =>
  screen.findByRole<HTMLTextAreaElement>("textbox", { name: `Message ${name}` });

const picker = () => screen.findByRole("listbox");

const optionNames = (list: HTMLElement) =>
  within(list)
    .getAllByRole("option")
    .map((option) => option.textContent ?? "");

const boxChips = () =>
  [...document.querySelectorAll("[data-composer-chips] [data-chip]")].map((chip) => [
    chip.textContent,
    chip.getAttribute("data-chip"),
  ]);

const sentTexts = (zeke: ReturnType<typeof stubZeke>) =>
  zeke.messageCalls.filter((call) => call.name === "sendMessage").map((call) => call.arguments[3]);

describe("Mentioning Slack-only people", () => {
  it("offers external Slack Connect and internal Slack-only people in a linked channel, excludes deactivated historical authors, draws Slack chips and lazy avatars, and sends <@slack_people.id>", async () => {
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces: workspacesView,
      slack: slackConnectedView,
      channels: {
        ...emptyChannels,
        workspace: {
          accountId: adaAccount.id,
          workspaceId: engineId,
          status: "loaded",
          channels: [general, sharedChannel],
          selectedChannelId: sharedChannel.id,
          viewedChannel: null,
          people: {
            channelId: sharedChannel.id,
            status: "loaded",
            people: [person(ada), person(grace)],
            slackPeople: [
              {
                id: nadiaId,
                name: "Nadia Rivera",
                external: true,
                company: "Example Partner",
                inChannel: true,
                hasPicture: true,
              },
              {
                id: jonahId,
                name: "Jonah Park",
                external: false,
                company: null,
                inChannel: false,
              },
            ],
          },
          browse: null,
          candidates: null,
        },
      },
      members: membersView,
      live: liveView,
      messages: messagesView(sharedChannel, {
        messages: [
          // Historical message from a deactivated Slack user omitted from `people.slackPeople`:
          // must NOT be re-injected into the mention picker.
          {
            ...message(1, "Old message from deactivated user"),
            author: null,
            slackAuthor: {
              slackPersonId: deactivatedId,
              name: "Old Teammate",
              kind: "person",
              company: null,
              hasPicture: false,
            },
          },
        ],
        unsent: [
          {
            clientMessageId: "unsent-1",
            text: `Looping in <@${nadiaId}>`,
            authorName: ada.name,
            status: "sending",
            problem: null,
            canDelete: true,
            canTryAgain: false,
            reply: null,
          },
        ],
      }),
    });
    render(<App />);

    // Optimistic unsent message renders @Nadia Rivera as a real Slack mention chip (never @unknown).
    const listRegion = await screen.findByRole("region", { name: "Messages in #shared-partner" });
    const optimisticMention = listRegion.querySelector("[data-status='sending'] [data-mention]");
    expect(optimisticMention?.getAttribute("data-mention")).toBe("slack");
    expect(optimisticMention?.textContent).toBe("@Nadia Rivera (in Slack)");

    // Picker shows active external channel participants and internal Slack teammates,
    // without re-injecting deactivated historical authors.
    const box = await textBox("#shared-partner");
    await like.type(box, "Hi @");
    const list = await picker();
    expect(optionNames(list)).toEqual([
      "GGrace Hopper, online",
      "NNadia RiveraExample Partner· Slack",
      "JJonah ParkSlack · Not in this channel",
      "LLinus Torvalds, offlineNot in this channel",
      "MMary Shelley, offlineNot in this channel",
      "@channelEveryone in # shared-partner",
      "@hereEveryone online in # shared-partner",
    ]);

    // Picker avatar uses lazy loading to avoid eager bursts when opening @.
    const avatarImg = list.querySelector("img");
    expect(avatarImg?.getAttribute("loading")).toBe("lazy");

    // Filter to Nadia, pick with Enter -> neutral Slack chip in composer -> send produces <@nadiaId>.
    await like.type(box, "nad");
    await waitFor(() => expect(optionNames(list)).toEqual(["NNadia RiveraExample Partner· Slack"]));
    await like.keys(box, "Enter");
    await waitFor(() => expect(box.value).toBe("Hi @Nadia Rivera "));
    expect(boxChips()).toEqual([["@Nadia Rivera", "slack"]]);
    await like.keys(box, "Enter");
    await waitFor(() => expect(sentTexts(zeke)).toEqual([`Hi <@${nadiaId}> `]));
  });

  it("offers Slack-only participants in a Slack-bridged DM and renders optimistic Slack chips", async () => {
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces: workspacesView,
      slack: slackConnectedView,
      channels: {
        ...emptyChannels,
        workspace: {
          accountId: adaAccount.id,
          workspaceId: engineId,
          status: "loaded",
          channels: [general, slackBridgedDm],
          selectedChannelId: slackBridgedDm.id,
          viewedChannel: null,
          people: null,
          browse: null,
          candidates: null,
        },
      },
      members: membersView,
      live: liveView,
      messages: messagesView(slackBridgedDm, {
        unsent: [
          {
            clientMessageId: "unsent-dm-1",
            text: `Hey <@${nadiaId}>`,
            authorName: ada.name,
            status: "sending",
            problem: null,
            canDelete: true,
            canTryAgain: false,
            reply: null,
          },
        ],
      }),
    });
    render(<App />);

    const dmRegion = await screen.findByRole("region", { name: "Messages in Nadia Rivera" });
    expect(dmRegion.querySelector("[data-status='sending'] [data-mention]")?.textContent).toBe(
      "@Nadia Rivera (in Slack)",
    );

    const box = await textBox("Nadia Rivera");
    await like.type(box, "@nad");
    const list = await picker();
    expect(optionNames(list)).toEqual(["NNadia RiveraExample Partner· Slack"]);
    await like.keys(box, "Enter");
    await waitFor(() => expect(box.value).toBe("@Nadia Rivera "));
    expect(boxChips()).toEqual([["@Nadia Rivera", "slack"]]);
    await like.keys(box, "Enter");
    await waitFor(() => expect(sentTexts(zeke)).toEqual([`<@${nadiaId}> `]));
  });

  it("supports mentioning Slack-only people in the thread panel composer and when editing a message", async () => {
    const parent = {
      ...message(1, "Let's coordinate here"),
      author: ada,
      isOwn: true,
      canEdit: true,
      thread: {
        replyCount: 1,
        lastReplyAt: "2026-11-25T11:01:00.000Z",
        lastReplySequence: 2,
        recentRepliers: [{ userId: ada.userId, name: ada.name }],
        following: true,
        lastSeenSequence: 2,
        hasNew: false,
      },
    };
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces: workspacesView,
      slack: slackConnectedView,
      channels: {
        ...emptyChannels,
        workspace: {
          accountId: adaAccount.id,
          workspaceId: engineId,
          status: "loaded",
          channels: [general, sharedChannel],
          selectedChannelId: sharedChannel.id,
          viewedChannel: null,
          people: {
            channelId: sharedChannel.id,
            status: "loaded",
            people: [person(ada), person(grace)],
            slackPeople: [
              {
                id: nadiaId,
                name: "Nadia Rivera",
                external: true,
                company: "Example Partner",
                inChannel: true,
                hasPicture: false,
              },
            ],
          },
          browse: null,
          candidates: null,
        },
      },
      members: membersView,
      live: liveView,
      messages: messagesView(sharedChannel, {
        messages: [parent],
        thread: {
          parentMessageId: parent.id,
          parent,
          status: "loaded",
          replies: [],
          hasOlder: false,
          olderStatus: "idle",
          unsent: [],
          following: true,
          newAfterSequence: null,
        },
      }),
    });
    render(<App />);

    // Thread panel reply composer offers Nadia Rivera and sends <@nadiaId>.
    const replyBox = await screen.findByRole<HTMLTextAreaElement>("textbox", {
      name: "Reply in thread",
    });
    await like.type(replyBox, "cc @nad");
    await picker();
    await like.keys(replyBox, "Enter");
    await waitFor(() => expect(replyBox.value).toBe("cc @Nadia Rivera "));
    await like.keys(replyBox, "Enter");
    await waitFor(() => expect(sentTexts(zeke)).toEqual([`cc <@${nadiaId}> `]));

    // Editing own message in the main list allows adding a Slack-only mention and saves <@nadiaId>.
    const mainBox = await textBox("#shared-partner");
    await like.keys(mainBox, "ArrowUp");
    const editBox = await screen.findByRole<HTMLTextAreaElement>("textbox", {
      name: "Edit message",
    });
    await like.type(editBox, " @nad");
    await picker();
    await like.keys(editBox, "Enter");
    await waitFor(() => expect(editBox.value).toBe("Let's coordinate here @Nadia Rivera "));
    await like.keys(editBox, "Enter");
    await waitFor(() =>
      expect(
        zeke.messageCalls
          .filter((call) => call.name === "editMessage")
          .map((call) => call.arguments[4]),
      ).toEqual([`Let's coordinate here <@${nadiaId}> `]),
    );
  });

  it("keeps useMentionSources memoized across re-renders in non-Slack channels", () => {
    const entry: AccountWorkspace = {
      accountId: adaAccount.id,
      workspace: { id: engineId, name: "Analytical Engine", role: "member" },
    };
    const channelsController: ChannelsController = {
      view: {
        ...emptyChannels,
        workspace: {
          accountId: adaAccount.id,
          workspaceId: engineId,
          status: "loaded",
          channels: [general],
          selectedChannelId: general.id,
          viewedChannel: null,
          people: {
            channelId: general.id,
            status: "loaded",
            people: [person(ada), person(grace)],
          },
          browse: null,
          candidates: null,
        },
      },
      notice: null,
      act: async () => true,
      actView: async () => undefined,
    };
    const membersController: MembersController = {
      view: membersView,
      notice: null,
      act: async () => true,
      actView: async () => undefined,
    };
    const captured: Array<ReturnType<typeof useMentionSources>> = [];
    function Probe({ tick }: { tick: number }) {
      const value = useMentionSources(entry, general, {
        channels: channelsController,
        members: membersController,
        live: liveView.workspace ?? undefined,
      });
      captured.push(value);
      return <span>{tick}</span>;
    }

    const { rerender } = render(<Probe tick={1} />);
    rerender(<Probe tick={2} />);
    expect(captured).toHaveLength(2);
    expect(captured[0]?.composerMentions.candidates).toBe(captured[1]?.composerMentions.candidates);
    expect(captured[0]?.mentionPeople).toBe(captured[1]?.mentionPeople);
  });

  it("omits inactive Slack DM participants from the picker while still rendering their names on existing/unsent mentions", async () => {
    const inactiveDmId = "44444444-4444-4444-8444-444444444444";
    const groupSlackDm = channel("c-group-slack-dm", "", {
      visibility: "private",
      memberCount: 3,
      conversation: {
        people: [{ ...ada, isYou: true, isInWorkspace: true }],
        slackPeople: [
          {
            id: nadiaId,
            name: "Nadia Rivera",
            external: true,
            company: "Example Partner",
            hasPicture: false,
          },
          {
            id: inactiveDmId,
            name: "Former Partner",
            external: true,
            company: "Example Partner",
            inactive: true,
          },
        ],
        slack: {
          kind: "mpim",
          external: true,
          broughtInByUserId: ada.userId,
          broughtInByName: ada.name,
          linkedAt: "2026-11-20T00:00:00.000Z",
        },
        isNotes: false,
        lastEntryAt: null,
      },
    });
    stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces: workspacesView,
      slack: slackConnectedView,
      channels: {
        ...emptyChannels,
        workspace: {
          accountId: adaAccount.id,
          workspaceId: engineId,
          status: "loaded",
          channels: [general, groupSlackDm],
          selectedChannelId: groupSlackDm.id,
          viewedChannel: null,
          people: null,
          browse: null,
          candidates: null,
        },
      },
      members: membersView,
      live: liveView,
      messages: messagesView(groupSlackDm, {
        unsent: [
          {
            clientMessageId: "unsent-inactive-1",
            text: `Earlier note about <@${inactiveDmId}>`,
            authorName: ada.name,
            status: "sending",
            problem: null,
            canDelete: true,
            canTryAgain: false,
            reply: null,
          },
        ],
      }),
    });
    render(<App />);

    // Existing/unsent mention of the inactive Slack participant still renders their name.
    const dmRegion = await screen.findByRole("region", {
      name: "Messages in Nadia Rivera, Former Partner",
    });
    expect(dmRegion.querySelector("[data-status='sending'] [data-mention]")?.textContent).toBe(
      "@Former Partner (in Slack)",
    );

    // Picker offers active Nadia Rivera (and workspace members), never inactive Former Partner.
    const box = await textBox("Nadia Rivera, Former Partner");
    await like.type(box, "@");
    const list = await picker();
    expect(optionNames(list)).toEqual([
      "NNadia RiveraExample Partner· Slack",
      "GGrace Hopper, onlineNot in this channel",
      "LLinus Torvalds, offlineNot in this channel",
      "MMary Shelley, offlineNot in this channel",
    ]);
  });

  it("searches the server for omitted Slack-only teammates when slackPeopleHasMore is true", async () => {
    const zoeId = "55555555-5555-4555-8555-555555555555";
    const initialChannels: ChannelsViewEncoded = {
      ...emptyChannels,
      workspace: {
        accountId: adaAccount.id,
        workspaceId: engineId,
        status: "loaded",
        channels: [general, sharedChannel],
        selectedChannelId: sharedChannel.id,
        viewedChannel: null,
        people: {
          channelId: sharedChannel.id,
          status: "loaded",
          people: [person(ada), person(grace)],
          slackPeople: [
            {
              id: nadiaId,
              name: "Nadia Rivera",
              external: true,
              company: "Example Partner",
              inChannel: true,
            },
          ],
          slackPeopleHasMore: true,
        },
        browse: null,
        candidates: null,
      },
    };
    const zeke = stubZeke({
      view: { ...emptyView, accounts: [adaAccount] },
      workspaces: workspacesView,
      slack: slackConnectedView,
      channels: initialChannels,
      searchChannelSlackPeople: async (_accountId, _workspaceId, _channelId, query) => {
        if (query.includes("zoe")) {
          return {
            ...initialChannels,
            workspace: {
              ...initialChannels.workspace!,
              people: {
                ...initialChannels.workspace!.people!,
                slackPeople: [
                  ...(initialChannels.workspace!.people!.slackPeople ?? []),
                  {
                    id: zoeId,
                    name: "Zoe Zhang",
                    external: false,
                    company: null,
                    inChannel: false,
                  },
                ],
              },
            },
          };
        }
        return initialChannels;
      },
      members: membersView,
      live: liveView,
      messages: messagesView(sharedChannel),
    });
    render(<App />);

    const box = await textBox("#shared-partner");
    await like.type(box, "cc @zoe");
    await waitFor(() =>
      expect(zeke.slackPeopleSearches.map((call) => call.query)).toContain("zoe"),
    );
    const list = await picker();
    await waitFor(() =>
      expect(optionNames(list)).toEqual(["ZZoe ZhangSlack · Not in this channel"]),
    );
    await like.keys(box, "Enter");
    await waitFor(() => expect(box.value).toBe("cc @Zoe Zhang "));
    expect(boxChips()).toEqual([["@Zoe Zhang", "slack"]]);
    await like.keys(box, "Enter");
    await waitFor(() => expect(sentTexts(zeke)).toEqual([`cc <@${zoeId}> `]));

    // A 0-match @query does not leave an empty popup stuck open and Enter still sends.
    await like.type(box, "ping @zzz");
    await waitFor(() =>
      expect(zeke.slackPeopleSearches.map((call) => call.query)).toContain("zzz"),
    );
    expect(screen.queryByRole("listbox")).toBeNull();
    await like.keys(box, "Enter");
    await waitFor(() => expect(sentTexts(zeke)).toEqual([`cc <@${zoeId}> `, "ping @zzz"]));

    // Starting a new @ session allows re-searching after a live reload resets slackPeople.
    zeke.pushChannels(initialChannels);
    const searchesBefore = zeke.slackPeopleSearches.length;
    await like.type(box, "again @zoe");
    await waitFor(() =>
      expect(zeke.slackPeopleSearches.slice(searchesBefore).map((call) => call.query)).toContain(
        "zoe",
      ),
    );
    const reopened = await picker();
    await waitFor(() =>
      expect(optionNames(reopened)).toEqual(["ZZoe ZhangSlack · Not in this channel"]),
    );
  });
});
