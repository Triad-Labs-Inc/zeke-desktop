// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { MessagesViewEncoded } from "@zeke/shared";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { messageTextProblem } from "@zeke/shared/messageText";
import { loadEmojiNames } from "../src/renderer/lib/emojiNames.ts";
import { slackLinkedWords } from "../src/renderer/components/slack-history.tsx";
import { formatTime } from "../src/renderer/lib/messageGroups.ts";
import { quickReactionLabel, reactionPillLabel } from "../src/renderer/lib/messageReactions.ts";
import { useFileState } from "../src/renderer/lib/useMessageFiles.ts";
import {
  adaAccount,
  emptyChannels,
  emptyMessages,
  emptyView,
  installDialogShims,
  stubZeke,
} from "./fakeZeke.tsx";

// Checks that the memoised message list renders again only the rows that
// changed. It counts rows by watching the real `formatTime`, so it relies
// on a message row formatting its time exactly once per render: if that
// changes, change how this test counts.
vi.mock("../src/renderer/lib/messageGroups.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/renderer/lib/messageGroups.ts")>();
  return { ...original, formatTime: vi.fn<typeof original.formatTime>(original.formatTime) };
});

// A pill names itself once per render, and the bar names each quick
// reaction once per render: how the connection test counts them.
vi.mock("../src/renderer/lib/messageReactions.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/renderer/lib/messageReactions.ts")>();
  return {
    ...original,
    reactionPillLabel: vi.fn<typeof original.reactionPillLabel>(original.reactionPillLabel),
    quickReactionLabel: vi.fn<typeof original.quickReactionLabel>(original.quickReactionLabel),
  };
});

// The line of a Slack link says its words once per render: how the
// linked channel's test counts it.
vi.mock("../src/renderer/components/slack-history.tsx", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../src/renderer/components/slack-history.tsx")>();
  return {
    ...original,
    slackLinkedWords: vi.fn<typeof original.slackLinkedWords>(original.slackLinkedWords),
  };
});

// Checks that an open edit box does not render for an upload's progress.
// It counts the boxes' renders by watching the real `messageTextProblem`,
// which each box calls once per render on its own text.
vi.mock("@zeke/shared/messageText", async (importOriginal) => {
  const original = await importOriginal<typeof import("@zeke/shared/messageText")>();
  return {
    ...original,
    messageTextProblem: vi.fn<typeof original.messageTextProblem>(original.messageTextProblem),
  };
});

// Checks that a download's progress renders only its own card. It counts
// each picture tile's and file card's renders by watching the real
// `useFileState`, which each calls once per render for its own file.
vi.mock("../src/renderer/lib/useMessageFiles.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/renderer/lib/useMessageFiles.ts")>();
  return { ...original, useFileState: vi.fn<typeof original.useFileState>(original.useFileState) };
});

// The edit box scrolls itself into view, which jsdom cannot.
installDialogShims();

