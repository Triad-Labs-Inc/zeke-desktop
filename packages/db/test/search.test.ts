import { assert, describe, it } from "@effect/vitest";
import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { drizzleOf, inTransaction, toDatabaseError } from "../src/Database.ts";
import {
  addChannelMember,
  createChannel,
  createWorkspace,
  Database,
  deleteMessage,
  findChannelAccess,
  findWorkspaceMember,
  listChannelsOf,
  markFileReady,
  recordPiece,
  recordUploadId,
  type SearchCursorDetails,
  type SearchHitDetails,
  searchWorkspace,
  sendMessage,
  setChannelMessageRetention,
  setWorkspaceMessageRetention,
  startConversation,
  startFileUpload,
  type WorkspaceSearchQuery,
} from "../src/index.ts";
import { type WorkspaceRole } from "../src/schema.ts";
import { searchFilesStatement, searchMessagesStatement } from "../src/search.ts";
import {
  addWorkspaceMemberForTests,
  ageMessagesForTests,
  endGuestAccessForTests,
  insertMessagesForTests,
} from "../src/testing.ts";
import {
  analyzePlanDatabase,
  atLocalDatabase,
  atPlanDatabase,
  decodeExplained,
  insertUser,
  planNodes,
  planTestTimeout,
  rowsVisited,
  timeout,
} from "./testDatabase.ts";

/**
 * Workspace search against the real local Postgres: what each tab finds,
 * who sees what, what is never found (deleted, history lines, past "Keep
 * messages"), the filters, both orders and their pages, and the plans.
 */

const makeTeam = Effect.gen(function* () {
  const owner = yield* insertUser("Owner");
  const workspace = yield* createWorkspace({ name: "Team", userId: owner });
  const add = (name: string, role: WorkspaceRole = "member") =>
    Effect.gen(function* () {
      const userId = yield* insertUser(name);
      yield* addWorkspaceMemberForTests({ workspaceId: workspace.id, userId, role });
      return userId;
    });
  const ada = yield* add("Ada");
  const linus = yield* add("Linus");
  const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
  const accessOf = (userId: string, channelId: string) =>
    Effect.flatMap(memberOf(userId), (member) => findChannelAccess(member, channelId));
  const generalId = (yield* listChannelsOf(yield* memberOf(owner)))[0]?.id ?? "";
  const send = (
    userId: string,
    channelId: string,
    text: string,
    options: { readonly parentMessageId?: string; readonly fileIds?: Array<string> } = {},
  ) =>
    Effect.map(
      Effect.flatMap(accessOf(userId, channelId), (access) =>
        sendMessage(access, {
          clientMessageId: crypto.randomUUID(),
          text,
          reply:
            options.parentMessageId === undefined
              ? null
              : { parentMessageId: options.parentMessageId, alsoInChannel: false },
          ...(options.fileIds === undefined ? {} : { fileIds: options.fileIds }),
        }),
      ),
      (sent) => sent.message,
    );
  /** A ready upload named `name`, of an image kind unless `kind` is null; its id. */
  const upload = (
    userId: string,
    channelId: string,
    name: string,
    options: { readonly kind?: "png" | null; readonly ready?: boolean } = {},
  ) =>
    Effect.gen(function* () {
      const access = yield* accessOf(userId, channelId);
      const { fileId } = yield* startFileUpload(access, {
        name,
        size: 10,
        width: null,
        height: null,
        installationId: null,
      });
      yield* recordUploadId(access, { fileId, uploadId: `upload-${fileId}` });
      yield* recordPiece(access, {
        fileId,
        piece: 1,
        tag: "tag-1",
        kind: options.kind === undefined ? "png" : options.kind,
      });
      if (options.ready !== false) {
        yield* markFileReady(access, fileId);
      }
      return fileId;
    });
  const search = (userId: string, input: Partial<WorkspaceSearchQuery> = {}) =>
    Effect.flatMap(memberOf(userId), (member) =>
      searchWorkspace(member, {
        tab: "messages",
        text: "",
        hasFile: false,
        hasLink: false,
        fileType: "all",
        sort: "newest",
        limit: 50,
        ...input,
      }),
    );
  const idsOf = (userId: string, input: Partial<WorkspaceSearchQuery> = {}) =>
    Effect.map(search(userId, input), (results) => results.hits.map(idOf));
  return {
    workspaceId: workspace.id,
    owner,
    ada,
    linus,
    generalId,
    add,
    memberOf,
    accessOf,
    send,
    upload,
    search,
    idsOf,
  };
});

