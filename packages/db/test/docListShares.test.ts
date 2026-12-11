import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import {
  addChannelMember,
  createChannel,
  createDoc,
  createWorkspace,
  findChannelAccess,
  findDocAccess,
  findWorkspaceMember,
  getDoc,
  listDocs,
  shareDoc,
} from "../src/index.ts";
import { addWorkspaceMemberForTests } from "../src/testing.ts";
import { atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

/**
 * What a doc's list entry says about who it is shared with, for the Docs
 * tabs: the owner's name, each channel with its own role, and the people
 * on it, never more than the person may know of.
 */

const makeTeam = Effect.gen(function* () {
  const maya = yield* insertUser("Maya");
  const workspace = yield* createWorkspace({ name: "Fernhill", userId: maya });
  const add = (userName: string) =>
    Effect.gen(function* () {
      const userId = yield* insertUser(userName);
      yield* addWorkspaceMemberForTests({ workspaceId: workspace.id, userId, role: "member" });
      return userId;
    });
  const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
  const channel = (name: string, people: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const created = yield* createChannel(yield* memberOf(maya), {
        name,
        visibility: "private",
      });
      const access = yield* findChannelAccess(yield* memberOf(maya), created.id);
      for (const userId of people) {
        yield* addChannelMember(access, userId);
      }
      return created.id;
    });
  const listedBy = (userId: string, docId: string) =>
    Effect.map(Effect.flatMap(memberOf(userId), listDocs), (list) =>
      list.docs.find((doc) => doc.id === docId),
    );
  return { maya, add, memberOf, channel, listedBy };
});

describe("who a listed doc is shared with", () => {
  it.live(
    "shows its owner every entry, and anyone else only their own entry and their channels",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const priya = yield* team.add("Priya Raman");
          const jonah = yield* team.add("Jonah Park");
          const launch = yield* team.channel("launch", [priya]);
          const secret = yield* team.channel("secret", []);
          const created = yield* createDoc(yield* team.memberOf(team.maya), {
            title: "January board update",
          });
          const doc = yield* findDocAccess(yield* team.memberOf(team.maya), created.id);
          yield* shareDoc(doc, { target: { kind: "user", userId: priya }, role: "edit" });
          yield* shareDoc(doc, { target: { kind: "user", userId: jonah }, role: "view" });
          yield* shareDoc(doc, { target: { kind: "channel", channelId: launch }, role: "view" });
          yield* shareDoc(doc, { target: { kind: "channel", channelId: secret }, role: "comment" });

          const mayaSees = yield* team.listedBy(team.maya, created.id);
          assert.strictEqual(mayaSees?.ownerName, "Maya");
          assert.deepStrictEqual(mayaSees?.sharedChannels, [
            { channelId: launch, name: "launch", role: "view" },
            { channelId: secret, name: "secret", role: "comment" },
          ]);
          assert.deepStrictEqual(mayaSees?.sharedPeople, [
            { userId: jonah, name: "Jonah Park", role: "view" },
            { userId: priya, name: "Priya Raman", role: "edit" },
          ]);
          assert.deepStrictEqual(mayaSees?.sharedChannelIds, [launch, secret].toSorted());

          // Priya edits through her own entry; #launch still only views.
          const priyaSees = yield* team.listedBy(priya, created.id);
          assert.strictEqual(priyaSees?.role, "edit");
          assert.strictEqual(priyaSees?.ownerName, "Maya");
          assert.deepStrictEqual(priyaSees?.sharedChannels, [
            { channelId: launch, name: "launch", role: "view" },
          ]);
          assert.deepStrictEqual(priyaSees?.sharedPeople, [
            { userId: priya, name: "Priya Raman", role: "edit" },
          ]);

          const jonahSees = yield* team.listedBy(jonah, created.id);
          assert.deepStrictEqual(jonahSees?.sharedChannels, []);
          assert.deepStrictEqual(jonahSees?.sharedChannelIds, []);
          assert.deepStrictEqual(jonahSees?.sharedPeople, [
            { userId: jonah, name: "Jonah Park", role: "view" },
          ]);

          // The details keep the same rule for these fields.
          const jonahDetails = yield* getDoc(
            yield* findDocAccess(yield* team.memberOf(jonah), created.id),
          );
          assert.deepStrictEqual(jonahDetails.sharedPeople, jonahSees?.sharedPeople);
          assert.strictEqual(jonahDetails.ownerName, "Maya");
        }),
      ),
    timeout,
  );

  it.live(
    "lists a Private doc with no channels or people",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const created = yield* createDoc(yield* team.memberOf(team.maya), { title: "My notes" });
          const listed = yield* team.listedBy(team.maya, created.id);
          assert.strictEqual(listed?.ownerName, "Maya");
          assert.deepStrictEqual(listed?.sharedChannels, []);
          assert.deepStrictEqual(listed?.sharedPeople, []);
        }),
      ),
    timeout,
  );
});
