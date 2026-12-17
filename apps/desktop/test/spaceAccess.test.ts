import { describe, expect, it } from "vitest";
import { docActionsOf, docMenuOf, docSpaceContextOf } from "../src/renderer/lib/docsSidebar.ts";
import {
  canDeleteSpaceDoc,
  docPlaceActionsOf,
  lastEditorNotices,
  leaveBlockedReason,
  lossesBetweenSpaces,
  channelPeopleNote,
  lossesIntoSpace,
  lossesOfMakingPrivate,
  memberControlsOf,
  membersInOrder,
  moveTargetsOf,
} from "../src/renderer/lib/spaceAccess.ts";
import { fakeDoc } from "./fakeDocs.ts";
import { fakeSpaceDetails, fakeSpaceSummary } from "./fakeSpaces.ts";

/**
 * Who may do what to a Space and its documents, as the window offers it
 * (`spaceAccess.ts`): the Members dialog's controls and the last-editor
 * rule, a Space document's delete rule, where a document may move, and
 * who loses access when it moves or is made private.
 */

const member = (userId: string, name: string, role: "view" | "comment" | "edit") => ({
  userId,
  name,
  image: null,
  role,
});
const ada = member("u-ada", "Ada", "edit");
const priya = member("u-priya", "Priya", "edit");
const dev = member("u-dev", "Dev", "comment");
const varun = member("u-varun", "Varun", "view");

describe("the Members dialog's controls (A5)", () => {
  it("gives an editor a menu on every other row, never their own", () => {
    const details = { role: "edit" as const, members: [ada, priya, dev] };
    expect(memberControlsOf(details, ada, ada.userId).menu).toBe(false);
    expect(memberControlsOf(details, dev, ada.userId)).toEqual({
      menu: true,
      roles: ["edit", "comment", "view"],
      canRemove: true,
      reason: null,
    });
  });

  it("gives commenters and viewers no menus", () => {
    for (const role of ["comment", "view"] as const) {
      const details = { role, members: [ada, priya, dev] };
      expect(memberControlsOf(details, priya, dev.userId).menu).toBe(false);
    }
  });

  it("never lowers or removes the last editor, and says why", () => {
    // Stale data can show another editor's row as the last one.
    const details = { role: "edit" as const, members: [priya, dev, varun] };
    expect(memberControlsOf(details, priya, ada.userId)).toEqual({
      menu: true,
      roles: ["edit"],
      canRemove: false,
      reason: lastEditorNotices.member,
    });
  });

  it("blocks leaving only for the last editor", () => {
    expect(leaveBlockedReason([ada, dev], ada.userId)).toBe(lastEditorNotices.leave);
    expect(leaveBlockedReason([ada, priya, dev], ada.userId)).toBeNull();
    expect(leaveBlockedReason([ada, dev], dev.userId)).toBeNull();
  });

  it("lists the person first, then everyone by name", () => {
    expect(membersInOrder([varun, dev, ada, priya], priya.userId).map((each) => each.name)).toEqual(
      ["Priya", "Ada", "Dev", "Varun"],
    );
  });
});

describe("a Space document's delete rule", () => {
  const priyasDoc = fakeDoc("d", "Plan", {
    spaceId: "s",
    isOwner: false,
    isShared: true,
    ownerId: priya.userId,
  });

  it("lets its owner and the Space's creator delete it", () => {
    const space = { createdBy: ada.userId, role: "view" as const, members: null };
    expect(canDeleteSpaceDoc({ ...priyasDoc, isOwner: true }, space, priya.userId)).toBe(true);
    expect(canDeleteSpaceDoc(priyasDoc, space, ada.userId)).toBe(true);
  });

  it("lets an editor delete it only once owner and creator are both gone", () => {
    const space = { createdBy: ada.userId, role: "edit" as const, members: [ada, priya, dev] };
    expect(canDeleteSpaceDoc(priyasDoc, space, dev.userId)).toBe(false);
    expect(canDeleteSpaceDoc(priyasDoc, { ...space, members: [ada, dev] }, dev.userId)).toBe(false);
    expect(canDeleteSpaceDoc(priyasDoc, { ...space, members: [dev] }, dev.userId)).toBe(true);
    expect(
      canDeleteSpaceDoc(priyasDoc, { ...space, role: "comment", members: [dev] }, dev.userId),
    ).toBe(false);
    // Members not read yet: nothing is offered beyond the person's own place.
    expect(canDeleteSpaceDoc(priyasDoc, { ...space, members: null }, dev.userId)).toBe(false);
  });

  it("never lets a workspace owner or admin delete it for being one", () => {
    const space = {
      viewerId: dev.userId,
      createdBy: ada.userId,
      role: "edit" as const,
      members: [ada, priya, dev],
    };
    expect(docActionsOf(priyasDoc, "admin", space).canDelete).toBe(false);
    expect(docActionsOf(priyasDoc, "owner", null).canDelete).toBe(false);
    // Outside a Space, an admin still deletes someone's Shared doc.
    expect(docActionsOf({ ...priyasDoc, spaceId: null }, "admin").canDelete).toBe(true);
  });
});

