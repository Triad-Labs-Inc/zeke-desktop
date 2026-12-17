import { assert, describe, it } from "@effect/vitest";
import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import { Database, drizzleOf, toDatabaseError } from "../src/Database.ts";
import {
  addChannelMember,
  createChannel,
  createDoc,
  createWorkspace,
  type DocDetails,
  findChannelAccess,
  findDocAccess,
  findWorkspaceMember,
  getDoc,
  leaveChannel,
  shareDoc,
} from "../src/index.ts";
import { workspaceMembers } from "../src/schema.ts";
import { addWorkspaceMemberForTests } from "../src/testing.ts";
import { atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

/**
 * Who is in a channel on a doc's access list (the move dialog's counts,
 * A6a): sent only to someone who may see that channel's members, as the
 * channel's members route allows, never to anyone else.
 */

const memberIdsOf = (details: DocDetails, channelId: string) => {
  const entry = details.entries.find(
    (each) => each.kind === "channel" && each.channelId === channelId,
  );
  return entry?.kind === "channel" ? { listed: true, memberIds: entry.memberIds } : null;
};

describe("a doc's channel entries and who is in each channel", () => {
  it.live(
    "lists a public channel's members to members, a private one's only to people in it",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const maya = yield* insertUser("Maya");
          const workspace = yield* createWorkspace({ name: "Fernhill", userId: maya });
          const add = (name: string, role: "admin" | "member" | "guest") =>
            Effect.gen(function* () {
              const userId = yield* insertUser(name);
              yield* addWorkspaceMemberForTests({ workspaceId: workspace.id, userId, role });
              return userId;
            });
          const memberOf = (userId: string) =>
            findWorkspaceMember({ workspaceId: workspace.id, userId });
          const grace = yield* add("Grace", "admin");
          const priya = yield* add("Priya", "member");
          const jonah = yield* add("Jonah", "member");
          const linus = yield* add("Linus", "member");
          const gone = yield* add("Gone", "member");
          const channelOf = (userId: string, channelId: string) =>
            Effect.flatMap(memberOf(userId), (member) => findChannelAccess(member, channelId));
          const makeChannel = (
            name: string,
            visibility: "public" | "private",
            people: ReadonlyArray<string>,
          ) =>
            Effect.gen(function* () {
              const created = yield* createChannel(yield* memberOf(priya), { name, visibility });
              const access = yield* channelOf(priya, created.id);
              for (const userId of people) {
                yield* addChannelMember(access, userId);
              }
              return created.id;
            });
          const launch = yield* makeChannel("launch", "public", [jonah, gone]);
          const secret = yield* makeChannel("secret", "private", [jonah, grace]);
          // Someone whose access to the workspace ended is not counted.
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle
            .update(workspaceMembers)
            .set({ role: "guest", accessEndsAt: new Date(Date.now() - 60_000) })
            .where(
              and(
                eq(workspaceMembers.workspaceId, workspace.id),
                eq(workspaceMembers.userId, gone),
              ),
            )
            .pipe(Effect.mapError(toDatabaseError));

          // Grace (an admin) makes the doc, shares it with both channels and
          // with Linus and Maya, then leaves #secret: as its owner she still
          // sees the entry, never who is in it.
          const created = yield* createDoc(yield* memberOf(grace), { title: "Launch checklist" });
          const doc = yield* findDocAccess(yield* memberOf(grace), created.id);
          yield* shareDoc(doc, { target: { kind: "channel", channelId: launch }, role: "view" });
          yield* shareDoc(doc, { target: { kind: "channel", channelId: secret }, role: "view" });
          yield* shareDoc(doc, { target: { kind: "user", userId: linus }, role: "view" });
          yield* shareDoc(doc, { target: { kind: "user", userId: maya }, role: "view" });
          yield* leaveChannel(yield* channelOf(grace, secret));
          const detailsFor = (userId: string, docId = created.id) =>
            Effect.flatMap(
              Effect.flatMap(memberOf(userId), (member) => findDocAccess(member, docId)),
              (access) => getDoc(access, { includeChannelMembers: true }),
            );

          const inLaunch = [priya, jonah].toSorted();
          const inSecret = [priya, jonah].toSorted();

          // Grace: owner and admin, not in #launch (public), not in #secret any more.
          const graceSees = yield* detailsFor(grace);
          assert.deepStrictEqual(memberIdsOf(graceSees, launch), {
            listed: true,
            memberIds: inLaunch,
          });
          assert.deepStrictEqual(memberIdsOf(graceSees, secret), {
            listed: true,
            memberIds: undefined,
          });
          const secretEntry = graceSees.entries.find(
            (each) => each.kind === "channel" && each.channelId === secret,
          );
          assert.isFalse(secretEntry !== undefined && "memberIds" in secretEntry);

          // Priya is in both.
          const priyaSees = yield* detailsFor(priya);
          assert.deepStrictEqual(memberIdsOf(priyaSees, launch)?.memberIds, inLaunch);
          assert.deepStrictEqual(memberIdsOf(priyaSees, secret)?.memberIds, inSecret);

          // Linus and Maya (the workspace's owner) are in neither: they never
          // see #secret's entry, so nothing of it.
          for (const userId of [linus, maya]) {
            const sees = yield* detailsFor(userId);
            assert.isNull(memberIdsOf(sees, secret));
            assert.isNull(memberIdsOf(sees, launch));
          }

          // Without asking (the share menu, every write's answer), no channel
          // entry carries its members, even for someone in both.
          const priyaDoc = yield* findDocAccess(yield* memberOf(priya), created.id);
          const plain = yield* getDoc(priyaDoc);
          const plainChannels = plain.entries.filter((each) => each.kind === "channel");
          assert.strictEqual(plainChannels.length, 2);
          for (const entry of plainChannels) {
            assert.isFalse("memberIds" in entry);
          }

          // A guest who owns a doc shared with a public channel they are not
          // in sees the entry, never who is in it, as the channel's members
          // route answers a guest outside it. Gwen shares it as a member,
          // leaves the channel, then becomes a guest.
          const gwen = yield* add("Gwen", "member");
          yield* addChannelMember(yield* channelOf(priya, launch), gwen);
          const gwensDoc = yield* createDoc(yield* memberOf(gwen), { title: "Guest notes" });
          yield* shareDoc(yield* findDocAccess(yield* memberOf(gwen), gwensDoc.id), {
            target: { kind: "channel", channelId: launch },
            role: "view",
          });
          yield* leaveChannel(yield* channelOf(gwen, launch));
          yield* drizzle
            .update(workspaceMembers)
            .set({ role: "guest" })
            .where(
              and(
                eq(workspaceMembers.workspaceId, workspace.id),
                eq(workspaceMembers.userId, gwen),
              ),
            )
            .pipe(Effect.mapError(toDatabaseError));
          const gwenSees = yield* detailsFor(gwen, gwensDoc.id);
          assert.deepStrictEqual(memberIdsOf(gwenSees, launch), {
            listed: true,
            memberIds: undefined,
          });
        }),
      ),
    timeout,
  );
});
