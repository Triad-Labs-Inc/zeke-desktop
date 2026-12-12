// @vitest-environment jsdom
import type { MembersViewEncoded, WorkspaceRole } from "@zeke/shared";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DocDetailsEncoded } from "../src/docsIpc.ts";
import { App } from "../src/renderer/App.tsx";
import { audienceSummary, shareCandidates } from "../src/renderer/lib/docShare.ts";
import {
  channel,
  channelsView,
  engineDocs,
  engineId,
  installEditorShims,
  launch,
  oneAccount,
  openDocsPlace,
  workspacesAs,
} from "./docsFixtures.tsx";
import { fakeDoc } from "./fakeDocs.ts";
import { adaAccount, emptyMembers, installDialogShims, stubZeke } from "./fakeZeke.tsx";

installDialogShims();
installEditorShims();

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type MemberEncoded = NonNullable<MembersViewEncoded["workspace"]>["members"][number];

const member = (userId: string, name: string, role: WorkspaceRole = "member"): MemberEncoded => ({
  userId,
  name,
  email: `${userId}@test.invalid`,
  image: null,
  role,
  accessEndsAt: null,
  joinedAt: "2026-11-01T12:00:00.000Z",
  accessEnded: false,
  isYou: userId === adaAccount.id,
});

const people = [
  member(adaAccount.id, "Ada Lovelace", "owner"),
  member("u-grace", "Grace Hopper"),
  member("u-linus", "Linus Torvalds"),
];

const membersView: MembersViewEncoded = {
  ...emptyMembers,
  workspace: {
    accountId: adaAccount.id,
    workspaceId: engineId,
    status: "loaded",
    members: people,
    invites: null,
    createdInvite: null,
  },
};

const boardNotes = fakeDoc("d-board", "Board notes", { isShared: true });

const graceEntry = {
  kind: "user",
  userId: "u-grace",
  name: "Grace Hopper",
  image: null,
  role: "edit",
} as const;
const launchEntry = {
  kind: "channel",
  channelId: launch.id,
  name: "launch",
  role: "view",
} as const;

const detailsOf = (entries: DocDetailsEncoded["entries"]): DocDetailsEncoded => ({
  ...boardNotes,
  _tag: "DocDetails",
  ownerName: "Ada Lovelace",
  ownerImage: null,
  entries,
});

describe("the audience line", () => {
  it("says who has the doc in a few plain words", () => {
    expect(audienceSummary([])).toBe("Only you can see this");
    expect(audienceSummary([graceEntry])).toBe("Grace Hopper");
    expect(audienceSummary([graceEntry, launchEntry])).toBe("Grace Hopper and #launch");
    const more = [
      graceEntry,
      launchEntry,
      { ...graceEntry, userId: "u-1", name: "Linus" },
      { ...graceEntry, userId: "u-2", name: "Alan" },
    ];
    expect(audienceSummary(more.slice(0, 3))).toBe("Grace Hopper, #launch and Linus");
    expect(audienceSummary(more)).toBe("Grace Hopper, #launch and 2 others");
  });
});

describe("the picker's list", () => {
  const notes = { ...channel("c-notes", "Ada Lovelace"), conversation: {} };
  const input = {
    people,
    channels: [launch, channel("c-leads", "lead-team", "private"), notes],
    slackPeople: [{ id: "s-1", name: "Lina Okafor" }],
    entries: [graceEntry],
  };

  it("mixes people and channels, leaves out the viewer, notes and who has it", () => {
    expect(shareCandidates({ ...input, query: "" }).map((each) => each.name)).toEqual([
      "launch",
      "lead-team",
      "Linus Torvalds",
    ]);
  });

  it("lists people only on Slack last, only for words typed", () => {
    expect(
      shareCandidates({ ...input, query: "li" }).map((each) => [each.kind, each.name]),
    ).toEqual([
      ["user", "Linus Torvalds"],
      ["slack", "Lina Okafor"],
    ]);
  });
});

/** Opens Ada's "Board notes" and its share menu. */
async function openShareMenu(details: DocDetailsEncoded) {
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: workspacesAs("owner"),
    channels: channelsView(),
    members: membersView,
    docs: engineDocs([boardNotes]),
    details: () => details,
    shareSlackPeople: [{ id: "s-1", name: "Lina Okafor" }],
  });
  const user = userEvent.setup();
  render(<App />);
  const nav = await openDocsPlace(user);
  await user.click(within(nav).getByRole("button", { name: "Board notes" }));
  const page = await screen.findByRole("main", { name: "Board notes" });
  await within(page).findByText(audienceSummary(details.entries));
  await user.click(within(page).getByRole("button", { name: "Share" }));
  const menu = await screen.findByRole("dialog", { name: "Share “Board notes”" });
  return { zeke, user, menu };
}

