// @vitest-environment jsdom
import type { MembersViewEncoded, WorkspaceRole, WorkspacesViewEncoded } from "@zeke/shared";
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
import { type FakeDocsOptions, fakeDoc, publicLinksOffSentence } from "./fakeDocs.ts";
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
  publicLink: null,
});

const more = [
  graceEntry,
  launchEntry,
  { ...graceEntry, userId: "u-1", name: "Linus" },
  { ...graceEntry, userId: "u-2", name: "Alan" },
];

describe("the audience line", () => {
  it("says who has the doc in a few plain words", () => {
    expect(audienceSummary([], false)).toBe("Only you can see this");
    expect(audienceSummary([graceEntry], false)).toBe("Grace Hopper");
    expect(audienceSummary([graceEntry, launchEntry], false)).toBe("Grace Hopper and #launch");
    expect(audienceSummary(more.slice(0, 3), false)).toBe("Grace Hopper, #launch and Linus");
    expect(audienceSummary(more, false)).toBe("Grace Hopper, #launch and 2 others");
  });

  it("names a public link last", () => {
    expect(audienceSummary([], true)).toBe("Anyone with the link");
    expect(audienceSummary([graceEntry], true)).toBe("Grace Hopper and a public link");
    expect(audienceSummary([graceEntry, launchEntry], true)).toBe(
      "Grace Hopper, #launch and a public link",
    );
    expect(audienceSummary(more.slice(0, 3), true)).toBe(
      "Grace Hopper, #launch, Linus and a public link",
    );
    expect(audienceSummary(more, true)).toBe("Grace Hopper, #launch, 2 others and a public link");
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

/** Opens "Board notes" (Ada's own, unless `doc` says otherwise) and its share menu. */
async function openShareMenu(
  details: DocDetailsEncoded,
  doc = boardNotes,
  extra: { workspaces?: WorkspacesViewEncoded; publicLinks?: FakeDocsOptions["publicLinks"] } = {},
) {
  const zeke = stubZeke({
    view: oneAccount,
    workspaces: extra.workspaces ?? workspacesAs("owner"),
    ...(extra.publicLinks === undefined ? {} : { publicLinks: extra.publicLinks }),
    channels: channelsView(),
    members: membersView,
    docs: engineDocs([doc]),
    details: () => ({ ...details, ...doc, _tag: "DocDetails" }),
    shareSlackPeople: [{ id: "s-1", name: "Lina Okafor" }],
  });
  const user = userEvent.setup();
  render(<App />);
  const nav = await openDocsPlace(user);
  await user.click(within(nav).getByRole("button", { name: "Board notes" }));
  const page = await screen.findByRole("main", { name: "Board notes" });
  if (doc.isOwner) {
    await within(page).findByText(audienceSummary(details.entries, details.hasPublicLink));
  }
  await user.click(within(page).getByRole("button", { name: "Share" }));
  const menu = await screen.findByRole("dialog", { name: "Share “Board notes”" });
  return { zeke, user, menu, page };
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
    expect(within(menu).getByText("Public link")).toBeTruthy();
    expect(within(menu).queryByText("Turning this on notifies the doc owner.")).toBeNull();
    await waitFor(() =>
      expect(within(menu).getByRole("button", { name: "Turn on" }).hasAttribute("disabled")).toBe(
        false,
      ),
    );
  });

  it("adds a person picked from the list with the role chosen", async () => {
    const { zeke, user, menu } = await openShareMenu(detailsOf([graceEntry]));
    await user.type(within(menu).getByRole("combobox"), "li");
    const list = await within(menu).findByRole("listbox");
    const slackOnly = await within(list).findByRole("option", { name: /Lina Okafor/ });
    expect(slackOnly.getAttribute("aria-disabled")).toBe("true");
    expect(within(slackOnly).getByText("Only on Slack. Use the public link.")).toBeTruthy();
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
    await within(page).findByText(audienceSummary(details.entries, false));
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

  it.each([
    ["view", "You can view"],
    ["comment", "You can comment"],
  ] as const)("is only for who may edit: someone who can %s sees no Share", async (role, chip) => {
    stubZeke({
      view: oneAccount,
      workspaces: workspacesAs(),
      channels: channelsView(),
      docs: engineDocs([
        fakeDoc("d-read", "Pricing", { isOwner: false, isShared: true, role, hasPublicLink: true }),
      ]),
      details: (id) => ({
        ...fakeDoc(id, "Pricing", { isOwner: false, isShared: true, role, hasPublicLink: true }),
        _tag: "DocDetails",
        ownerImage: null,
        entries: [],
        publicLink: null,
      }),
    });
    const user = userEvent.setup();
    render(<App />);
    const nav = await openDocsPlace(user);
    await user.click(within(nav).getByRole("button", { name: "Pricing" }));
    const page = await screen.findByRole("main", { name: "Pricing" });
    expect(await within(page).findByText(chip)).toBeTruthy();
    expect(within(page).queryByRole("button", { name: "Share" })).toBeNull();
    expect(within(page).queryByText("Public link")).toBeNull();
  });
});

const fullUrl = "https://work.zeke.so/p/Jb7Qx2mK4tLink1";

describe("the public link", () => {
  it("turns on for its owner: the address to copy, then Turn off link", async () => {
    const { zeke, user, menu, page } = await openShareMenu(detailsOf([graceEntry, launchEntry]));
    const turnOn = within(menu).getByRole("button", { name: "Turn on" });
    await waitFor(() => expect(turnOn.hasAttribute("disabled")).toBe(false));
    await user.click(turnOn);
    await waitFor(() =>
      expect(callsNamed(zeke, "setDocPublicLink")).toEqual([[boardNotes.id, true]]),
    );

    expect(await within(menu).findByText("Public link is on")).toBeTruthy();
    expect(
      within(menu).getByText("Anyone with the link can read the latest version."),
    ).toBeTruthy();
    expect(within(menu).getByText("Read only. No sign-in needed.")).toBeTruthy();
    const address = within(menu).getByText("work.zeke.so/p/Jb7Qx2mK4tLink1");
    expect(address.closest("[title]")?.getAttribute("title")).toBe(fullUrl);
    expect(await within(page).findByText("Grace Hopper, #launch and a public link")).toBeTruthy();

    await user.click(within(menu).getByRole("button", { name: "Copy link" }));
    expect(await within(menu).findByRole("button", { name: "Copied" })).toBeTruthy();
    // user-event's clipboard stands in for the system's.
    expect(await navigator.clipboard.readText()).toBe(fullUrl);

    await user.click(within(menu).getByRole("button", { name: "Turn off link" }));
    await waitFor(() =>
      expect(callsNamed(zeke, "setDocPublicLink")).toEqual([
        [boardNotes.id, true],
        [boardNotes.id, false],
      ]),
    );
    expect(await within(menu).findByRole("button", { name: "Turn on" })).toBeTruthy();
    expect(await within(page).findByText("Grace Hopper and #launch")).toBeTruthy();
  });

  it("is all another editor's menu holds, and they turn it on and off", async () => {
    const shared = fakeDoc(boardNotes.id, "Board notes", {
      isOwner: false,
      isShared: true,
      ownerId: "u-grace",
      ownerName: "Grace Hopper",
      role: "edit",
    });
    const { zeke, user, menu, page } = await openShareMenu(detailsOf([graceEntry]), shared);
    expect(within(menu).queryByRole("combobox")).toBeNull();
    expect(within(menu).queryByText("Who can open this")).toBeNull();
    expect(within(menu).queryByRole("button", { name: "Move to Private" })).toBeNull();
    expect(within(menu).getByText("Turning this on notifies the doc owner.")).toBeTruthy();
    expect(within(page).queryByText("Grace Hopper")).toBeNull();

    const turnOn = within(menu).getByRole("button", { name: "Turn on" });
    await waitFor(() => expect(turnOn.hasAttribute("disabled")).toBe(false));
    await user.click(turnOn);
    expect(await within(menu).findByText("Public link is on")).toBeTruthy();
    // The list heard of it: the bar says so, without the owner's list.
    expect(await within(page).findByText("Public link")).toBeTruthy();

    await user.click(within(menu).getByRole("button", { name: "Turn off link" }));
    await waitFor(() =>
      expect(callsNamed(zeke, "setDocPublicLink")).toEqual([
        [boardNotes.id, true],
        [boardNotes.id, false],
      ]),
    );
    expect(await within(menu).findByRole("button", { name: "Turn on" })).toBeTruthy();
    await waitFor(() => expect(within(page).queryByText("Public link")).toBeNull());
  });
});

/** Ada as the owner of a workspace whose owners or admins turned public links off. */
const linksOffWorkspaces = (): WorkspacesViewEncoded => {
  const view = workspacesAs("owner");
  return {
    ...view,
    accounts: view.accounts.map((list) => ({
      ...list,
      workspaces: list.workspaces.map((workspace) => ({
        ...workspace,
        publicDocLinksEnabled: false,
      })),
    })),
  };
};

describe("the public link while the workspace has them off", () => {
  it("offers no Turn on, only one calm line", async () => {
    const { menu } = await openShareMenu(detailsOf([graceEntry]), boardNotes, {
      workspaces: linksOffWorkspaces(),
      publicLinks: { _tag: "WorkspacePublicDocLinks", enabled: false, links: [] },
    });
    expect(within(menu).getByText("Public link")).toBeTruthy();
    expect(within(menu).getByText("Public links are turned off for this workspace.")).toBeTruthy();
    expect(within(menu).queryByRole("button", { name: "Turn on" })).toBeNull();
    expect(within(menu).queryByText("Turning this on notifies the doc owner.")).toBeNull();
  });

  it("says why when they were turned off just before Turn on", async () => {
    const { zeke, user, menu } = await openShareMenu(detailsOf([graceEntry]), boardNotes, {
      publicLinks: { _tag: "WorkspacePublicDocLinks", enabled: false, links: [] },
    });
    const turnOn = within(menu).getByRole("button", { name: "Turn on" });
    await waitFor(() => expect(turnOn.hasAttribute("disabled")).toBe(false));
    await user.click(turnOn);
    expect((await within(menu).findByRole("alert")).textContent).toBe(publicLinksOffSentence);
    expect(callsNamed(zeke, "setDocPublicLink")).toEqual([[boardNotes.id, true]]);
    expect(within(menu).queryByText("Public link is on")).toBeNull();
  });
});
