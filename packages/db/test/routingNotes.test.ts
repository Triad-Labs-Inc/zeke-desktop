import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import {
  createChannel,
  createWorkspace,
  findChannelAccess,
  findRoutingNote,
  findWorkspaceMember,
  listRoutingNotes,
  NotAWorkspaceMember,
  removeWorkspaceMember,
} from "../src/index.ts";
import { addWorkspaceMemberForTests } from "../src/testing.ts";
import { atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

/** The routing notes of live delivery, against the real local Postgres. */

describe("routing notes", () => {
  it.effect(
    "hold each active member's role, guest end date and channels, in their own workspace only",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const owner = yield* insertUser("Owner");
          const member = yield* insertUser("Member");
          const guest = yield* insertUser("Guest");
          const expiredGuest = yield* insertUser("ExpiredGuest");
          const outsider = yield* insertUser("Outsider");
          const workspace = yield* createWorkspace({ name: "Team", userId: owner });
          const otherWorkspace = yield* createWorkspace({ name: "Other", userId: outsider });
          const guestEnd = new Date(Date.now() + 60 * 60_000);
          yield* addWorkspaceMemberForTests({
            workspaceId: workspace.id,
            userId: member,
            role: "member",
          });
          yield* addWorkspaceMemberForTests({
            workspaceId: workspace.id,
            userId: guest,
            role: "guest",
            accessEndsAt: guestEnd,
          });
          yield* addWorkspaceMemberForTests({
            workspaceId: workspace.id,
            userId: expiredGuest,
            role: "guest",
            accessEndsAt: new Date(Date.now() - 60_000),
          });
          const ownerMember = yield* findWorkspaceMember({
            workspaceId: workspace.id,
            userId: owner,
          });
          const secret = yield* createChannel(ownerMember, {
            name: "secret",
            visibility: "private",
          });
          // A channel in the other workspace, which no note here may show.
          yield* createChannel(
            yield* findWorkspaceMember({ workspaceId: otherWorkspace.id, userId: outsider }),
            { name: "elsewhere", visibility: "public" },
          );

          const { notes } = yield* listRoutingNotes(ownerMember, [
            owner,
            member,
            guest,
            expiredGuest,
            outsider,
            "with\u0000nul",
          ]);
          const byUser = new Map(notes.map((note) => [note.userId, note]));
          assert.deepStrictEqual([...byUser.keys()].toSorted(), [guest, member, owner].toSorted());
          const ownerNote = byUser.get(owner);
          assert.strictEqual(ownerNote?.role, "owner");
          assert.strictEqual(ownerNote?.accessEndsAt, null);
          assert.strictEqual(ownerNote?.channelIds.length, 2);
          assert.include(ownerNote?.channelIds ?? [], secret.id);
          // "general" only.
          assert.strictEqual(byUser.get(member)?.channelIds.length, 1);
          assert.notInclude(byUser.get(member)?.channelIds ?? [], secret.id);
          assert.deepStrictEqual(byUser.get(guest)?.channelIds, []);
          assert.strictEqual(byUser.get(guest)?.accessEndsAt?.getTime(), guestEnd.getTime());
          // One read, one time, on every note: Postgres' clock, close to ours.
          const [firstNote] = notes;
          for (const note of notes) {
            assert.strictEqual(note.readAtMicros, firstNote?.readAtMicros);
          }
          assert.isBelow(Math.abs((firstNote?.readAtMicros ?? 0) / 1000 - Date.now()), 60_000);
          // Microseconds, not milliseconds rounded up: of several reads, at
          // least one falls between two milliseconds (all five on exact
          // milliseconds would be a one in 10^15 chance).
          const times: Array<number> = [];
          for (let read = 0; read < 5; read += 1) {
            times.push((yield* listRoutingNotes(ownerMember, [owner])).readAtMicros);
          }
          for (const time of times) {
            assert.isTrue(Number.isSafeInteger(time));
          }
          assert.isTrue(times.some((time) => time % 1000 !== 0));

          // A ChannelAccess scopes the read the same way.
          const access = yield* findChannelAccess(ownerMember, secret.id);
          assert.strictEqual((yield* listRoutingNotes(access, [member, outsider])).notes.length, 1);
          assert.deepStrictEqual((yield* listRoutingNotes(ownerMember, [])).notes, []);

          // Someone removed has no note, and the read that says so has a
          // time after the removal, by the same clock.
          const memberMember = yield* findWorkspaceMember({
            workspaceId: workspace.id,
            userId: member,
          });
          const before = yield* findRoutingNote(memberMember);
          assert.strictEqual(before.userId, member);
          yield* removeWorkspaceMember(ownerMember, member);
          assert.instanceOf(yield* Effect.flip(findRoutingNote(memberMember)), NotAWorkspaceMember);
          const after = yield* listRoutingNotes(ownerMember, [member]);
          assert.deepStrictEqual(after.notes, []);
          assert.isAbove(after.readAtMicros, before.readAtMicros);
        }),
      ),
    timeout,
  );
});