const callsNamed = (zeke: ReturnType<typeof stubZeke>, name: string) =>
  zeke.docCalls.filter((call) => call.name === name).map((call) => call.args.slice(2));

describe("the share menu", () => {
  it("lists the owner and each entry with its role, plainly", async () => {
    const { menu } = await openShareMenu(detailsOf([graceEntry, launchEntry]));
    expect(within(menu).getByText("Share “Board notes”")).toBeTruthy();
    expect(within(menu).getByText("Who can open this")).toBeTruthy();
    expect(within(menu).getByText("Owner")).toBeTruthy();
    expect(within(menu).getByRole("button", { name: "Can edit, Grace Hopper" })).toBeTruthy();
    expect(within(menu).getByRole("button", { name: "Can view, #launch" })).toBeTruthy();
    expect(within(menu).getByRole("button", { name: "Turn on" }).hasAttribute("disabled")).toBe(
      true,
    );
  });

  it("adds a person picked from the list with the role chosen", async () => {
    const { zeke, user, menu } = await openShareMenu(detailsOf([graceEntry]));
    await user.type(within(menu).getByRole("combobox"), "li");
    const list = await within(menu).findByRole("listbox");
    const slackOnly = await within(list).findByRole("option", { name: /Lina Okafor/ });
    expect(slackOnly.getAttribute("aria-disabled")).toBe("true");
    expect(within(slackOnly).getByText("Only on Slack")).toBeTruthy();
    await user.click(slackOnly);
    expect(callsNamed(zeke, "shareDoc")).toEqual([]);
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(callsNamed(zeke, "shareDoc")).toEqual([
        [boardNotes.id, { kind: "user", userId: "u-linus" }, "edit"],
      ]),
    );
  });

  it("reads the list again when it opens, so changes from another device show", async () => {
    let details = detailsOf([graceEntry]);
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs("owner"),
      channels: channelsView(),
      members: membersView,
      docs: engineDocs([boardNotes]),
      details: () => details,
    });
    const user = userEvent.setup();
    render(<App />);
    const nav = await openDocsPlace(user);
    await user.click(within(nav).getByRole("button", { name: "Board notes" }));
    const page = await screen.findByRole("main", { name: "Board notes" });
    await within(page).findByText(audienceSummary(details.entries));
    // Another device added #launch: the doc's row in the list did not change.
    details = detailsOf([graceEntry, launchEntry]);
    await user.click(within(page).getByRole("button", { name: "Share" }));
    const menu = await screen.findByRole("dialog", { name: "Share “Board notes”" });
    expect(await within(menu).findByRole("button", { name: "Can view, #launch" })).toBeTruthy();
  });

  it("changes or removes an entry's role, and moves the doc back to Private", async () => {
    const { zeke, user, menu } = await openShareMenu(detailsOf([graceEntry, launchEntry]));
    await user.click(within(menu).getByRole("button", { name: "Can view, #launch" }));
    expect(screen.getByRole("menuitem", { name: "Remove #launch" })).toBeTruthy();
    await user.click(screen.getByRole("menuitem", { name: "Can comment" }));
    await waitFor(() =>
      expect(callsNamed(zeke, "shareDoc")).toEqual([
        [boardNotes.id, { kind: "channel", channelId: launch.id }, "comment"],
      ]),
    );
    await user.click(within(menu).getByRole("button", { name: "Move to Private" }));
    await waitFor(() => expect(callsNamed(zeke, "makeDocPrivate")).toEqual([[boardNotes.id]]));
  });

  it("is only its owner's: someone who can view sees no Share", async () => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(),
      docs: engineDocs([
        fakeDoc("d-read", "Pricing", { isOwner: false, isShared: true, role: "view" }),
      ]),
    });
    const user = userEvent.setup();
    render(<App />);
    const nav = await openDocsPlace(user);
    await user.click(within(nav).getByRole("button", { name: "Pricing" }));
    const page = await screen.findByRole("main", { name: "Pricing" });
    expect(await within(page).findByText("You can view")).toBeTruthy();
    expect(within(page).queryByRole("button", { name: "Share" })).toBeNull();
  });
});
