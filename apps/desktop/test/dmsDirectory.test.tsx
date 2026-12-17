// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { ChannelsViewEncoded, UnreadViewEncoded, WorkspacesViewEncoded } from "@zeke/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/renderer/App.tsx";
import {
  adaAccount,
  emptyChannels,
  emptyView,
  emptyWorkspaces,
  installDialogShims,
  stubZeke,
} from "./fakeZeke.tsx";

/*
 * The DMs place: the list of every direct message beside the page, those
 * hidden from Home included, newest first.
 */

installDialogShims();

// Midday today, so "an hour ago" is still today whenever the tests run.
const testNow = new Date();
testNow.setHours(12, 0, 0, 0);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(testNow);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const engineId = "w-engine";

const workspaces: WorkspacesViewEncoded = {
  ...emptyWorkspaces,
  accounts: [
    {
      accountId: adaAccount.id,
      status: "loaded",
      workspaces: [{ id: engineId, name: "Analytical Engine", role: "owner" }],
    },
  ],
  selected: { accountId: adaAccount.id, workspaceId: engineId },
};

type WorkspaceChannels = NonNullable<ChannelsViewEncoded["workspace"]>;
type ChannelEncoded = WorkspaceChannels["channels"][number];
type Details = NonNullable<ChannelEncoded["conversation"]>;
type Preview = NonNullable<Details["lastEntryPreview"]>;

const minutesAgo = (count: number) => new Date(testNow.getTime() - count * 60_000).toISOString();
const daysAgo = (count: number) => minutesAgo(count * 24 * 60);

const ada = { userId: adaAccount.id, name: "Ada Lovelace", isYou: true, isInWorkspace: true };
const person = (userId: string, name: string) => ({
  userId,
  name,
  isYou: false,
  isInWorkspace: true,
});
const grace = person("u-grace", "Grace Hopper");
const alan = person("u-alan", "Alan Turing");
const linus = person("u-linus", "Linus Torvalds");
const barbara = person("u-barbara", "Barbara Liskov");

const preview = (
  text: string,
  author: { name: string; isSelf: boolean } | null,
  kind: Preview["kind"] = "message",
): Preview => ({
  kind,
  text,
  authorName: author?.name ?? null,
  isSelf: author?.isSelf ?? false,
});

const conversation = (
  id: string,
  details: Partial<Details> & Pick<Details, "people">,
  memberCount = details.people.length,
): ChannelEncoded => ({
  id,
  name: "",
  visibility: "private",
  isGeneral: false,
  isInChannel: true,
  isCreator: false,
  memberCount,
  conversation: { isNotes: false, lastEntryAt: null, ...details },
});

const general: ChannelEncoded = {
  id: "c-general",
  name: "general",
  visibility: "public",
  isGeneral: true,
  isInChannel: true,
  isCreator: false,
  memberCount: 5,
  conversation: null,
};
const notes = conversation("d-notes", {
  people: [ada],
  isNotes: true,
  lastEntryAt: daysAgo(400),
  lastEntryPreview: preview("Buy milk", { name: ada.name, isSelf: true }),
});
const withGrace = conversation("d-grace", {
  people: [ada, grace],
  lastEntryAt: minutesAgo(2),
  lastEntryPreview: preview("See you at noon", { name: grace.name, isSelf: false }),
});
const group = conversation("d-group", {
  people: [ada, grace, alan, barbara],
  lastEntryAt: minutesAgo(60),
  lastEntryPreview: preview("Shared 2 files", { name: alan.name, isSelf: false }, "file"),
});
const withPat = conversation(
  "d-pat",
  {
    people: [ada],
    slackPeople: [{ id: "S-pat", name: "Pat Partner", external: true, company: "Acme" }],
    lastEntryAt: daysAgo(10),
    lastEntryPreview: preview("Thanks!", { name: ada.name, isSelf: true }),
  },
  2,
);
const withLinus = conversation("d-linus", {
  people: [ada, linus],
  lastEntryAt: minutesAgo(30),
  lastEntryPreview: preview("Message deleted", { name: linus.name, isSelf: false }, "deleted"),
});