// The emoji's names, which the quick reactions say, loaded before any row draws.
beforeAll(async () => {
  await loadEmojiNames();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const engineId = "w-engine";
const generalId = "c-general";
type MessageEncoded = NonNullable<MessagesViewEncoded["channel"]>["messages"][number];

/**
 * `count` messages from three people taking turns in runs of four, a
 * minute apart, as fresh objects each time, as every push from the main
 * process is.
 */
const manyMessages = (count: number): MessageEncoded[] =>
  Array.from({ length: count }, (_, index) => {
    const person = Math.floor(index / 4) % 3;
    return {
      id: `m-${index + 1}`,
      sequence: index + 1,
      position: index + 1,
      author: {
        userId: `u-${person}`,
        name: ["Ada Lovelace", "Grace Hopper", "Alan Turing"][person]!,
      },
      isOwn: false,
      text: `Message number ${index + 1}, with **some** text and \`code\`.`,
      sentAt: new Date(Date.UTC(2026, 9, 1) + index * 60_000).toISOString(),
      event: null,
      thread: null,
      reply: null,
      mentions: null,
      mentionsReader: false,
      // Some edited, and the first person's the reader's own: neither may
      // make a row render again when it did not change.
      editedAt: index % 5 === 0 ? new Date(Date.UTC(2026, 9, 2)).toISOString() : null,
      change: index % 5 === 0 ? index + 1 : 0,
      canEdit: person === 0,
      deleted: false,
      // Some with reactions, which must not make a row render again when
      // they did not change either.
      reactions:
        index % 7 === 0
          ? [
              {
                emoji: "👍",
                count: 2,
                reacted: false,
                people: [{ userId: "u-1", name: "Grace Hopper" }],
              },
            ]
          : [],
    };
  });

const messagesView = (
  messages: MessageEncoded[],
  extra: Partial<NonNullable<MessagesViewEncoded["channel"]>> = {},
): MessagesViewEncoded => ({
  ...emptyMessages,
  channel: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    channelId: generalId,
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
    ...extra,
  },
});

/**
 * How many messages are loaded. Whether a push that adds one message
 * renders only the new row does not depend on how many there are, so a
 * few hundred prove it without slowing the suite.
 */
const loaded = 200;

function renderList(messages: MessageEncoded[], moderates = false) {
  const zeke = stubZeke({
    view: { ...emptyView, accounts: [adaAccount] },
    workspaces: {
      _tag: "WorkspacesView",
      accounts: [
        {
          accountId: adaAccount.id,
          status: "loaded",
          workspaces: [{ id: engineId, name: "Analytical Engine", role: "member" }],
        },
      ],
      selected: { accountId: adaAccount.id, workspaceId: engineId },
      notice: null,
    },
    channels: {
      ...emptyChannels,
      workspace: {
        accountId: adaAccount.id,
        workspaceId: engineId,
        status: "loaded",
        channels: [
          {
            id: generalId,
            name: "general",
            visibility: "public",
            isGeneral: true,
            isInChannel: true,
            isCreator: false,
            memberCount: 3,
            conversation: null,
          },
        ],
        selectedChannelId: generalId,
        viewedChannel: null,
        people: null,
        browse: null,
        candidates: null,
      },
    },
    messages: messagesView(messages, { moderates }),
  });
  render(<App />);
  return zeke;
}

/** The channel's box holding one file on its way, `uploadedBytes` of its 1000 uploaded. */
const progress = (uploadedBytes: number) => ({
  _tag: "AttachmentsView" as const,
  drafts: [
    {
      draft: {
        accountId: adaAccount.id,
        workspaceId: engineId,
        channelId: generalId,
        parentMessageId: null,
      },
      attachments: [
        {
          id: "a-1",
          name: "report.pdf",
          size: 1000,
          kind: null,
          status: "uploading" as const,
          uploadedBytes,
          problem: null,
          canRetry: false,
          wantsPreview: false,
          media: null,
        },
      ],
      notice: null,
      offline: false,
      canSend: true,
      storageFull: false,
      sending: null,
      sendEnded: null,
    },
  ],
});

/** A picture of a message, named after its id. */
const picture = (id: string) => ({
  id,
  name: `${id}.jpg`,
  size: 100_000,
  kind: "jpeg" as const,
  width: 800,
  height: 600,
  hasPreview: true,
});

/** The loaded messages, the last two carrying three pictures and a file. */
const withFiles = (): MessageEncoded[] => {
  const messages = manyMessages(loaded);
  messages[loaded - 2] = {
    ...messages[loaded - 2]!,
    files: [picture("f-1"), picture("f-2"), picture("f-3")],
  };
  messages[loaded - 1] = {
    ...messages[loaded - 1]!,
    files: [
      {
        id: "f-report",
        name: "report.pdf",
        size: 1000,
        kind: null,
        width: null,
        height: null,
        hasPreview: false,
      },
    ],
  };
  return messages;
};

const downloading = (received: number) => ({
  unavailable: [],
  waiting: [{ accountId: adaAccount.id, fileId: "f-2", rendition: "preview" as const }],
  attempts: [{ accountId: adaAccount.id, fileId: "f-2", attempt: received }],
  downloads: [
    {
      accountId: adaAccount.id,
      fileId: "f-report",
      status: "downloading" as const,
      received,
      size: 1000,
    },
  ],
  slackDownloads: [],
  refused: [],
  unplayable: [],
  unopenable: [],
});

/** A download's progress alone: no picture's state changes with it. */
const onlyProgress = (received: number) => ({
  ...downloading(received),
  attempts: [],
  waiting: [],
});

/** The loaded messages, every third from someone only in Slack (Dana), the rest from members. */
const withSlack = (): MessageEncoded[] =>
  manyMessages(loaded).map((message, index) =>
    index % 3 === 0
      ? {
          ...message,
          author: null,
          canEdit: false,
          fromSlack: true,
          slackAuthor: {
            slackPersonId: "s-dana",
            name: "Dana Okafor",
            kind: "person",
            company: null,
            hasPicture: false,
          },
        }
      : message,
  );

/**
 * The loaded messages, every fourth from Slack with a Slack file left in
 * Slack and one on its way, whose copy has landed on the fourth from last
 * when `copied`.
 */
const withSlackFiles = (copied: boolean): MessageEncoded[] =>
  manyMessages(loaded).map((message, index) =>
    index % 4 === 0
      ? {
          ...message,
          fromSlack: true,
          slackFiles: [
            {
              position: 0,
              name: `deck ${index}.key`,
              size: 300_000_000,
              state: "in-slack" as const,
              link: "https://acme.slack.com/files/U1/F1/x",
              downloadable: true,
            },
            ...(copied && index === loaded - 4
              ? []
              : [
                  {
                    position: 1,
                    name: `photo ${index}.png`,
                    size: null,
                    state: "copying" as const,
                    link: null,
                    downloadable: false,
                  },
                ]),
          ],
        }
      : message,
  );

/**
 * The loaded messages of a Slack channel linked to a channel that had
 * messages: every third one copied from Slack, among the channel's own by
 * position, and the link's line in their middle; `extra` more after it.
 */
const withLink = (extra = 0): MessageEncoded[] =>
  manyMessages(loaded + extra).map((message, index) =>
    index === Math.floor(loaded / 2)
      ? {
          ...message,
          author: null,
          text: "",
          canEdit: false,
          editedAt: null,
          change: 0,
          reactions: [],
          event: { slackChannelName: "general" },
        }
      : index % 3 === 0 && index < loaded / 2
        ? { ...message, sequence: 10_000 - index, slackHistory: true, copiedFromSlack: true }
        : message,
  );

/** A Slack file's download on its way, alone. */
const slackProgress = (received: number) => ({
  ...onlyProgress(0),
  downloads: [],
  slackDownloads: [
    {
      accountId: adaAccount.id,
      messageId: "m-1",
      position: 0,
      status: "downloading" as const,
      received,
      size: 1000,
    },
  ],
});

/**
 * Every third message mentions the reader and someone else, and every
 * sixth counts as a mention of the reader (but `bandless`): chips and
 * bands, as fresh objects each time.
 */
const mentioning = (bandless = -1) =>
  manyMessages(loaded).map((message, index) =>
    index % 3 === 0
      ? {
          ...message,
          text: `Hi <@${adaAccount.id}> and <@u-1> <!here>`,
          mentions: {
            people: [
              { userId: adaAccount.id, name: "Ada Lovelace" },
              { userId: "u-1", name: "Grace Hopper" },
            ],
            channel: false,
            here: true,
          },
          mentionsReader: index % 6 === 0 && index !== bandless,
        }
      : message,
  );

/** The messages, every ninth the reader's own with a link preview. */
const withPreviews = () =>
  manyMessages(loaded).map((message, index) =>
    index % 9 === 0
      ? {
          ...message,
          isOwn: true,
          linkPreviews: [
            {
              position: 0,
              url: `https://fernhill.example/${index}`,
              state: "ready" as const,
              source: "page" as const,
              siteName: "Fernhill",
              title: "Plans and pricing",
              hasImage: false,
              hasIcon: false,
            },
          ],
        }
      : message,
  );

/** A custom emoji view of the workspace with `emoji`. */
const emojiOf = (emoji: ReadonlyArray<{ id: string; name: string }>) => ({
  _tag: "CustomEmojiView" as const,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded" as const,
    emoji: emoji.map((one) => ({
      ...one,
      aliases: [],
      animated: false,
      width: 64,
      height: 64,
      source: "zeke" as const,
      addedBy: null,
      addedAt: "2026-10-01T00:00:00.000Z",
      canRemove: false,
    })),
    limit: 2000,
    canAdd: true,
    canImport: false,
    slackImport: null,
    adding: false,
    addFailure: null,
    removing: [],
    removeFailure: null,
    startingImport: false,
    importFailure: null,
  },
  notice: null,
});

