import { assert, describe, it } from "@effect/vitest";
import { slackIconTokenShape } from "@zeke/shared/slackIcons";
import { and, eq, isNull } from "drizzle-orm";
import { Deferred, Effect, Fiber } from "effect";
import { Database, drizzleOf, inTransaction } from "../src/Database.ts";
import {
  createWorkspace,
  ensureSlackIcon,
  findSlackIconPicture,
  findWorkspaceMember,
  leaveWorkspace,
  removeWorkspaceMember,
} from "../src/index.ts";
import { slackIcons, workspaceMembers } from "../src/schema.ts";
import {
  addWorkspaceMemberForTests,
  endGuestAccessForTests,
  setUserImageForTests,
} from "../src/testing.ts";
import { atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

/**
 * The tokens of the bot posts' pictures against the real local Postgres:
 * one per member and picture, a new one when the picture changes, none
 * without a picture Zeke may serve, and a token read back only while it
 * is current, its member active and its picture unchanged.
 */

const pictureA = "https://lh3.googleusercontent.com/a/test-picture-a=s96-c";
const pictureB = "https://lh3.googleusercontent.com/a/test-picture-b=s96-c";

/** A workspace with its owner and a member (a guest when asked), the member's picture unset. */
const makeTeam = (memberRole: "member" | "guest" = "member") =>
  Effect.gen(function* () {
    const owner = yield* insertUser("Owner");
    const workspace = yield* createWorkspace({ name: "Team", userId: owner });
    const user = yield* insertUser("Member");
    yield* addWorkspaceMemberForTests({
      workspaceId: workspace.id,
      userId: user,
      role: memberRole,
      ...(memberRole === "guest" ? { accessEndsAt: new Date(Date.now() + 86_400_000) } : {}),
    });
    const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
    return { workspaceId: workspace.id, owner, user, memberOf };
  });

/** Every icon row of a member: tokens and whether retired, oldest first. */
const rowsOf = (workspaceId: string, userId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* drizzle
      .select({ token: slackIcons.token, retiredAt: slackIcons.retiredAt })
      .from(slackIcons)
      .where(and(eq(slackIcons.workspaceId, workspaceId), eq(slackIcons.userId, userId)))
      .orderBy(slackIcons.createdAt);
  });