/** A hit's own id: the message's, doc's, file's, channel's or person's. */
const idOf = (hit: SearchHitDetails) => {
  if (hit.kind === "message") {
    return hit.messageId;
  }
  if (hit.kind === "doc") {
    return hit.docId;
  }
  if (hit.kind === "file") {
    return hit.fileId;
  }
  return hit.kind === "channel" ? hit.channelId : hit.userId;
};

/** Every page of `input`, `limit` at a time, as ids in order. */
const allPages = (
  team: Effect.Success<typeof makeTeam>,
  userId: string,
  input: Partial<WorkspaceSearchQuery>,
  limit: number,
) =>
  Effect.gen(function* () {
    const ids: Array<string> = [];
    let cursor: SearchCursorDetails | undefined;
    for (let page = 0; page < 50; page += 1) {
      const results = yield* team.search(userId, { ...input, limit, cursor });
      ids.push(...results.hits.map(idOf));
      if (results.nextCursor === null) {
        return ids;
      }
      assert.lengthOf(results.hits, limit);
      cursor = results.nextCursor;
    }
    return yield* Effect.die(new Error("Too many pages."));
  });

describe("workspace search: messages", () => {
  it.live(
    "finds every word by its start and phrases in order, newest first",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const deploying = yield* team.send(team.ada, team.generalId, "Deploying the new build");
          const later = yield* team.send(team.linus, team.generalId, "deploy it later");
          const green = yield* team.send(team.ada, team.generalId, "the build is green");
          const dotted = yield* team.send(team.ada, team.generalId, "see foo.bar and snake_case");

          assert.deepStrictEqual(yield* team.idsOf(team.linus, { text: "deploy" }), [
            later.id,
            deploying.id,
          ]);
          assert.deepStrictEqual(yield* team.idsOf(team.linus, { text: "DEP bui" }), [
            deploying.id,
          ]);
          assert.deepStrictEqual(yield* team.idsOf(team.linus, { text: '"new build"' }), [
            deploying.id,
          ]);
          assert.deepStrictEqual(yield* team.idsOf(team.linus, { text: '"build new"' }), []);
          assert.deepStrictEqual(yield* team.idsOf(team.linus, { text: "build" }), [
            green.id,
            deploying.id,
          ]);
          assert.deepStrictEqual(yield* team.idsOf(team.linus, { text: "bar" }), [dotted.id]);
          assert.deepStrictEqual(yield* team.idsOf(team.linus, { text: "case" }), [dotted.id]);
          assert.deepStrictEqual(yield* team.idsOf(team.linus, { text: "!!!" }), []);
          // No free text, no channel and no author: nothing.
          assert.deepStrictEqual(yield* team.idsOf(team.linus, { text: "", hasLink: true }), []);

          const [hit] = (yield* team.search(team.linus, { text: "green" })).hits;
          assert.isTrue(hit?.kind === "message");
          if (hit?.kind === "message") {
            assert.strictEqual(hit.channelId, team.generalId);
            assert.strictEqual(hit.channelKind, "channel");
            assert.strictEqual(hit.channelName, "general");
            assert.deepStrictEqual(hit.author, { userId: team.ada, name: "Ada", image: null });
            assert.isNull(hit.slackAuthor);
            assert.strictEqual(hit.excerpt, "the build is green");
            assert.isFalse(hit.excerptCut);
            assert.isFalse(hit.excerptCutBefore);
            assert.strictEqual(hit.sequence, green.sequence);
            assert.isNull(hit.parentMessageId);
            assert.strictEqual(hit.replyCount, 0);
            assert.strictEqual(hit.fileCount, 0);
            assert.isFalse(hit.hasLink);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "never shows another workspace's, a private channel's or a conversation's messages to someone outside them",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const open = yield* team.send(team.ada, team.generalId, "secret plan open");
          const hidden = yield* createChannel(yield* team.memberOf(team.owner), {
            name: "hidden",
            visibility: "private",
          });
          const inHidden = yield* team.send(team.owner, hidden.id, "secret plan hidden");
          const pair = yield* startConversation(yield* team.memberOf(team.owner), [team.ada]);
          const inPair = yield* team.send(team.owner, pair.conversation.id, "secret plan pair");
          const reply = yield* team.send(team.ada, team.generalId, "secret plan reply", {
            parentMessageId: open.id,
          });

          // Another workspace, with the same words, where Linus is not.
          const eve = yield* insertUser("Eve");
          const other = yield* createWorkspace({ name: "Other", userId: eve });
          const otherMember = yield* findWorkspaceMember({ workspaceId: other.id, userId: eve });
          const otherGeneral = (yield* listChannelsOf(otherMember))[0]?.id ?? "";
          yield* sendMessage(yield* findChannelAccess(otherMember, otherGeneral), {
            clientMessageId: crypto.randomUUID(),
            text: "secret plan elsewhere",
            reply: null,
          });

          assert.deepStrictEqual(
            (yield* team.idsOf(team.linus, { text: "secret plan" })).toSorted(),
            [open.id, reply.id].toSorted(),
          );
          assert.deepStrictEqual(
            (yield* team.idsOf(team.ada, { text: "secret plan" })).toSorted(),
            [open.id, reply.id, inPair.id].toSorted(),
          );
          assert.deepStrictEqual(
            (yield* team.idsOf(team.owner, { text: "secret plan" })).toSorted(),
            [open.id, reply.id, inPair.id, inHidden.id].toSorted(),
          );
          const [replyHit] = (yield* team.search(team.linus, { text: "reply" })).hits;
          assert.strictEqual(replyHit?.kind === "message" ? replyHit.parentMessageId : "", open.id);
          const [pairHit] = (yield* team.search(team.ada, { text: "pair" })).hits;
          if (pairHit?.kind === "message") {
            assert.strictEqual(pairHit.channelKind, "conversation");
            assert.isNull(pairHit.channelName);
            assert.deepStrictEqual(
              pairHit.people.map((person) => person.userId).toSorted(),
              [team.ada, team.owner].toSorted(),
            );
          } else {
            assert.fail("expected a message hit");
          }

          // `in:` a channel they may not read, of another workspace, or none: nothing.
          for (const channelId of [
            hidden.id,
            pair.conversation.id,
            otherGeneral,
            crypto.randomUUID(),
          ]) {
            assert.deepStrictEqual(
              yield* team.idsOf(team.linus, { text: "secret", channelId }),
              [],
            );
            assert.deepStrictEqual(yield* team.idsOf(team.linus, { channelId }), []);
          }
          // Not even through the Files, Channels or People tabs.
          assert.deepStrictEqual(
            yield* team.idsOf(team.linus, { tab: "channels", text: "hidden" }),
            [],
          );
          assert.deepStrictEqual(yield* team.idsOf(team.linus, { tab: "people", text: "Eve" }), []);
        }),
      ),
    timeout,
  );

  it.live(
    "a guest finds only what is in the channels they are in, and nothing once their access ended",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const grace = yield* team.add("Grace", "guest");
          yield* team.add("Hidden Person");
          const room = yield* createChannel(yield* team.memberOf(team.owner), {
            name: "room",
            visibility: "private",
          });
          yield* addChannelMember(yield* team.accessOf(team.owner, room.id), grace);
          const inRoom = yield* team.send(team.owner, room.id, "guest words room");
          yield* team.send(team.ada, team.generalId, "guest words general");

          assert.deepStrictEqual(yield* team.idsOf(grace, { text: "guest words" }), [inRoom.id]);
          assert.deepStrictEqual(
            yield* team.idsOf(grace, { text: "words", channelId: team.generalId }),
            [],
          );
          assert.deepStrictEqual(yield* team.idsOf(grace, { tab: "channels" }), [room.id]);
          // Themselves and whoever shares a channel with them: the owner.
          assert.deepStrictEqual(
            (yield* team.idsOf(grace, { tab: "people" })).toSorted(),
            [grace, team.owner].toSorted(),
          );
          // Everyone else sees the guest among the people.
          assert.include(yield* team.idsOf(team.linus, { tab: "people", text: "grace" }), grace);

          // The member row read before the end date passed: the statement
          // checks it again, by Postgres' clock.
          const before = yield* team.memberOf(grace);
          yield* endGuestAccessForTests({ workspaceId: team.workspaceId, userId: grace });
          for (const tab of ["messages", "files", "channels", "people"] as const) {
            const results = yield* searchWorkspace(before, {
              tab,
              text: tab === "messages" || tab === "files" ? "guest" : "",
              channelId: tab === "files" ? room.id : undefined,
              hasFile: false,
              hasLink: false,
              fileType: "all",
              sort: "newest",
              limit: 50,
            });
            assert.deepStrictEqual(results.hits, []);
          }
          // An expired guest is no longer found among the people.
          assert.deepStrictEqual(
            yield* team.idsOf(team.linus, { tab: "people", text: "grace" }),
            [],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "leaves out deleted messages, history lines, and messages past Keep messages",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const kept = yield* team.send(team.ada, team.generalId, "vanish kept");
          const deleted = yield* team.send(team.ada, team.generalId, "vanish deleted");
          yield* deleteMessage(yield* team.accessOf(team.ada, team.generalId), {
            messageId: deleted.id,
          });
          const line = yield* team.send(team.ada, team.generalId, "vanish line");
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle.execute(
            sql`update messages set kind = 'people-added',
                event = '{"addedUserIds":[],"sharedHistory":false}'::jsonb
              where id = ${line.id}::uuid`,
          );
          const old = yield* team.send(team.ada, team.generalId, "vanish old");
          const oldFile = yield* team.upload(team.ada, team.generalId, "vanish-old.png");
          const withOldFile = yield* team.send(team.ada, team.generalId, "carrier", {
            fileIds: [oldFile],
          });
          yield* ageMessagesForTests({ days: 40, messageIds: [old.id, withOldFile.id] });
          const forever = yield* createChannel(yield* team.memberOf(team.owner), {
            name: "forever",
            visibility: "public",
          });
          const oldButKept = yield* team.send(team.owner, forever.id, "vanish archived");
          yield* ageMessagesForTests({ days: 40, messageIds: [oldButKept.id] });

          assert.deepStrictEqual(
            (yield* team.idsOf(team.linus, { text: "vanish" })).toSorted(),
            [kept.id, old.id, oldButKept.id].toSorted(),
          );
          assert.deepStrictEqual(yield* team.idsOf(team.linus, { tab: "files", text: "vanish" }), [
            oldFile,
          ]);

          // The workspace keeps 30 days, the channel `forever` keeps everything.
          yield* setWorkspaceMessageRetention(yield* team.memberOf(team.owner), "30d");
          yield* setChannelMessageRetention(
            yield* team.accessOf(team.owner, forever.id),
            "forever",
          );
          assert.deepStrictEqual(
            (yield* team.idsOf(team.linus, { text: "vanish" })).toSorted(),
            [kept.id, oldButKept.id].toSorted(),
          );
          assert.deepStrictEqual(
            yield* team.idsOf(team.linus, { tab: "files", text: "vanish" }),
            [],
          );
          assert.deepStrictEqual(
            yield* team.idsOf(team.linus, { channelId: team.generalId, text: "carrier" }),
            [],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "filters by channel, author, files, links and file type",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const random = yield* createChannel(yield* team.memberOf(team.owner), {
            name: "random",
            visibility: "public",
          });
          const byAda = yield* team.send(team.ada, team.generalId, "topic one");
          const byLinus = yield* team.send(team.linus, team.generalId, "topic two");
          const inRandom = yield* team.send(team.owner, random.id, "topic three");
          const linked = yield* team.send(
            team.ada,
            team.generalId,
            "topic see https://example.com/x",
          );
          const picture = yield* team.upload(team.ada, team.generalId, "chart.png");
          const withPicture = yield* team.send(team.ada, team.generalId, "topic chart", {
            fileIds: [picture],
          });
          const doc = yield* team.upload(team.ada, team.generalId, "notes.bin", { kind: null });
          const withDoc = yield* team.send(team.ada, team.generalId, "topic notes", {
            fileIds: [doc],
          });

          assert.deepStrictEqual(
            yield* team.idsOf(team.linus, { text: "topic", channelId: random.id }),
            [inRandom.id],
          );
          assert.deepStrictEqual(
            yield* team.idsOf(team.linus, { text: "topic", authorUserId: team.linus }),
            [byLinus.id],
          );
          // `from:` alone, with no free text.
          assert.deepStrictEqual(yield* team.idsOf(team.linus, { authorUserId: team.linus }), [
            byLinus.id,
          ]);
          assert.deepStrictEqual(yield* team.idsOf(team.linus, { channelId: random.id }), [
            inRandom.id,
          ]);
          assert.deepStrictEqual(yield* team.idsOf(team.linus, { text: "topic", hasFile: true }), [
            withDoc.id,
            withPicture.id,
          ]);
          assert.deepStrictEqual(yield* team.idsOf(team.linus, { text: "topic", hasLink: true }), [
            linked.id,
          ]);
          assert.deepStrictEqual(
            yield* team.idsOf(team.linus, { text: "topic", fileType: "image" }),
            [withPicture.id],
          );
          assert.deepStrictEqual(
            yield* team.idsOf(team.linus, { text: "topic", fileType: "other" }),
            [withDoc.id],
          );
          assert.deepStrictEqual(
            yield* team.idsOf(team.linus, { text: "topic", fileType: "pdf" }),
            [],
          );
          const hits = (yield* team.search(team.linus, { text: "topic" })).hits;
          assert.lengthOf(hits, 6);
          const linkHit = hits.find((hit) => idOf(hit) === linked.id);
          assert.isTrue(linkHit?.kind === "message" && linkHit.hasLink);
          const fileHit = hits.find((hit) => idOf(hit) === withPicture.id);
          assert.isTrue(fileHit?.kind === "message" && fileHit.fileCount === 1);
          assert.include(hits.map(idOf), byAda.id);
        }),
      ),
    timeout,
  );

  it.live(
    "orders by relevance or by time, and pages through either with its cursor",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const strong = yield* team.send(team.ada, team.generalId, "alpha alpha alpha alpha");
          const ids = [strong.id];
          for (const text of ["alpha beta", "alpha gamma", "alpha delta", "alpha", "alpha"]) {
            ids.push((yield* team.send(team.ada, team.generalId, text)).id);
          }
          const newest = ids.toReversed();
          assert.deepStrictEqual(yield* allPages(team, team.linus, { text: "alpha" }, 2), newest);
          const relevant = yield* allPages(
            team,
            team.linus,
            { text: "alpha", sort: "relevant" },
            2,
          );
          assert.lengthOf(relevant, ids.length);
          assert.deepStrictEqual(relevant.toSorted(), ids.toSorted());
          // The message that says it most comes first, though it is the oldest.
          assert.strictEqual(relevant[0], strong.id);
          const firstPage = yield* team.search(team.linus, {
            text: "alpha",
            sort: "relevant",
            limit: 2,
          });
          assert.isNotNull(firstPage.nextCursor?.rank ?? null);
          const byTime = yield* team.search(team.linus, { text: "alpha", limit: 2 });
          assert.isNull(byTime.nextCursor?.rank ?? null);
          // With no free text, relevance falls back to time.
          assert.deepStrictEqual(
            yield* allPages(team, team.linus, { channelId: team.generalId, sort: "relevant" }, 4),
            newest,
          );
        }),
      ),
    timeout,
  );
});