describe("Adding a message to the list", () => {
  it("renders only the new row when a push adds one message", async () => {
    const zeke = renderList(manyMessages(loaded));
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(loaded);

    const renders = vi.mocked(formatTime);
    renders.mockClear();
    act(() => zeke.pushMessages(messagesView(manyMessages(loaded + 1))));
    expect(within(list).getAllByRole("listitem")).toHaveLength(loaded + 1);
    // Only the new row renders; the others compare equal and are skipped.
    expect(renders).toHaveBeenCalledTimes(1);
  });

  it("renders no row for an equal view of messages with mention chips and the band, and only the row whose band changed", async () => {
    const zeke = renderList(mentioning());
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    expect(list.querySelectorAll('[data-mention="you"]').length).toBeGreaterThan(0);
    expect(list.querySelectorAll("[data-mentions-reader]").length).toBeGreaterThan(0);
    const renders = vi.mocked(formatTime);
    renders.mockClear();
    act(() => zeke.pushMessages(messagesView(mentioning())));
    expect(renders).not.toHaveBeenCalled();
    act(() => zeke.pushMessages(messagesView(mentioning(0))));
    expect(renders).toHaveBeenCalledTimes(1);
  });

  it("renders no row for an equal view of a linked channel's history and line, and only the new row after them", async () => {
    const zeke = renderList(withLink());
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    expect(
      within(list)
        .getAllByRole("listitem")
        .filter((item) => item.hasAttribute("data-slack-linked-line")),
    ).toHaveLength(1);
    const renders = vi.mocked(formatTime);
    const lineRenders = vi.mocked(slackLinkedWords);
    renders.mockClear();
    lineRenders.mockClear();
    // An equal view, as fresh objects: every row and the line compare equal.
    act(() => zeke.pushMessages(messagesView(withLink())));
    expect(renders).not.toHaveBeenCalled();
    expect(lineRenders).not.toHaveBeenCalled();
    act(() => zeke.pushMessages(messagesView(withLink(1))));
    expect(renders).toHaveBeenCalledTimes(1);
    expect(lineRenders).not.toHaveBeenCalled();
  });

  it("renders only the rows the bar moves between when the pointer moves", async () => {
    renderList(manyMessages(loaded));
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    const rows = within(list).getAllByRole("listitem");
    const renders = vi.mocked(formatTime);
    const user = userEvent.setup();
    renders.mockClear();
    await user.hover(rows[10]!);
    // The row gaining the bar, and no other.
    expect(renders).toHaveBeenCalledTimes(1);
    renders.mockClear();
    await user.hover(rows[11]!);
    // The one losing it and the one gaining it.
    expect(renders).toHaveBeenCalledTimes(2);
    renders.mockClear();
    // Within the same row: nothing.
    await user.hover(within(rows[11]!).getByRole("toolbar"));
    expect(renders).not.toHaveBeenCalled();
    expect(within(list).getAllByRole("toolbar", { name: "Message actions" })).toHaveLength(1);
  });

  it("renders only the row whose edit box opens", async () => {
    renderList(manyMessages(loaded));
    await screen.findByRole("region", { name: "Messages in #general" });
    const renders = vi.mocked(formatTime);
    renders.mockClear();
    const box = screen.getByRole("textbox", { name: "Message #general" });
    act(() => {
      fireEvent.keyDown(box, { key: "ArrowUp" });
    });
    expect(screen.getByRole("textbox", { name: "Edit message" })).toBeTruthy();
    expect(renders).toHaveBeenCalledTimes(1);
  });

  it("renders no row when an upload in the message box moves on", async () => {
    const zeke = renderList(manyMessages(loaded));
    await screen.findByRole("region", { name: "Messages in #general" });
    await vi.waitFor(() => {
      act(() => zeke.pushAttachments(progress(100)));
      expect(screen.getByRole("progressbar", { name: "Uploading report.pdf" })).toBeTruthy();
    });
    const renders = vi.mocked(formatTime);
    renders.mockClear();
    act(() => zeke.pushAttachments(progress(400)));
    act(() => zeke.pushAttachments(progress(700)));
    expect(
      screen
        .getByRole("progressbar", { name: "Uploading report.pdf" })
        .getAttribute("aria-valuenow"),
    ).toBe("70");
    // Only the message box drew the progress; no row rendered.
    expect(renders).not.toHaveBeenCalled();
  });

  it("renders no open edit box when an upload in the message box moves on", async () => {
    const zeke = renderList(manyMessages(loaded));
    await screen.findByRole("region", { name: "Messages in #general" });
    await vi.waitFor(() => {
      act(() => zeke.pushAttachments(progress(100)));
      expect(screen.getByRole("progressbar", { name: "Uploading report.pdf" })).toBeTruthy();
    });
    const box = screen.getByRole("textbox", { name: "Message #general" });
    act(() => {
      fireEvent.keyDown(box, { key: "ArrowUp" });
    });
    expect(screen.getByRole("textbox", { name: "Edit message" })).toBeTruthy();
    const checks = vi.mocked(messageTextProblem);
    checks.mockClear();
    act(() => zeke.pushAttachments(progress(400)));
    act(() => zeke.pushAttachments(progress(700)));
    expect(
      screen
        .getByRole("progressbar", { name: "Uploading report.pdf" })
        .getAttribute("aria-valuenow"),
    ).toBe("70");
    // The channel's box, empty, rendered for the progress; the edit box,
    // holding the message's text, never did.
    expect(checks.mock.calls.some(([text]) => text === "")).toBe(true);
    expect(checks.mock.calls.filter(([text]) => text !== "")).toEqual([]);
  });

  it("renders no row when the delete confirmation opens", async () => {
    renderList(manyMessages(loaded));
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    const rows = within(list).getAllByRole("listitem");
    const user = userEvent.setup();
    // The first person's: the reader's own, which they may delete.
    await user.hover(rows[1]!);
    const renders = vi.mocked(formatTime);
    renders.mockClear();
    await user.keyboard("{Backspace}");
    expect(await screen.findByRole("alertdialog")).toBeTruthy();
    // The dialog's quote formats its time once; no row renders.
    expect(renders).toHaveBeenCalledTimes(1);
  });

  for (const moderates of [false, true]) {
    it(`renders no row when the connection drops and returns, ${moderates ? "for an owner or admin" : "for a member"}`, async () => {
      const messages = manyMessages(loaded);
      const zeke = renderList(messages, moderates);
      const list = await screen.findByRole("region", { name: "Messages in #general" });
      const rows = within(list).getAllByRole("listitem");
      const user = userEvent.setup();
      // The bar on one of the reader's own rows, which every reader may edit and delete.
      await user.hover(rows[1]!);
      const renders = vi.mocked(formatTime);
      renders.mockClear();
      act(() =>
        zeke.pushMessages(messagesView(messages, { moderates, editAvailability: "offline" })),
      );
      act(() =>
        zeke.pushMessages(messagesView(messages, { moderates, editAvailability: "available" })),
      );
      act(() =>
        zeke.pushMessages(messagesView(messages, { moderates, editAvailability: "offline" })),
      );
      expect(renders).not.toHaveBeenCalled();
      // The bar mounted says why, from the list's reason.
      await user.click(within(rows[1]!).getByRole("button", { name: "More" }));
      const item = await screen.findByRole("menuitem", { name: /Delete message/ });
      expect(item.textContent).toContain("You are offline");
    });
  }

  it("renders only the row whose reactions change", async () => {
    const zeke = renderList(manyMessages(loaded));
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    const renders = vi.mocked(formatTime);
    renders.mockClear();
    const changed = manyMessages(loaded).map((message) =>
      message.id === "m-50"
        ? {
            ...message,
            reactions: [{ emoji: "🎉", count: 1, reacted: true, people: [] }],
          }
        : message,
    );
    act(() => zeke.pushMessages(messagesView(changed)));
    const row = within(list).getAllByRole("listitem")[49]!;
    expect(
      within(row).getByRole("button", { name: "party popper, 1 reaction, including yours" }),
    ).toBeTruthy();
    expect(renders).toHaveBeenCalledTimes(1);
  });

  it("renders no row for an equal view of messages with link previews, and only the row whose preview change failed", async () => {
    const zeke = renderList(withPreviews());
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    const renders = vi.mocked(formatTime);
    renders.mockClear();
    act(() => zeke.pushMessages(messagesView(withPreviews())));
    expect(renders).not.toHaveBeenCalled();
    act(() =>
      zeke.pushMessages(
        messagesView(withPreviews(), {
          linkPreviewChanges: [
            { messageId: "m-10", action: "remove", status: "failed", problem: "offline" },
          ],
        }),
      ),
    );
    const row = within(list).getAllByRole("listitem")[9]!;
    expect(row.textContent).toContain("Preview not removed. You are offline.");
    expect(renders).toHaveBeenCalledTimes(1);
  });

  it("renders no row when the quick reactions change", async () => {
    const zeke = renderList(manyMessages(loaded));
    await screen.findByRole("region", { name: "Messages in #general" });
    const renders = vi.mocked(formatTime);
    renders.mockClear();
    act(() =>
      zeke.pushComposerChoices({
        _tag: "ComposerChoicesView",
        formattingShown: true,
        recentEmoji: [],
        quickReactions: ["🚀", "👍", "✅"],
      }),
    );
    expect(renders).not.toHaveBeenCalled();
  });

  it("renders no row when the custom emoji change: only the `:name:` they draw", async () => {
    const messages = manyMessages(loaded).map((one, index) =>
      index === 3 ? { ...one, text: "Shipped :stone: today" } : one,
    );
    const zeke = renderList(messages);
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    const renders = vi.mocked(formatTime);
    renders.mockClear();
    act(() => zeke.pushCustomEmoji(emojiOf([{ id: "e-1", name: "stone" }])));
    expect(within(list).getByRole("img", { name: ":stone:" })).toBeTruthy();
    // An add's progress changes nothing the leaves draw: nothing renders.
    act(() =>
      zeke.pushCustomEmoji({
        ...emojiOf([{ id: "e-1", name: "stone" }]),
        workspace: { ...emojiOf([{ id: "e-1", name: "stone" }]).workspace, adding: true },
      }),
    );
    act(() => zeke.pushCustomEmoji(emojiOf([{ id: "e-2", name: "other" }])));
    expect(within(list).queryByRole("img", { name: ":stone:" })).toBeNull();
    expect(renders).not.toHaveBeenCalled();
  });

  it("renders no row for an equal view of messages from Slack, or when a profile card opens and closes", async () => {
    const zeke = renderList(withSlack());
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    const renders = vi.mocked(formatTime);
    renders.mockClear();
    // An equal view, as fresh objects: every row compares equal.
    act(() => zeke.pushMessages(messagesView(withSlack())));
    expect(renders).not.toHaveBeenCalled();
    const row = within(list).getAllByRole("listitem")[0]!;
    const user = userEvent.setup();
    // The bar comes to the row first, which renders it.
    await user.hover(row);
    renders.mockClear();
    await user.click(within(row).getByRole("button", { name: "Dana Okafor" }));
    expect(await screen.findByRole("dialog", { name: "Dana Okafor" })).toBeTruthy();
    expect(renders).not.toHaveBeenCalled();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Dana Okafor" })).toBeNull();
    expect(renders).not.toHaveBeenCalled();
  });

  it("renders no row for an equal view of messages with Slack files, and only the row whose Slack file changed", async () => {
    const zeke = renderList(withSlackFiles(false));
    await screen.findByRole("region", { name: "Messages in #general" });
    const renders = vi.mocked(formatTime);
    renders.mockClear();
    act(() => zeke.pushMessages(messagesView(withSlackFiles(false))));
    expect(renders).not.toHaveBeenCalled();
    // One copy landed: that row alone renders.
    act(() => zeke.pushMessages(messagesView(withSlackFiles(true))));
    expect(renders).toHaveBeenCalledTimes(1);
  });

  it("renders only the downloading Slack file's card, and no row, as its download moves on", async () => {
    const zeke = renderList(withSlackFiles(false));
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    act(() => zeke.pushMessageFiles(slackProgress(100)));
    expect(within(list).getByText("Downloading… 10%")).toBeTruthy();
    const rows = vi.mocked(formatTime);
    rows.mockClear();
    act(() => zeke.pushMessageFiles(slackProgress(400)));
    act(() => zeke.pushMessageFiles(slackProgress(700)));
    expect(within(list).getByText("Downloading… 70%")).toBeTruthy();
    // The card read its own state from the files store; no row rendered.
    expect(rows).not.toHaveBeenCalled();
  });

  it("renders no row when the emoji picker opens", async () => {
    // The picker measures its rows; jsdom lays nothing out.
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    renderList(manyMessages(loaded));
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    const row = within(list).getAllByRole("listitem")[0]!;
    const user = userEvent.setup();
    // The bar comes to the row first, which renders it.
    await user.hover(row);
    const renders = vi.mocked(formatTime);
    renders.mockClear();
    // The one under its pills; the bar has its own.
    await user.click(
      within(within(row).getByRole("toolbar", { name: "Reactions" })).getByRole("button", {
        name: "Add reaction",
      }),
    );
    expect(await screen.findByRole("dialog", { name: "Add reaction" })).toBeTruthy();
    expect(renders).not.toHaveBeenCalled();
  });

  it("renders no row and no pill when the connection drops: only the one bar", async () => {
    const messages = manyMessages(loaded);
    const zeke = renderList(messages);
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    const user = userEvent.setup();
    await user.hover(within(list).getAllByRole("listitem")[3]!);
    const rows = vi.mocked(formatTime);
    const pills = vi.mocked(reactionPillLabel);
    const bars = vi.mocked(quickReactionLabel);
    rows.mockClear();
    pills.mockClear();
    bars.mockClear();
    act(() => zeke.pushMessages(messagesView(messages, { editAvailability: "offline" })));
    expect(
      within(list)
        .getAllByRole("button", { name: "React with thumbs up" })[0]
        ?.getAttribute("aria-disabled"),
    ).toBe("true");
    expect(rows).not.toHaveBeenCalled();
    // No pill: the list's mark dims them (`data-reacting-blocked`).
    expect(pills).not.toHaveBeenCalled();
    expect(list.querySelector("[data-reacting-blocked]")).not.toBeNull();
    // The one bar, with its three quick reactions.
    expect(bars).toHaveBeenCalledTimes(3);
  });

  it("renders no row when a download moves on or a file's state changes", async () => {
    const zeke = renderList(withFiles());
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    act(() => zeke.pushMessageFiles(downloading(100)));
    expect(within(list).getByText("Downloading… 10%")).toBeTruthy();
    const renders = vi.mocked(formatTime);
    renders.mockClear();
    act(() => zeke.pushMessageFiles(downloading(400)));
    act(() =>
      zeke.pushMessageFiles({
        ...downloading(700),
        waiting: [],
        unavailable: [{ accountId: adaAccount.id, fileId: "f-3" }],
      }),
    );
    expect(within(list).getByText("Downloading… 70%")).toBeTruthy();
    expect(within(list).getByText("This file is no longer available.")).toBeTruthy();
    // Only the tiles and the card drew the changes; no row rendered.
    expect(renders).not.toHaveBeenCalled();
  });

  it("renders only the downloading card when its progress moves on", async () => {
    const zeke = renderList(withFiles());
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    act(() => zeke.pushMessageFiles(onlyProgress(100)));
    expect(within(list).getByText("Downloading… 10%")).toBeTruthy();
    const fileRenders = vi.mocked(useFileState);
    fileRenders.mockClear();
    act(() => zeke.pushMessageFiles(onlyProgress(400)));
    act(() => zeke.pushMessageFiles(onlyProgress(700)));
    expect(within(list).getByText("Downloading… 70%")).toBeTruthy();
    const rendersOf = (fileId: string) =>
      fileRenders.mock.calls.filter(([, id]) => id === fileId).length;
    expect(rendersOf("f-report")).toBe(2);
    // The pictures' state did not change: no tile rendered.
    expect(["f-1", "f-2", "f-3"].map(rendersOf)).toEqual([0, 0, 0]);
  });

  it("renders only the tile of the file retried when its attempt grows", async () => {
    const zeke = renderList(withFiles());
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    const fileRenders = vi.mocked(useFileState);
    fileRenders.mockClear();
    act(() =>
      zeke.pushMessageFiles({
        ...onlyProgress(0),
        downloads: [],
        attempts: [{ accountId: adaAccount.id, fileId: "f-2", attempt: 1 }],
      }),
    );
    const rendersOf = (fileId: string) =>
      fileRenders.mock.calls.filter(([, id]) => id === fileId).length;
    expect(rendersOf("f-2")).toBeGreaterThan(0);
    expect(["f-1", "f-3", "f-report"].map(rendersOf)).toEqual([0, 0, 0]);
    expect(within(list).getByRole("button", { name: "Open f-2.jpg" })).toBeTruthy();
  });

  it("renders no row when a picture opens large, moves on or closes", async () => {
    renderList(withFiles());
    const list = await screen.findByRole("region", { name: "Messages in #general" });
    const user = userEvent.setup();
    const opener = within(list).getByRole("button", { name: "Open f-1.jpg" });
    // The pointer over the picture shows its row's bar first, which renders that row.
    await user.hover(opener);
    const renders = vi.mocked(formatTime);
    renders.mockClear();
    await user.click(opener);
    expect(await screen.findByRole("dialog", { name: "f-1.jpg" })).toBeTruthy();
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("dialog", { name: "f-2.jpg" })).toBeTruthy();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(renders).not.toHaveBeenCalled();
  });
});
