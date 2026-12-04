import type { Member } from "@zeke/shared";
import { DateTime } from "effect";
import { describe, expect, it } from "vitest";
import {
  clearEmailInviteOutcome,
  endOfLocalDay,
  finishLoad,
  followSelection,
  isPickableEndDay,
  membersForView,
  noMembers,
  recordEmailInvitesSent,
  shareableInviteLink,
} from "../src/main/members/memberLists.ts";

const engine = {
  accountId: "ada",
  workspaceId: "00000000-0000-4000-8000-000000000001",
  workspaceName: "Analytical Engine",
  token: "token-1",
};

const member = (userId: string, accessEndsAt: string | null = null): Member => ({
  _tag: "Member",
  userId,
  name: userId,
  email: `${userId}@test.invalid`,
  image: null,
  role: accessEndsAt === null ? "member" : "guest",
  accessEndsAt: accessEndsAt === null ? null : DateTime.makeUnsafe(accessEndsAt),
  joinedAt: DateTime.makeUnsafe("2026-11-01T00:00:00.000Z"),
});

describe("followSelection", () => {
  it("starts a load for a newly selected workspace, and none without a token", () => {
    const [started, state] = followSelection(noMembers, engine);
    expect(started).toEqual({
      accountId: "ada",
      workspaceId: engine.workspaceId,
      token: "token-1",
      load: 1,
    });
    expect(state.status).toBe("loading");

    const [none, unconfirmed] = followSelection(noMembers, { ...engine, token: undefined });
    expect(none).toBeUndefined();
    expect(unconfirmed.status).toBe("unreachable");
  });

  it("drops a late answer after the selection moved on", () => {
    const [first, loading] = followSelection(noMembers, engine);
    const [, other] = followSelection(loading, {
      ...engine,
      workspaceId: "other",
      workspaceName: "Other",
    });
    const late = finishLoad(other, first?.load ?? 0, {
      kind: "loaded",
      members: [member("ada")],
      invites: null,
      emailEnabled: false,
    });
    expect(late).toBe(other);
  });

  it("keeps the lists, but loads again, when the account gets a new token", () => {
    const [first, loading] = followSelection(noMembers, engine);
    const loaded = finishLoad(loading, first?.load ?? 0, {
      kind: "loaded",
      members: [member("ada")],
      invites: [],
      emailEnabled: true,
    });
    const [again, reloading] = followSelection(loaded, { ...engine, token: "token-2" });
    expect(again?.token).toBe("token-2");
    expect(reloading.members).toHaveLength(1);
    // The same selection and token change nothing.
    expect(followSelection(reloading, { ...engine, token: "token-2" })[0]).toBeUndefined();
  });

  it("forgets the link just created and email invite outcome when another workspace is selected", () => {
    const [, loading] = followSelection(noMembers, engine);
    const withOutcome = recordEmailInvitesSent(
      { ...loading, notice: "Something" },
      {
        _tag: "EmailInvitesSent",
        sent: [
          {
            _tag: "Invite",
            id: "10000000-0000-4000-8000-000000000001",
            role: "member",
            email: "new@test.invalid",
            createdAt: DateTime.makeUnsafe("2026-11-27T12:00:00.000Z"),
            expiresAt: DateTime.makeUnsafe("2026-12-04T12:00:00.000Z"),
            guestAccessEndsAt: null,
            createdByName: "Ada",
          },
        ],
        alreadyMembers: ["ada@test.invalid"],
        failed: [],
        invites: [],
      },
    );
    expect(withOutcome.emailInviteOutcome).toEqual({
      sentEmails: ["new@test.invalid"],
      alreadyMembers: ["ada@test.invalid"],
      failed: [],
    });
    expect(clearEmailInviteOutcome(withOutcome).emailInviteOutcome).toBeNull();
    const [, other] = followSelection(withOutcome, { ...engine, workspaceId: "other" });
    expect(other.createdInvite).toBeNull();
    expect(other.emailInviteOutcome).toBeNull();
    expect(other.notice).toBeNull();
  });
});

describe("membersForView", () => {
  it("marks the person themselves and guests whose access ended", () => {
    const [started, loading] = followSelection(noMembers, engine);
    const state = finishLoad(loading, started?.load ?? 0, {
      kind: "loaded",
      members: [
        member("ada"),
        member("past", "2026-11-01T00:00:00.000Z"),
        member("future", "2099-01-01T00:00:00.000Z"),
      ],
      invites: null,
      emailEnabled: false,
    });
    const view = membersForView(state, "development", Date.parse("2026-11-27T12:00:00.000Z"));
    expect(view?.members.map((one) => [one.userId, one.isYou, one.accessEnded])).toEqual([
      ["ada", true, false],
      ["past", false, true],
      ["future", false, false],
    ]);
    expect(view?.emailEnabled).toBe(false);
    expect(view?.emailInviteOutcome).toBeUndefined();
    expect(membersForView(noMembers, "development", 0)).toBeNull();
  });
});

describe("shareableInviteLink", () => {
  const link = "https://zeke-test.trycloudflare.com/invite#Q2h1bmt5";

  it("opens the development app from a development build", () => {
    expect(shareableInviteLink(link, "development")).toBe(
      "https://zeke-test.trycloudflare.com/invite?desktop_build=development#Q2h1bmt5",
    );
  });

  it("is unchanged from an installed build", () => {
    expect(shareableInviteLink(link, "installed")).toBe(link);
  });
});

describe("isPickableEndDay", () => {
  it("accepts the years 1000 through 9998 and nothing beyond", () => {
    expect(isPickableEndDay("1000-01-01")).toBe(true);
    expect(isPickableEndDay("9998-12-31")).toBe(true);
    expect(isPickableEndDay("0999-12-31")).toBe(false);
    expect(isPickableEndDay("0050-06-01")).toBe(false);
    expect(isPickableEndDay("9999-01-01")).toBe(false);
  });

  it("keeps every accepted day in the year it names", () => {
    for (const day of ["1000-01-01", "9998-12-31"] as const) {
      expect(DateTime.toDate(endOfLocalDay(day)).getFullYear()).toBe(Number(day.slice(0, 4)));
    }
  });
});

describe("endOfLocalDay", () => {
  it("is the last moment of the picked day in this computer's time zone", () => {
    const endsAt = DateTime.toDate(endOfLocalDay("2026-12-01"));
    expect([endsAt.getFullYear(), endsAt.getMonth(), endsAt.getDate()]).toEqual([2026, 11, 1]);
    expect([endsAt.getHours(), endsAt.getMinutes(), endsAt.getSeconds()]).toEqual([23, 59, 59]);
    expect(endsAt.getMilliseconds()).toBe(999);
  });
});
