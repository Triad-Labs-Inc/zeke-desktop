import { act, screen, waitFor } from "@testing-library/react";
import { button as buttonPrimitive } from "@ui-sdk/core/button";
import { mount } from "@ui-sdk/core/testing";
import type {
  AttachmentsViewEncoded,
  ChannelsViewEncoded,
  LiveViewEncoded,
  MembersViewEncoded,
  MessagesViewEncoded,
  UpdatesViewEncoded,
  WorkspacesViewEncoded,
} from "@zeke/shared";
import { expect } from "vitest";
import {
  adaAccount,
  emptyChannels,
  emptyLive,
  emptyMembers,
  emptyMessages,
  emptyView,
  emptyWorkspaces,
  graceAccount,
  idleUpdates,
} from "./fakeZeke.tsx";

/** What the window's draft tests show: two accounts, two workspaces, and a few places to write in. */

type WorkspaceChannels = NonNullable<ChannelsViewEncoded["workspace"]>;
export type ChannelEncoded = WorkspaceChannels["channels"][number];
export type ChannelMessages = NonNullable<MessagesViewEncoded["channel"]>;
type MessageEncoded = ChannelMessages["messages"][number];

export const engineId = "w-engine";
export const compilersId = "w-compilers";
export const accounts = { ...emptyView, accounts: [adaAccount, graceAccount] };

const ada = { userId: adaAccount.id, name: "Ada Lovelace" };
export const linus = { userId: "u-linus", name: "Linus Torvalds" };

const person = (who: { userId: string; name: string }) => ({
  ...who,
  email: `${who.userId}@example.invalid`,
  image: null,
  role: "member" as const,
  isYou: who.userId === ada.userId,
});

export const live: LiveViewEncoded = {
  ...emptyLive,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    connection: "connected",
    presence: [],
    othersOffline: false,
    typing: null,
  },
};

export const channel = (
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
export const general = channel("c-general", "general");
export const design = channel("c-design", "design");
/** The one-to-one with Linus. */
export const withLinus = channel("d-linus", "", {
  visibility: "private",
  memberCount: 2,
  conversation: {
    people: [
      { ...ada, isYou: true, isInWorkspace: true },
      { ...linus, isYou: false, isInWorkspace: true },
    ],
    isNotes: false,
    lastEntryAt: null,
  },
});

export const workspacesFor = (
  accountId: string = adaAccount.id,
  workspaceId = engineId,
): WorkspacesViewEncoded => ({
  ...emptyWorkspaces,
  accounts: [adaAccount.id, graceAccount.id].map((id) => ({
    accountId: id,
    status: "loaded",
    workspaces: [
      { id: engineId, name: "Analytical Engine", role: "member" },
      { id: compilersId, name: "Compilers", role: "member" },
    ],
  })),
  selected: { accountId, workspaceId },
});

export const channelsFor = (
  selected: ChannelEncoded = general,
  accountId: string = adaAccount.id,
  workspaceId = engineId,
  extra: Partial<WorkspaceChannels> = {},
): ChannelsViewEncoded => ({
  ...emptyChannels,
  workspace: {
    accountId,
    workspaceId,
    status: "loaded",
    channels: [general, design, withLinus],
    selectedChannelId: selected.id,
    viewedChannel: null,
    people: {
      channelId: selected.id,
      status: "loaded",
      people: [person(ada), person(linus)],
    },
    browse: null,
    candidates: null,
    ...extra,
  },
});

export const members: MembersViewEncoded = {
  ...emptyMembers,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    members: [ada, linus].map((who) => ({
      ...person(who),
      accessEndsAt: null,
      joinedAt: "2026-11-01T10:00:00.000Z",
      accessEnded: false,
    })),
    invites: null,
    createdInvite: null,
  },
};

/** One of Ada's own messages, with a thread. */
export const plan: MessageEncoded = {
  id: "m-plan",
  sequence: 1,
  position: 1,
  author: ada,
  isOwn: true,
  text: "The plan",
  sentAt: "2026-11-25T10:00:00.000Z",
  event: null,
  thread: null,
  reply: null,
  mentions: null,
  mentionsReader: false,
  editedAt: null,
  change: 0,
  canEdit: true,
  deleted: false,
  reactions: [],
};

export const openThread: NonNullable<ChannelMessages["thread"]> = {
  parentMessageId: plan.id,
  status: "loaded",
  parent: plan,
  replies: [],
  hasOlder: false,
  olderStatus: "idle",
  unsent: [],
  newAfterSequence: null,
  following: false,
};

export const messagesFor = (
  shown: ChannelEncoded = general,
  accountId: string = adaAccount.id,
  workspaceId = engineId,
  extra: Partial<ChannelMessages> = {},
): MessagesViewEncoded => ({
  ...emptyMessages,
  channel: {
    accountId,
    workspaceId,
    channelId: shown.id,
    status: "loaded",
    messages: [plan],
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

/** A newer version, downloaded: the sidebar offers Restart to update. */
export const updateReady: UpdatesViewEncoded = {
  ...idleUpdates,
  status: "ready",
  newVersion: "0.2.0",
};

/** One file attached in the box of `channelId`, uploaded. */
export const oneFileIn = (
  channelId: string,
  parentMessageId: string | null = null,
): AttachmentsViewEncoded => ({
  _tag: "AttachmentsView",
  drafts: [
    {
      draft: { accountId: adaAccount.id, workspaceId: engineId, channelId, parentMessageId },
      attachments: [
        {
          id: "file-1",
          name: "numbers.csv",
          size: 2048,
          kind: null,
          media: null,
          status: "ready",
          uploadedBytes: 2048,
          problem: null,
          canRetry: false,
          wantsPreview: false,
        },
      ],
      notice: null,
      sending: null,
      sendEnded: null,
      canSend: true,
      offline: false,
      storageFull: false,
    },
  ],
});

/** The box of a place by the name it goes by, once it shows. */
export const boxOf = (name: string) =>
  screen.findByRole<HTMLTextAreaElement>("textbox", { name: `Message ${name}` });
export const threadBox = () =>
  screen.findByRole<HTMLTextAreaElement>("textbox", { name: /^Reply/ });

export const holds = (box: () => Promise<HTMLTextAreaElement>, text: string) =>
  waitFor(async () => expect((await box()).value).toBe(text));

/** Types and presses as a person does: a picker trusts only such events (see `mentions.test.tsx`). */
export const like = {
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