describe("workspace search: files, channels and people", () => {
  it.live(
    "finds ready files of readable messages by the words of their names",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const report = yield* team.upload(team.ada, team.generalId, "Q3-report_final.png");
          const reportMessage = yield* team.send(team.ada, team.generalId, "here", {
            fileIds: [report],
          });
          const doc = yield* team.upload(team.ada, team.generalId, "report-notes.bin", {
            kind: null,
          });
          yield* team.send(team.ada, team.generalId, "", {
            fileIds: [doc],
          });
          // Not sent, still uploading, in a deleted message, or in a private channel.
          yield* team.upload(team.ada, team.generalId, "report-unsent.png");
          yield* team.upload(team.ada, team.generalId, "report-uploading.png", { ready: false });
          const gone = yield* team.upload(team.ada, team.generalId, "report-gone.png");
          const goneMessage = yield* team.send(team.ada, team.generalId, "x", { fileIds: [gone] });
          yield* deleteMessage(yield* team.accessOf(team.ada, team.generalId), {
            messageId: goneMessage.id,
          });
          const hidden = yield* createChannel(yield* team.memberOf(team.owner), {
            name: "hidden",
            visibility: "private",
          });
          const secret = yield* team.upload(team.owner, hidden.id, "report-secret.png");
          yield* team.send(team.owner, hidden.id, "x", { fileIds: [secret] });

          assert.deepStrictEqual(yield* team.idsOf(team.linus, { tab: "files", text: "report" }), [
            doc,
            report,
          ]);
          assert.deepStrictEqual(yield* team.idsOf(team.owner, { tab: "files", text: "report" }), [
            secret,
            doc,
            report,
          ]);
          assert.deepStrictEqual(
            yield* team.idsOf(team.linus, { tab: "files", text: "final q3" }),
            [report],
          );
          assert.deepStrictEqual(
            yield* team.idsOf(team.linus, { tab: "files", text: "report", fileType: "image" }),
            [report],
          );
          assert.deepStrictEqual(
            yield* team.idsOf(team.linus, { tab: "files", text: "report", fileType: "other" }),
            [doc],
          );
          assert.deepStrictEqual(
            yield* team.idsOf(team.linus, { tab: "files", authorUserId: team.linus }),
            [],
          );
          assert.deepStrictEqual(
            yield* allPages(
              team,
              team.linus,
              { tab: "files", text: "report", sort: "relevant" },
              1,
            ),
            yield* team.idsOf(team.linus, { tab: "files", text: "report", sort: "relevant" }),
          );

          const [hit] = (yield* team.search(team.linus, { tab: "files", text: "final" })).hits;
          if (hit?.kind === "file") {
            assert.strictEqual(hit.name, "Q3-report_final.png");
            assert.strictEqual(hit.fileKind, "png");
            assert.strictEqual(hit.fileType, "image");
            assert.isNull(hit.media);
            assert.strictEqual(hit.size, 10);
            assert.isFalse(hit.hasPreview);
            assert.strictEqual(hit.messageId, reportMessage.id);
            assert.strictEqual(hit.sequence, reportMessage.sequence);
            assert.strictEqual(hit.channelName, "general");
            assert.deepStrictEqual(hit.author, { userId: team.ada, name: "Ada", image: null });
          } else {
            assert.fail("expected a file hit");
          }
        }),
      ),
    timeout,
  );

  it.live(
    "finds the named channels the person may see, by name, in pages",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const owner = yield* team.memberOf(team.owner);
          const engApi = yield* createChannel(owner, { name: "eng-api", visibility: "public" });
          const engWeb = yield* createChannel(owner, { name: "eng-web", visibility: "public" });
          const engSecret = yield* createChannel(owner, {
            name: "eng-secret",
            visibility: "private",
          });
          yield* startConversation(owner, [team.ada]);

          assert.deepStrictEqual(yield* team.idsOf(team.linus, { tab: "channels", text: "eng" }), [
            engApi.id,
            engWeb.id,
          ]);
          assert.deepStrictEqual(yield* team.idsOf(team.owner, { tab: "channels", text: "#ENG" }), [
            engApi.id,
            engSecret.id,
            engWeb.id,
          ]);
          assert.deepStrictEqual(
            yield* team.idsOf(team.linus, { tab: "channels", text: "eng web" }),
            [engWeb.id],
          );
          assert.deepStrictEqual(yield* allPages(team, team.owner, { tab: "channels" }, 1), [
            engApi.id,
            engSecret.id,
            engWeb.id,
            team.generalId,
          ]);
          const [general] = (yield* team.search(team.linus, { tab: "channels", text: "general" }))
            .hits;
          if (general?.kind === "channel") {
            assert.strictEqual(general.name, "general");
            assert.isTrue(general.isGeneral);
            assert.isTrue(general.isMember);
            assert.strictEqual(general.memberCount, 3);
            assert.strictEqual(general.visibility, "public");
          } else {
            assert.fail("expected a channel hit");
          }
          const [api] = (yield* team.search(team.linus, { tab: "channels", text: "api" })).hits;
          assert.isTrue(api?.kind === "channel" && !api.isMember && api.memberCount === 1);
        }),
      ),
    timeout,
  );

  it.live(
    "finds active members by name in any case, in pages, with no email",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const adele = yield* team.add("adele");
          const [ada] = (yield* team.search(team.linus, { tab: "people", text: "AD" })).hits;
          if (ada?.kind === "person") {
            assert.deepStrictEqual(ada, {
              kind: "person",
              userId: team.ada,
              name: "Ada",
              image: null,
              role: "member",
              isSelf: false,
            });
          } else {
            assert.fail("expected a person hit");
          }
          assert.deepStrictEqual(yield* team.idsOf(team.linus, { tab: "people", text: "ad" }), [
            team.ada,
            adele,
          ]);
          const everyone = yield* allPages(team, team.linus, { tab: "people" }, 1);
          assert.deepStrictEqual(everyone, [team.ada, adele, team.linus, team.owner]);
          const [self] = (yield* team.search(team.linus, { tab: "people", text: "linus" })).hits;
          assert.isTrue(self?.kind === "person" && self.isSelf);
        }),
      ),
    timeout,
  );
});