const channels: ChannelsViewEncoded = {
  ...emptyChannels,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    channels: [general, notes, withPat, group, withGrace],
    hiddenConversations: [withLinus],
    selectedChannelId: general.id,
    viewedChannel: null,
    people: null,
    browse: null,
    candidates: null,
  },
};

const unread: UnreadViewEncoded = {
  _tag: "UnreadView",
  workspaces: [
    {
      accountId: adaAccount.id,
      workspaceId: engineId,
      channels: [
        { channelId: withGrace.id, unreadCount: 2, mentionCount: 0 },
        // Muted: its messages are not counted, and it has no mention.
        { channelId: withPat.id, unreadCount: 3, mentionCount: 0 },
      ],
      notifySettings: [{ channelId: withPat.id, setting: "nothing" }],
    },
  ],
  newLine: null,
};

function renderDms() {
  const zeke = stubZeke({
    view: { ...emptyView, accounts: [adaAccount] },
    workspaces,
    channels,
    unread,
    selectsListedChannels: true,
  });
  render(<App />);
  return zeke;
}

const places = () => screen.getByRole("navigation", { name: "Places" });
const placeButton = (name: string) => within(places()).getByRole("button", { name });
const sidebar = () => screen.getByRole("complementary", { name: "Workspace" });
const list = () => screen.getByRole("navigation", { name: "Direct messages" });
const rows = () => within(list()).queryAllByRole("button");
/** Each row's first line: its name and what qualifies it. */
const rowNames = () =>
  rows().map((row) => row.querySelector("[title]")?.getAttribute("title") ?? "");
const rowNamed = (name: RegExp) => within(list()).getByRole("button", { name });

async function openDms(user: ReturnType<typeof userEvent.setup>) {
  await screen.findByRole("heading", { level: 1, name: /general/ });
  await user.click(placeButton("DMs"));
  await screen.findByRole("navigation", { name: "Direct messages" });
}