describe("moving a document and making it private (A6a, A6b)", () => {
  const spaces = [
    { id: "s-q1", name: "Q1 planning", role: "edit" as const, memberCount: 6 },
    { id: "s-board", name: "Board", role: "view" as const, memberCount: 4 },
    { id: "s-crit", name: "Design crit", role: "edit" as const, memberCount: 11 },
  ];

  it("offers only Spaces where the owner can edit, never the doc's own", () => {
    const doc = fakeDoc("d", "Plan", { spaceId: "s-q1", isShared: true });
    expect(moveTargetsOf(spaces, doc).map((space) => space.name)).toEqual(["Design crit"]);
    expect(docPlaceActionsOf(doc, spaces)).toEqual({ canMoveToSpace: true, canMakePrivate: true });
    expect(docPlaceActionsOf({ ...doc, isOwner: false }, spaces)).toEqual({
      canMoveToSpace: false,
      canMakePrivate: false,
    });
    expect(docPlaceActionsOf(fakeDoc("p", "Private"), spaces)).toEqual({
      canMoveToSpace: true,
      canMakePrivate: false,
    });
  });

  it("names the channels and people who lose a doc moved into a Space, and the link", () => {
    const details = {
      ownerId: ada.userId,
      hasPublicLink: true,
      entries: [
        { kind: "channel" as const, channelId: "c", name: "launch", role: "view" as const },
        {
          kind: "user" as const,
          userId: "u-tomas",
          name: "Tomás",
          image: null,
          role: "edit" as const,
        },
        {
          kind: "user" as const,
          userId: priya.userId,
          name: "Priya",
          image: null,
          role: "view" as const,
        },
      ],
    };
    expect(lossesIntoSpace(details, [ada, priya])).toEqual([
      { kind: "channel", channelId: "c", name: "launch", people: null },
      { kind: "person", userId: "u-tomas", name: "Tomás" },
      { kind: "public-link" },
    ]);
    // Nobody on the list is in the target: each loses it.
    expect(lossesIntoSpace({ ...details, hasPublicLink: false }, [ada])).toHaveLength(3);
  });

  it("counts a channel's people and those not in the Space, only when its members are sent", () => {
    const withChannel = (memberIds?: ReadonlyArray<string>) => ({
      ownerId: ada.userId,
      hasPublicLink: false,
      entries: [
        {
          kind: "channel" as const,
          channelId: "c",
          name: "launch",
          role: "view" as const,
          ...(memberIds === undefined ? {} : { memberIds }),
        },
      ],
    });
    const nine = [ada, priya, dev, varun].map((each) => each.userId);
    const others = ["u-1", "u-2", "u-3", "u-4", "u-5"];
    const [loss] = lossesIntoSpace(withChannel([...nine, ...others]), [
      ada,
      priya,
      dev,
      varun,
      member("u-1", "One", "view"),
    ]);
    expect(loss).toEqual({
      kind: "channel",
      channelId: "c",
      name: "launch",
      people: { total: 9, outside: 4 },
    });
    // Members the person may not see: the channel's name only.
    expect(lossesIntoSpace(withChannel(), [ada])[0]).toEqual({
      kind: "channel",
      channelId: "c",
      name: "launch",
      people: null,
    });
  });

  it("says a channel's counts in A6a's words", () => {
    expect(channelPeopleNote({ total: 9, outside: 4 })).toBe(
      "9 people, 4 of them not in the Space",
    );
    expect(channelPeopleNote({ total: 9, outside: 1 })).toBe(
      "9 people, 1 of them not in the Space",
    );
    expect(channelPeopleNote({ total: 9, outside: 0 })).toBe("9 people, all in the Space");
    expect(channelPeopleNote({ total: 9, outside: 9 })).toBe("9 people, none of them in the Space");
    expect(channelPeopleNote({ total: 1, outside: 1 })).toBe("1 person, not in the Space");
    expect(channelPeopleNote({ total: 1, outside: 0 })).toBe("1 person, in the Space");
    expect(channelPeopleNote({ total: 0, outside: 0 })).toBe("nobody in it");
  });

  it("names the old Space's members missing from the new one, and everyone but the owner on Make private", () => {
    expect(
      lossesBetweenSpaces([ada, priya, dev, varun], [ada, priya], ada.userId).map(
        (each) => each.name,
      ),
    ).toEqual(["Dev", "Varun"]);
    expect(lossesOfMakingPrivate([ada, priya, dev], ada.userId).map((each) => each.name)).toEqual([
      "Dev",
      "Priya",
    ]);
  });
});

