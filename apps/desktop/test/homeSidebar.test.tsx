// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { ChannelsViewEncoded, LiveViewEncoded, UnreadViewEncoded } from "@zeke/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import { engineId, oneAccount, workspacesAs } from "./docsFixtures.tsx";
import { adaAccount, emptyChannels, installDialogShims, stubZeke } from "./fakeZeke.tsx";

/*
 * Home's sidebar: bright means new. What a row looks like by its classes
 * (jsdom draws nothing), and that a screen reader still hears everything
 * that is no longer drawn: Slack, away and offline, the person's whole name
 * and how many channels they are in.
 */

installDialogShims();

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

type ChannelEncoded = NonNullable<ChannelsViewEncoded["workspace"]>["channels"][number];

const channel = (name: string, extra: Partial<ChannelEncoded> = {}): ChannelEncoded => ({
  id: `c-${name}`,
  name,
  visibility: "public",
  isGeneral: name === "general",
  isInChannel: true,
  isCreator: false,
  memberCount: 3,
  conversation: null,
  ...extra,
});

/** Ada's conversation with `names`; her notes with none. */
const conversation = (names: ReadonlyArray<string>, ownName = "Ada Lovelace"): ChannelEncoded =>
  channel("", {
    id: `d-${names.join("-") || "notes"}`,
    visibility: "private",
    memberCount: names.length + 1,
    conversation: {
      people: [
        { userId: adaAccount.id, name: ownName, isYou: true, isInWorkspace: true },
        ...names.map((name) => ({
          userId: `u-${name}`,
          name,
          isYou: false,
          isInWorkspace: true,
        })),
      ],
      isNotes: names.length === 0,
      lastEntryAt: null,
    },
  });

const partners = channel("partners", {
  visibility: "private",
  slack: { channelName: "partners", shared: true },
});

const unread = (
  channels: NonNullable<UnreadViewEncoded["workspaces"][number]>["channels"],
  muted: ReadonlyArray<string> = [],
): UnreadViewEncoded => ({
  _tag: "UnreadView",
  workspaces: [
    {
      accountId: adaAccount.id,
      workspaceId: engineId,
      channels,
      notifySettings: muted.map((channelId) => ({ channelId, setting: "nothing" as const })),
    },
  ],
  newLine: null,
});

const presence = (
  people: NonNullable<NonNullable<LiveViewEncoded["workspace"]>["presence"]>,
): LiveViewEncoded => ({
  _tag: "LiveView",
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    connection: "connected",
    presence: people,
    othersOffline: true,
    typing: null,
  },
});

/** Home, with `#general` on screen. */
const renderHome = async (
  channels: ReadonlyArray<ChannelEncoded>,
  options: Parameters<typeof stubZeke>[0] = {},
) => {
  stubZeke({
    view: oneAccount,
    workspaces: workspacesAs("member"),
    channels: {
      ...emptyChannels,
      workspace: {
        accountId: adaAccount.id,
        workspaceId: engineId,
        status: "loaded",
        channels: [channel("general"), ...channels],
        selectedChannelId: "c-general",
        viewedChannel: null,
        people: null,
        browse: null,
        candidates: null,
      },
    },
    ...options,
  });
  render(<App />);
  const sidebar = await screen.findByRole("complementary", { name: "Workspace" });
  await within(sidebar).findByRole("button", { name: "general" });
  return sidebar;
};

const isBright = (row: HTMLElement) => row.classList.contains("text-sidebar-foreground");
const isSemibold = (row: HTMLElement) => row.classList.contains("font-semibold");
const online = (row: HTMLElement) => row.querySelector('[data-presence="online"]');

/** The notes' words to the eye. */
const eyeWords = (row: HTMLElement) =>
  [...(row.querySelector('[title][aria-hidden="true"].flex')?.children ?? [])].map(
    (each) => each.textContent,
  );
const arrowOf = (heading: HTMLElement) => heading.querySelector("svg");

