import { assert, describe, it } from "@effect/vitest";
import { Schema } from "effect";
import { CalendarDate, MembersView, SlackInvitesOutcomeView } from "../src/index.ts";

const isCalendarDate = Schema.is(CalendarDate);

describe("CalendarDate", () => {
  it("accepts a real day of the calendar", () => {
    for (const day of ["2026-12-01", "2028-02-29", "2026-01-31"]) {
      assert.isTrue(isCalendarDate(day), day);
    }
  });

  it("refuses anything else", () => {
    for (const value of [
      "",
      "2026-02-30",
      "2027-02-29",
      "2026-13-01",
      "2026-00-10",
      "2026-1-1",
      "2026-12-01T00:00:00Z",
      " 2026-12-01",
      "tomorrow",
    ]) {
      assert.isFalse(isCalendarDate(value), value);
    }
  });
});

describe("MembersView", () => {
  it("sends dates as ISO strings", () => {
    const encoded = Schema.encodeUnknownSync(MembersView)(
      Schema.decodeUnknownSync(MembersView)({
        _tag: "MembersView",
        workspace: {
          accountId: "ada",
          workspaceId: "00000000-0000-4000-8000-000000000001",
          status: "loaded",
          members: [
            {
              userId: "grace",
              name: "Grace",
              email: "grace@test.invalid",
              image: null,
              role: "guest",
              accessEndsAt: "2026-12-01T23:59:59.999Z",
              joinedAt: "2026-11-01T10:00:00.000Z",
              accessEnded: false,
              isYou: false,
            },
          ],
          invites: null,
          createdInvite: null,
        },
        notice: null,
      }),
    );
    assert.strictEqual(encoded.workspace?.members[0]?.accessEndsAt, "2026-12-01T23:59:59.999Z");
  });

  it("round-trips SlackInvitesOutcomeView on WorkspaceMembersView", () => {
    const outcome = Schema.decodeSync(SlackInvitesOutcomeView)({
      sentCount: 2,
      alreadyMembers: ["Grace"],
      noEmail: ["No Mail"],
      duplicateEmail: ["Twin"],
      failed: [
        {
          slackPersonId: "00000000-0000-4000-8000-000000000099",
          name: "Bounce",
          message: "Could not deliver email.",
        },
      ],
    });
    const encoded = Schema.encodeSync(MembersView)(
      Schema.decodeSync(MembersView)({
        _tag: "MembersView",
        workspace: {
          accountId: "ada",
          workspaceId: "00000000-0000-4000-8000-000000000001",
          status: "loaded",
          members: [],
          invites: [],
          createdInvite: null,
          emailEnabled: true,
          slackInviteOutcome: outcome,
        },
        notice: null,
      }),
    );
    assert.deepStrictEqual(encoded.workspace?.slackInviteOutcome, outcome);
  });
});