/** The Spaces list as a doc's menu reads it, with Dev looking. */
const listed = (
  spaces: ReadonlyArray<ReturnType<typeof fakeSpaceSummary>>,
  homes: Record<string, ReturnType<typeof fakeSpaceDetails>> = {},
) => ({
  workspace: {
    accountId: dev.userId,
    workspaceId: "w",
    spaces,
    status: "loaded" as const,
    fromCache: false,
    reloading: false,
    error: null,
    homes: [],
    hereNow: [],
  },
  homeOf: (spaceId: string) => {
    const details = homes[spaceId];
    return details === undefined
      ? undefined
      : {
          spaceId,
          details,
          status: "loaded" as const,
          fromCache: false,
          reloading: false,
          error: null,
          gone: false,
        };
  },
});

describe("a doc's menu, from what the Spaces list knows", () => {
  const q1 = fakeSpaceSummary("s-q1", "Q1 planning", { createdBy: ada.userId, role: "edit" });
  const crit = fakeSpaceSummary("s-crit", "Design crit", { createdBy: ada.userId, role: "edit" });
  const priyasDoc = fakeDoc("d", "Plan", {
    spaceId: "s-q1",
    isOwner: false,
    isShared: true,
    ownerId: priya.userId,
  });

  it("knows nothing of a doc outside a Space, or of a Space the list does not have", () => {
    expect(docSpaceContextOf(listed([q1]), fakeDoc("p", "Private"))).toBeNull();
    expect(docSpaceContextOf(listed([crit]), priyasDoc)).toBeNull();
    expect(docSpaceContextOf({ workspace: undefined, homeOf: () => undefined }, priyasDoc)).toBe(
      null,
    );
  });

  it("reads the Space's creator, the person's role, and its members once held", () => {
    expect(docSpaceContextOf(listed([q1]), priyasDoc)).toEqual({
      viewerId: dev.userId,
      createdBy: ada.userId,
      role: "edit",
      members: null,
    });
    const home = fakeSpaceDetails("s-q1", "Q1 planning", { members: [dev] });
    expect(docSpaceContextOf(listed([q1], { "s-q1": home }), priyasDoc)?.members).toEqual([dev]);
  });

  it("offers Delete by the Space's rule and Move only to its owner", () => {
    // Owner and creator gone from the Space: an editor deletes it.
    const home = fakeSpaceDetails("s-q1", "Q1 planning", { members: [dev] });
    expect(docMenuOf(priyasDoc, "member", listed([q1, crit], { "s-q1": home }))).toEqual({
      canRename: true,
      canMove: false,
      canDelete: true,
      canMoveToSpace: false,
      canMakePrivate: false,
    });
    // Members not read yet: no Delete. Its owner may still move it or make it private.
    expect(docMenuOf(priyasDoc, "admin", listed([q1, crit])).canDelete).toBe(false);
    expect(docMenuOf({ ...priyasDoc, isOwner: true }, "member", listed([q1, crit]))).toEqual({
      canRename: true,
      canMove: false,
      canDelete: true,
      canMoveToSpace: true,
      canMakePrivate: true,
    });
    // A Space the list does not have: only its owner deletes it.
    expect(docMenuOf({ ...priyasDoc, isOwner: true }, "member", listed([])).canDelete).toBe(true);
    expect(docMenuOf(priyasDoc, "owner", listed([])).canDelete).toBe(false);
  });
});
