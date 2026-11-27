import { assert, describe, it } from "@effect/vitest";
import { Schema } from "effect";
import { CalendarDate, MembersView, serverOriginProblem } from "../src/index.ts";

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
});

describe("serverOriginProblem", () => {
  it("accepts an https origin, and http only on this machine", () => {
    for (const origin of ["https://zeke.example", "http://localhost:1337", "http://127.0.0.1:1"]) {
      assert.isUndefined(serverOriginProblem("SETTING", origin), origin);
    }
  });

  it("names the setting in what it says is wrong", () => {
    for (const value of [
      "",
      "http://zeke.example",
      "https://zeke.example/",
      "https://a@b.example",
    ]) {
      assert.include(serverOriginProblem("SETTING", value) ?? "", "SETTING must be an origin");
    }
  });
});
