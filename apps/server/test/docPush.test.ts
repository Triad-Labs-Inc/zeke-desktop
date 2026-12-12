import { assert, describe, it } from "@effect/vitest";
import {
  DocComment,
  DocCommentReply,
  docCommentRepliesPath,
  docCommentsPath,
  DocDetails,
  docPath,
  docPublicLinkPath,
} from "@zeke/shared";
import { Effect } from "effect";
import type { PushJob } from "../src/push/pushJobs.ts";
import type { TestSession } from "./testBetterAuth.ts";
import { makeConsumer, registerNew, saveSettings } from "./pushTestKit.ts";
import { createDoc, remove, send, shared, user } from "./testDocRoutes.ts";
import { expectJson, type Team, timeout, withTeam } from "./testRoutes.ts";

/**
 * Doc comment and public link pushes, against the real local Postgres with
 * real sessions (see `testRoutes.ts`): the jobs the doc routes queue, and
 * the queue's consumer over a fake APNs (`pushTestKit.ts`). Linus owns a
 * doc that Ada may edit, Grace may comment on, and Vic (a member who joins
 * here) may only view. Everyone has a phone.
 */

const sharedDoc = (team: Team) =>
  Effect.gen(function* () {
    const vic = yield* team.signIn("Vic");
    yield* team.add(vic, "member");
    const doc = yield* createDoc(team, team.linus, { title: "Launch plan" });
    yield* shared(team, team.linus, doc.id, user(team.ada), "edit");
    yield* shared(team, team.linus, doc.id, user(team.grace), "comment");
    yield* shared(team, team.linus, doc.id, user(vic), "view");
    const tokens = {
      ada: yield* registerNew(team, team.ada),
      grace: yield* registerNew(team, team.grace),
      linus: yield* registerNew(team, team.linus),
      vic: yield* registerNew(team, vic),
    };
    team.pushJobs.splice(0);
    return { docId: doc.id, vic, tokens };
  });

const comment = (team: Team, session: TestSession, docId: string, body: unknown) =>
  Effect.flatMap(
    send(team, session, "POST", docCommentsPath(team.workspaceId, docId), body),
    (answer) => expectJson(answer, 200, DocComment),
  );

const reply = (team: Team, session: TestSession, docId: string, commentId: string, body: unknown) =>
  Effect.flatMap(
    send(team, session, "POST", docCommentRepliesPath(team.workspaceId, docId, commentId), body),
    (answer) => expectJson(answer, 200, DocCommentReply),
  );

const setLink = (team: Team, session: TestSession, docId: string, enabled: boolean) =>
  Effect.flatMap(
    send(team, session, "POST", docPublicLinkPath(team.workspaceId, docId), { enabled }),
    (answer) => expectJson(answer, 200, DocDetails),
  );

const sorted = (ids: ReadonlyArray<string>) => [...ids].toSorted();