describe("A row of Home's sidebar", () => {
  it("is grey once read, bright and semibold while unread, and bright on screen", async () => {
    const sidebar = await renderHome([channel("design"), channel("launch"), channel("team")], {
      unread: unread(
        [
          { channelId: "c-launch", unreadCount: 3, mentionCount: 0 },
          { channelId: "c-team", unreadCount: 3, mentionCount: 2 },
        ],
        ["c-team"],
      ),
    });
    const row = (name: string) => within(sidebar).getByRole("button", { name });
    expect(isBright(row("design"))).toBe(false);
    expect(isSemibold(row("design"))).toBe(false);
    expect(isBright(row("launch, unread"))).toBe(true);
    expect(isSemibold(row("launch, unread"))).toBe(true);
    expect(isBright(row("general"))).toBe(true);
    expect(isSemibold(row("general"))).toBe(false);
    // Muted, it stays grey: its bell says so, and the count its mentions.
    const muted = row("team, unread, muted, 2 mentions");
    expect(isBright(muted)).toBe(false);
    expect(muted.querySelector('[data-slot="muted-mark"]')).not.toBeNull();
    expect(muted.querySelector('[data-variant="count"]')?.textContent).toBe("2");
  });

  it("keeps the room of Slack's mark, right after the name, and always says it", async () => {
    const sidebar = await renderHome([partners]);
    const row = within(sidebar).getByRole("button", {
      name: "partners, shared with another company, private, synced with Slack",
    });
    const mark = row.querySelector("[data-slack-mark]");
    expect(mark?.classList.contains("opacity-0")).toBe(true);
    expect(mark?.classList.contains("group-hover/row:opacity-100")).toBe(true);
    // After EXT, with nothing that pushes it to the row's end.
    expect(row.querySelector("[data-ext-chip]")?.compareDocumentPosition(mark!)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(mark?.parentElement).toBe(row);
  });

  it("puts a dot on the face only of who is online, and says away and offline", async () => {
    const sidebar = await renderHome(
      [conversation([]), conversation(["Grace"]), conversation(["Linus"]), conversation(["Alan"])],
      {
        live: presence([
          { userId: adaAccount.id, presence: "online" },
          { userId: "u-Grace", presence: "online" },
          { userId: "u-Linus", presence: "away" },
        ]),
      },
    );
    const row = (name: string) => within(sidebar).getByRole("button", { name });
    expect(online(row("Grace, online"))).not.toBeNull();
    expect(online(row("Linus, away"))).toBeNull();
    expect(online(row("Alan, offline"))).toBeNull();
    // One's own notes, as they were said before.
    expect(online(row("Ada Lovelace (you)"))).not.toBeNull();
  });

  it("names the notes by the first name and You, and by You alone without a name", async () => {
    let sidebar = await renderHome([conversation([])]);
    const notes = within(sidebar).getByRole("button", { name: "Ada Lovelace (you)" });
    expect(eyeWords(notes)).toEqual(["Ada", "You"]);
    cleanup();
    sidebar = await renderHome([conversation([], "")]);
    expect(eyeWords(within(sidebar).getByRole("button", { name: "(you)" }))).toEqual(["", "You"]);
  });

  it("says how many channels one is in on Browse channels, and draws no number", async () => {
    const sidebar = await renderHome([channel("design")]);
    const browse = within(sidebar).getByRole("button", {
      name: "Browse channels, in 2 channels",
    });
    expect(browse.querySelector(".sr-only")?.textContent).toBe(", in 2 channels");
    expect(isBright(browse)).toBe(false);
  });
});

describe("A section's heading", () => {
  it("shows its arrow only on hover or focus, but always while folded", async () => {
    const sidebar = await renderHome([channel("launch")], {
      unread: unread([{ channelId: "c-launch", unreadCount: 3, mentionCount: 2 }]),
    });
    const user = userEvent.setup();
    const heading = within(sidebar).getByRole("button", { name: "Channels" });
    expect(arrowOf(heading)?.classList.contains("opacity-0")).toBe(true);
    // After the title, which so never moves.
    expect(heading.firstElementChild?.textContent).toBe("Channels");
    await user.click(heading);
    expect(heading.getAttribute("aria-expanded")).toBe("false");
    expect(arrowOf(heading)?.classList.contains("opacity-0")).toBe(false);
    expect(sidebar.querySelector("[data-rolled-up]")?.textContent).toBe("2");
  });

  it("keeps the + in Tab's way, to show when the keyboard gets there", async () => {
    const sidebar = await renderHome([]);
    const user = userEvent.setup();
    within(sidebar).getByRole("button", { name: "Channels" }).focus();
    await user.tab();
    const add = within(sidebar).getByRole("button", { name: "Add channels" });
    expect(document.activeElement).toBe(add);
    expect(add.parentElement?.className).toContain("group-has-focus-visible/title:opacity-100");
  });
});