describe("Slack icons", () => {
  it.effect(
    "a member without a picture has no token, and one with a picture keeps one token",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          const member = yield* team.memberOf(team.user);
          assert.isNull(yield* ensureSlackIcon(member));
          assert.lengthOf(yield* rowsOf(team.workspaceId, team.user), 0);

          yield* setUserImageForTests(team.user, pictureA);
          const token = yield* ensureSlackIcon(member);
          assert.isNotNull(token);
          assert.match(token ?? "", slackIconTokenShape);
          assert.strictEqual(yield* ensureSlackIcon(member), token);
          assert.lengthOf(yield* rowsOf(team.workspaceId, team.user), 1);
          assert.strictEqual(yield* findSlackIconPicture(token ?? ""), pictureA);
        }),
      ),
    timeout,
  );

  it.effect(
    "a changed picture retires the token for a new one; no picture retires it",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          const member = yield* team.memberOf(team.user);
          yield* setUserImageForTests(team.user, pictureA);
          const first = (yield* ensureSlackIcon(member)) ?? "";

          // Changed under the token, before any ensure: the old token stops at once.
          yield* setUserImageForTests(team.user, pictureB);
          assert.isNull(yield* findSlackIconPicture(first));
          const second = (yield* ensureSlackIcon(member)) ?? "";
          assert.notStrictEqual(second, first);
          assert.isNull(yield* findSlackIconPicture(first));
          assert.strictEqual(yield* findSlackIconPicture(second), pictureB);

          // Back to the first picture: a new token again, the first stays retired.
          yield* setUserImageForTests(team.user, pictureA);
          const third = (yield* ensureSlackIcon(member)) ?? "";
          assert.notInclude([first, second], third);
          assert.isNull(yield* findSlackIconPicture(first));
          assert.isNull(yield* findSlackIconPicture(second));
          assert.strictEqual(yield* findSlackIconPicture(third), pictureA);

          yield* setUserImageForTests(team.user, null);
          assert.isNull(yield* ensureSlackIcon(member));
          assert.isNull(yield* findSlackIconPicture(third));
          const rows = yield* rowsOf(team.workspaceId, team.user);
          assert.deepStrictEqual(
            rows.map((row) => row.token),
            [first, second, third],
          );
          assert.isTrue(rows.every((row) => row.retiredAt !== null));
        }),
      ),
    timeout,
  );

  it.effect(
    "a picture Zeke will not serve is no picture",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          const member = yield* team.memberOf(team.user);
          yield* setUserImageForTests(team.user, pictureA);
          const token = (yield* ensureSlackIcon(member)) ?? "";
          for (const image of [
            "http://lh3.googleusercontent.com/a/test-picture",
            "https://pictures.example.com/test-picture.png",
            "https://169.254.169.254/latest/meta-data",
            "not an address",
          ]) {
            yield* setUserImageForTests(team.user, image);
            assert.isNull(yield* ensureSlackIcon(member));
          }
          assert.isNull(yield* findSlackIconPicture(token));
          const drizzle = drizzleOf(yield* Database);
          const current = yield* drizzle
            .select({ token: slackIcons.token })
            .from(slackIcons)
            .where(and(eq(slackIcons.userId, team.user), isNull(slackIcons.retiredAt)));
          assert.lengthOf(current, 0);
        }),
      ),
    timeout,
  );

  it.effect(
    "one person in two workspaces has two unrelated tokens",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          const other = yield* createWorkspace({ name: "Other", userId: team.owner });
          yield* addWorkspaceMemberForTests({
            workspaceId: other.id,
            userId: team.user,
            role: "member",
          });
          yield* setUserImageForTests(team.user, pictureA);
          const here = yield* ensureSlackIcon(yield* team.memberOf(team.user));
          const there = yield* ensureSlackIcon(
            yield* findWorkspaceMember({ workspaceId: other.id, userId: team.user }),
          );
          assert.isNotNull(here);
          assert.isNotNull(there);
          assert.notStrictEqual(here, there);
          assert.strictEqual(yield* findSlackIconPicture(here ?? ""), pictureA);
          assert.strictEqual(yield* findSlackIconPicture(there ?? ""), pictureA);
        }),
      ),
    timeout,
  );

  it.effect(
    "a member removed, who left, or a guest whose access ended has no picture served",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          const owner = yield* team.memberOf(team.owner);
          yield* setUserImageForTests(team.user, pictureA);
          const removed = (yield* ensureSlackIcon(yield* team.memberOf(team.user))) ?? "";
          yield* removeWorkspaceMember(owner, team.user);
          assert.isNull(yield* findSlackIconPicture(removed));
          // The foreign key took the rows with the member row.
          assert.lengthOf(yield* rowsOf(team.workspaceId, team.user), 0);

          const leaver = yield* insertUser("Leaver");
          yield* addWorkspaceMemberForTests({
            workspaceId: team.workspaceId,
            userId: leaver,
            role: "member",
          });
          yield* setUserImageForTests(leaver, pictureB);
          const left = (yield* ensureSlackIcon(yield* team.memberOf(leaver))) ?? "";
          yield* leaveWorkspace(yield* team.memberOf(leaver));
          assert.isNull(yield* findSlackIconPicture(left));

          const guests = yield* makeTeam("guest");
          yield* setUserImageForTests(guests.user, pictureA);
          const guest = yield* guests.memberOf(guests.user);
          const guestToken = (yield* ensureSlackIcon(guest)) ?? "";
          assert.strictEqual(yield* findSlackIconPicture(guestToken), pictureA);
          yield* endGuestAccessForTests({ workspaceId: guests.workspaceId, userId: guests.user });
          assert.isNull(yield* findSlackIconPicture(guestToken));
          assert.isNull(yield* ensureSlackIcon(guest));
        }),
      ),
    timeout,
  );

  it.live(
    "a member removed while their token is being made gets none, and no failure",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          const member = yield* team.memberOf(team.user);
          yield* setUserImageForTests(team.user, pictureA);
          const drizzle = drizzleOf(yield* Database);
          const deleted = yield* Deferred.make<void>();
          // The removal's transaction holds the member row, deleted but not
          // committed: the insert sees the member, waits for the row, and
          // then finds it gone (the foreign key).
          const removal = yield* Effect.forkChild(
            inTransaction(drizzle, (tx) =>
              Effect.gen(function* () {
                yield* tx
                  .delete(workspaceMembers)
                  .where(
                    and(
                      eq(workspaceMembers.workspaceId, team.workspaceId),
                      eq(workspaceMembers.userId, team.user),
                    ),
                  );
                yield* Deferred.succeed(deleted, undefined);
                yield* Effect.sleep("300 millis");
              }),
            ),
          );
          yield* Deferred.await(deleted);
          assert.isNull(yield* ensureSlackIcon(member));
          yield* Fiber.join(removal);
          assert.lengthOf(yield* rowsOf(team.workspaceId, team.user), 0);
        }),
      ),
    timeout,
  );

  it.effect(
    "calls at once agree on one token",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam();
          const member = yield* team.memberOf(team.user);
          yield* setUserImageForTests(team.user, pictureA);
          const tokens = yield* Effect.all(
            Array.from({ length: 8 }, () => ensureSlackIcon(member)),
            { concurrency: "unbounded" },
          );
          assert.strictEqual(new Set(tokens).size, 1);
          assert.lengthOf(yield* rowsOf(team.workspaceId, team.user), 1);

          // And a change seen by several calls at once leaves one current token.
          yield* setUserImageForTests(team.user, pictureB);
          const changed = yield* Effect.all(
            Array.from({ length: 8 }, () => ensureSlackIcon(member)),
            { concurrency: "unbounded" },
          );
          assert.strictEqual(new Set(changed).size, 1);
          assert.notStrictEqual(changed[0], tokens[0]);
          const rows = yield* rowsOf(team.workspaceId, team.user);
          assert.lengthOf(
            rows.filter((row) => row.retiredAt === null),
            1,
          );
        }),
      ),
    timeout,
  );

  it.effect(
    "an unknown token, or one of another shape, finds nothing",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          for (const token of [
            "AAAAAAAAAAAAAAAAAAAAAA",
            "",
            "short",
            "AAAAAAAAAAAAAAAAAAAAAAA",
            "AAAAAAAAAAAAAAAAAAAA%0",
            "' or 1=1 --AAAAAAAAAAA",
          ]) {
            assert.isNull(yield* findSlackIconPicture(token));
          }
        }),
      ),
    timeout,
  );
});