describe("doc comment pushes", () => {
  it.live(
    "queues the comment's Inbox people, then alerts each with a commenting role, worded by why",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const { docId, vic, tokens } = yield* sharedDoc(team);
          const consumer = yield* makeConsumer(team);
          const created = yield* comment(team, team.ada, docId, {
            body: "Grace, is March final?",
            quote: "March",
            mentionedUserIds: [team.grace.user.id, vic.user.id],
          });
          // Linus owns the doc and Grace is mentioned; Vic only views, Ada wrote it.
          assert.deepStrictEqual(team.pushJobs, [
            {
              kind: "doc_comment",
              workspaceId: team.workspaceId,
              docId,
              commentId: created.id,
              replyId: null,
              userIds: sorted([team.grace.user.id, team.linus.user.id]),
            },
          ] satisfies ReadonlyArray<PushJob>);
          yield* consumer.deliverQueued;
          const byToken = new Map(consumer.docRequests.map((request) => [request.token, request]));
          assert.deepStrictEqual(sorted([...byToken.keys()]), sorted([tokens.grace, tokens.linus]));
          const toLinus = byToken.get(tokens.linus);
          assert.deepStrictEqual(toLinus?.body.aps.alert, {
            title: "Ada commented on Launch plan",
            subtitle: "Team",
            body: "Grace, is March final?",
          });
          assert.deepStrictEqual(
            {
              kind: toLinus?.body.kind,
              workspaceId: toLinus?.body.workspaceId,
              docId: toLinus?.body.docId,
              commentId: toLinus?.body.commentId,
              threadId: toLinus?.body.aps["thread-id"],
              collapseId: toLinus?.collapseId,
            },
            {
              kind: "doc",
              workspaceId: team.workspaceId,
              docId,
              commentId: created.id,
              threadId: `doc:${docId}`,
              collapseId: `doc-comment:${created.id}`,
            },
          );
          assert.strictEqual(typeof toLinus?.body.aps.badge, "number");
          assert.strictEqual(
            byToken.get(tokens.grace)?.body.aps.alert.title,
            "Ada mentioned you in Launch plan",
          );
          // A doc push never looks like a message's to an older build.
          assert.deepStrictEqual(consumer.requests, []);

          // Grace replies: Ada (the comment's author) and Linus (the owner) hear it.
          const replied = yield* reply(team, team.grace, docId, created.id, { body: "Yes." });
          consumer.docRequests.splice(0);
          yield* consumer.deliverQueued;
          assert.deepStrictEqual(
            sorted(consumer.docRequests.map((request) => request.token)),
            sorted([tokens.ada, tokens.linus]),
          );
          for (const request of consumer.docRequests) {
            assert.strictEqual(request.body.aps.alert.title, "Grace replied on Launch plan");
            assert.strictEqual(request.body.commentId, created.id);
            assert.strictEqual(request.collapseId, `doc-comment:${replied.id}`);
          }
        }),
      ),
    timeout,
  );

  it.live("never alerts a viewer, even one a job names or one who lost comment since", () =>
    withTeam((team) =>
      Effect.gen(function* () {
        const { docId, vic, tokens } = yield* sharedDoc(team);
        const consumer = yield* makeConsumer(team);
        const created = yield* comment(team, team.ada, docId, {
          body: "Grace, please look.",
          quote: "",
          mentionedUserIds: [team.grace.user.id],
        });
        const [job] = team.pushJobs.splice(0);
        assert.strictEqual(job?.kind, "doc_comment");
        // Grace is made a viewer before the push goes out.
        yield* shared(team, team.linus, docId, user(team.grace), "view");
        team.pushJobs.splice(0);
        if (job?.kind === "doc_comment") {
          yield* consumer.deliver({ ...job, userIds: [...job.userIds, vic.user.id] });
        }
        assert.deepStrictEqual(
          consumer.docRequests.map((request) => request.token),
          [tokens.linus],
        );
        assert.strictEqual(consumer.docRequests[0]?.body.commentId, created.id);
      }),
    ),
  );

  it.live("follows each person's settings: paused or Nothing is silent, hidden text says why", () =>
    withTeam((team) =>
      Effect.gen(function* () {
        const { docId, tokens } = yield* sharedDoc(team);
        const consumer = yield* makeConsumer(team);
        yield* saveSettings(team, team.linus, { showMessage: false, playSound: false });
        yield* saveSettings(team, team.grace, {
          pausedUntil: new Date(Date.now() + 3_600_000).toISOString(),
        });
        yield* comment(team, team.ada, docId, {
          body: "Grace, Linus: secret plans",
          quote: "",
          mentionedUserIds: [team.grace.user.id],
        });
        yield* consumer.deliverQueued;
        assert.deepStrictEqual(
          consumer.docRequests.map((request) => request.token),
          [tokens.linus],
        );
        const [toLinus] = consumer.docRequests;
        assert.deepStrictEqual(toLinus?.body.aps.alert, {
          title: "Ada commented on Launch plan",
          subtitle: "Team",
          body: "Commented on your doc",
        });
        assert.isUndefined(toLinus?.body.aps.sound);

        yield* saveSettings(team, team.linus, { notifyAbout: "nothing" });
        yield* comment(team, team.ada, docId, { body: "Another one", quote: "" });
        consumer.docRequests.splice(0);
        yield* consumer.deliverQueued;
        assert.deepStrictEqual(consumer.docRequests, []);
      }),
    ),
  );

  it.live("sends nothing for a doc deleted, or a comment or reply that is gone", () =>
    withTeam((team) =>
      Effect.gen(function* () {
        const { docId } = yield* sharedDoc(team);
        const consumer = yield* makeConsumer(team);
        const created = yield* comment(team, team.ada, docId, { body: "Hello", quote: "" });
        const [job] = team.pushJobs.splice(0);
        if (job?.kind !== "doc_comment") {
          throw new Error("A comment queues a doc comment job.");
        }
        assert.deepStrictEqual(
          yield* consumer.deliver({ ...job, commentId: crypto.randomUUID() }),
          { retryInSeconds: null },
        );
        yield* consumer.deliver({ ...job, replyId: crypto.randomUUID() });
        yield* consumer.deliver({ ...job, docId: "not-a-uuid" });
        assert.deepStrictEqual(consumer.docRequests, []);

        const deleted = yield* remove(team, team.linus, docPath(team.workspaceId, docId));
        assert.strictEqual(deleted.status, 200);
        assert.strictEqual(job.commentId, created.id);
        yield* consumer.deliver(job);
        assert.deepStrictEqual(consumer.docRequests, []);
      }),
    ),
  );
});

describe("doc public link pushes", () => {
  it.live("alerts the owner when someone else turns the link on, while it stays on", () =>
    withTeam((team) =>
      Effect.gen(function* () {
        const { docId, tokens } = yield* sharedDoc(team);
        const consumer = yield* makeConsumer(team);
        yield* setLink(team, team.ada, docId, true);
        assert.deepStrictEqual(team.pushJobs, [
          {
            kind: "doc_public_link",
            workspaceId: team.workspaceId,
            docId,
            enabledByUserId: team.ada.user.id,
          },
        ] satisfies ReadonlyArray<PushJob>);
        yield* consumer.deliverQueued;
        const [toLinus] = consumer.docRequests;
        assert.deepStrictEqual(
          consumer.docRequests.map((request) => request.token),
          [tokens.linus],
        );
        assert.deepStrictEqual(toLinus?.body.aps.alert, {
          title: "Ada turned on a public link to Launch plan",
          subtitle: "Team",
          body: "Anyone with the link can read this doc.",
        });
        assert.strictEqual(toLinus?.body.kind, "doc");
        assert.strictEqual(toLinus?.body.docId, docId);
        assert.isUndefined(toLinus?.body.commentId);
        assert.strictEqual(toLinus?.collapseId, `doc-link:${docId}`);

        // Off again before the push goes: nothing. Turning it off queues nothing.
        consumer.docRequests.splice(0);
        yield* setLink(team, team.ada, docId, false);
        yield* setLink(team, team.ada, docId, true);
        const queued = team.pushJobs.splice(0);
        assert.deepStrictEqual(
          queued.map((job) => job.kind),
          ["doc_public_link"],
        );
        yield* setLink(team, team.ada, docId, false);
        for (const job of queued) {
          yield* consumer.deliver(job);
        }
        assert.deepStrictEqual(consumer.docRequests, []);

        // The owner turning on their own link queues nothing.
        team.pushJobs.splice(0);
        yield* setLink(team, team.linus, docId, true);
        assert.deepStrictEqual(team.pushJobs, []);
      }),
    ),
  );
});