describe("The DMs list", () => {
  it("lists every direct message newest first, hidden ones too, without the channels", async () => {
    renderDms();
    const user = userEvent.setup();
    await openDms(user);
    expect(within(sidebar()).getByRole("heading", { name: "Direct messages" })).toBeTruthy();
    expect(rowNames()).toEqual([
      "Grace Hopper",
      "Linus Torvalds",
      "Grace Hopper, Alan Turing, Barbara Liskov",
      "Pat Partner · Acme",
      "Ada Lovelace (you)",
    ]);
    expect(within(list()).queryByText(/general/)).toBeNull();
    // Nothing here is an agent's: no badge says so.
    expect(sidebar().textContent).not.toMatch(/agent/i);
    // Keeps the same user-resizable width as Home so switching places never jumps.
    expect(screen.getByRole("separator", { name: "Resize sidebar" })).toBeTruthy();
    await user.click(placeButton("Home"));
    expect(screen.getByRole("separator", { name: "Resize sidebar" })).toBeTruthy();
  });

  it("writes when each came, what qualifies its name, and the line under it", async () => {
    renderDms();
    const user = userEvent.setup();
    await openDms(user);

    const graceRow = rowNamed(/^Grace Hopper(?!, Alan)/);
    expect(within(graceRow).getByText("2m", { exact: false })).toBeTruthy();
    // A one-to-one's line is the message itself, and two unread show as a count.
    expect(graceRow.querySelector("[data-preview]")?.textContent).toBe("See you at noon");
    expect(graceRow.textContent).toContain("2 unread messages");

    const groupRow = rowNamed(/^Grace Hopper, Alan Turing, Barbara Liskov/);
    expect(within(groupRow).getByText("+1")).toBeTruthy();
    expect(within(groupRow).getByText("1h", { exact: false })).toBeTruthy();
    // In a group, the author's first name; a file reads quietly.
    expect(groupRow.querySelector("[data-preview]")?.textContent).toBe("Alan: Shared 2 files");

    const patRow = rowNamed(/^Pat Partner/);
    expect(within(patRow).getByText("· Acme")).toBeTruthy();
    expect(patRow.querySelector("[data-preview]")?.textContent).toBe("You: Thanks!");
    // Muted with no mention: grey, and no count.
    expect(patRow.textContent).toContain("muted");
    expect(patRow.textContent).not.toContain("unread");

    const notesRow = rowNamed(/^Ada Lovelace/);
    expect(within(notesRow).getByText("(you)")).toBeTruthy();
    // The notes' line has no "You:" in front, and the year shows past this one.
    expect(notesRow.querySelector("[data-preview]")?.textContent).toBe("Buy milk");
    expect(notesRow.querySelector("time")?.textContent).toMatch(/^, [A-Z][a-z]{2} \d{1,2}, \d{4}$/);

    const linusRow = rowNamed(/^Linus Torvalds/);
    expect(linusRow.querySelector("[data-preview]")?.textContent).toBe("Message deleted");
    expect(within(linusRow).getByText("30m", { exact: false })).toBeTruthy();
  });

  it("shows only the unread ones while Unreads is on", async () => {
    renderDms();
    const user = userEvent.setup();
    await openDms(user);
    const unreads = within(sidebar()).getByRole("switch", { name: "Unreads" });
    await user.click(unreads);
    expect(rowNames()).toEqual(["Grace Hopper"]);
    await user.click(unreads);
    expect(rows()).toHaveLength(5);
  });

  it("finds one by its people, company or line, and says when nothing matches", async () => {
    renderDms();
    const user = userEvent.setup();
    await openDms(user);
    const find = within(sidebar()).getByRole("searchbox", { name: "Find a DM…" });
    await user.type(find, "acme");
    expect(rowNames()).toEqual(["Pat Partner · Acme"]);
    await user.clear(find);
    await user.type(find, "NOON");
    expect(rowNames()).toEqual(["Grace Hopper"]);
    await user.clear(find);
    await user.type(find, "barbara");
    expect(rowNames()).toEqual(["Grace Hopper, Alan Turing, Barbara Liskov"]);
    await user.clear(find);
    await user.type(find, "zzz");
    expect(rows()).toHaveLength(0);
    expect(within(list()).getByRole("status").textContent).toBe("No direct messages match.");
  });

  it("opens a hidden one beside the list without bringing it back to Home, in the history", async () => {
    const zeke = renderDms();
    const user = userEvent.setup();
    await openDms(user);
    await user.click(rowNamed(/^Linus Torvalds/));
    await waitFor(() =>
      expect(rowNamed(/^Linus Torvalds/).getAttribute("aria-current")).toBe("page"),
    );
    expect(
      zeke.channelCalls
        .filter((call) => call.name === "selectChannel")
        .map((call) => call.arguments[2]),
    ).toEqual(["d-linus"]);
    expect(screen.queryByRole("main", { name: "Direct messages" })).toBeNull();
    // Out of Home's list, it has no Star or Hide: both act on the list only.
    await screen.findByRole("heading", { level: 1, name: /Linus Torvalds/ });
    expect(screen.queryByRole("button", { name: "Add to favorites" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Hide" })).toBeNull();

    await user.click(rowNamed(/^Grace Hopper(?!, Alan)/));
    await waitFor(() =>
      expect(rowNamed(/^Grace Hopper(?!, Alan)/).getAttribute("aria-current")).toBe("page"),
    );
    await screen.findByRole("heading", { level: 1, name: /Grace Hopper/ });
    expect(screen.getByRole("button", { name: "Add to favorites" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Hide" })).toBeDefined();
    // Back reaches the hidden one again, and Forward returns.
    await user.click(screen.getByRole("button", { name: "Go back" }));
    await waitFor(() =>
      expect(rowNamed(/^Linus Torvalds/).getAttribute("aria-current")).toBe("page"),
    );
    await user.click(screen.getByRole("button", { name: "Go forward" }));
    await waitFor(() =>
      expect(rowNamed(/^Grace Hopper(?!, Alan)/).getAttribute("aria-current")).toBe("page"),
    );

    await user.click(placeButton("Home"));
    expect(within(sidebar()).queryByText("Linus Torvalds")).toBeNull();
  });
});