describe("workspace search's plans", () => {
  it.live(
    "matches message text and file names through their GIN indexes",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* insertMessagesForTests({
            workspaceId: team.workspaceId,
            channelId: team.generalId,
            authorUserId: team.ada,
            count: 5_000,
          });
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle.execute(
            sql`update messages set text = 'needle in the haystack ' || sequence
              where channel_id = ${team.generalId}::uuid and sequence % 500 = 0`,
          );
          yield* drizzle.execute(
            sql`insert into message_files
                (workspace_id, channel_id, uploader_user_id, name, size, status, message_id, position, attached_at)
              select workspace_id, channel_id, author_user_id,
                case when sequence % 500 = 0 then 'needle-' else 'file-' end || sequence || '.bin',
                10, 'ready', id, 0, now()
              from messages where channel_id = ${team.generalId}::uuid`,
          );
          yield* analyzePlanDatabase;
          const member = yield* team.memberOf(team.linus);
          const query: WorkspaceSearchQuery = {
            tab: "messages",
            text: "needle",
            hasFile: false,
            hasLink: false,
            fileType: "all",
            sort: "relevant",
            limit: 20,
          };
          const explain = (statement: ReturnType<typeof searchMessagesStatement>) =>
            inTransaction(drizzle, (tx) =>
              Effect.gen(function* () {
                if (statement === undefined) {
                  return "";
                }
                yield* tx.execute(sql`set local enable_seqscan = off`);
                const result = yield* tx.execute(sql`explain (format json) ${statement}`);
                return JSON.stringify(result.rows);
              }).pipe(Effect.mapError(toDatabaseError)),
            );
          const messagesPlan = yield* explain(searchMessagesStatement(member, query));
          assert.include(messagesPlan, `"Index Name":"messages_workspace_search_idx"`);
          const filesPlan = yield* explain(
            searchFilesStatement(member, { ...query, tab: "files" }),
          );
          assert.include(filesPlan, `"Index Name":"message_files_search_idx"`);
          const messages = yield* team.search(team.linus, query);
          assert.lengthOf(messages.hits, 10);
          const files = yield* team.search(team.linus, { ...query, tab: "files" });
          assert.lengthOf(files.hits, 10);
        }),
      ),
    planTestTimeout,
  );

  it.live(
    "reads only the searching workspace's entries of the word index, whatever the other workspaces hold",
    () =>
      atPlanDatabase(
        Effect.gen(function* () {
          // Every message holds the word searched for: 1,000 in the workspace
          // searched, over 20 channels, and 16,000 in eight others.
          const channels = 20;
          const perChannel = 50;
          const team = yield* makeTeam;
          const member = yield* team.memberOf(team.ada);
          for (let n = 1; n <= channels; n += 1) {
            const { id } = yield* createChannel(member, {
              name: `room-${n}`,
              visibility: "public",
            });
            yield* insertMessagesForTests({
              workspaceId: team.workspaceId,
              channelId: id,
              authorUserId: team.ada,
              count: perChannel,
            });
          }
          for (let n = 1; n <= 8; n += 1) {
            const other = yield* makeTeam;
            yield* insertMessagesForTests({
              workspaceId: other.workspaceId,
              channelId: other.generalId,
              authorUserId: other.ada,
              count: 2_000,
            });
          }
          yield* analyzePlanDatabase;
          const drizzle = drizzleOf(yield* Database);
          for (const sort of ["newest", "relevant"] as const) {
            const statement = searchMessagesStatement(member, {
              tab: "messages",
              text: "message",
              hasFile: false,
              hasLink: false,
              fileType: "all",
              sort,
              limit: 20,
            });
            if (statement === undefined) {
              return assert.fail("Free text always makes a statement.");
            }
            // The planner's own choice: no setting steers it.
            const result = yield* drizzle.execute(sql`explain (analyze, format json) ${statement}`);
            const nodes = planNodes(decodeExplained(result.rows)[0]["QUERY PLAN"][0].Plan);
            const wordScans = nodes.filter(
              (node) => node["Index Name"] === "messages_workspace_search_idx",
            );
            assert.lengthOf(wordScans, 1);
            // Entries read over every loop: over the words alone this was
            // every workspace's 17,000, up to once per channel.
            const entriesRead = wordScans.reduce((total, node) => total + rowsVisited(node), 0);
            assert.strictEqual(entriesRead, channels * perChannel);
          }
          return undefined;
        }),
      ),
    planTestTimeout,
  );
});
