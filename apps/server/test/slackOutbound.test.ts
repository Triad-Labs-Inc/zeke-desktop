import { assert, describe, it } from "@effect/vitest";
import {
  type AgentConnection,
  type ChannelMessage,
  claimSlackJobs,
  clearSlackLiveReadWaiting,
  DatabaseError,
  findChannelAccess,
  findWorkspaceMember,
  listMessagesBefore,
  listMessagesChangedAfter,
  mapSlackPost,
  markFileReady,
  pauseSlackMethod,
  recordPiece,
  recordUploadId,
  sendMessage,
  settleSlackJob,
  slackLiveReadWaiting,
  startFileUpload,
  startSlackPosting,
} from "@zeke/db";
import {
  ageOAuthClientForTests,
  ageSlackJobsForTests,
  connectAgentForTests,
  endSlackChannelsReadPauseForTests,
  insertSecondSlackPostForTests,
  makeSlackEventsDueForTests,
  makeSlackJobsDueForTests,
  setSlackAccountTeamForTests,
  slackJobsForTests,
  slackTsOfMessageForTests,
} from "@zeke/db/testing";
import {
  ChannelList,
  ChannelMemberList,
  channelMembersPath,
  channelMessagesPath,
  ChannelSlackPeopleList,
  channelSlackPeoplePath,
  CustomEmojiAdded,
  CustomEmojiList,
  SlackEmojiImport,
  workspaceEmojiAddPath,
  workspaceEmojiImportPath,
  workspaceEmojiItemPath,
  workspaceEmojiPath,
  MessageChanges,
  MessagePage,
  MessageSent,
  messagesChangedAfterPath,
  messagePath,
  messageReactionPath,
  messageSlackRetryPath,
  localServerOrigin,
  SlackChannelLinked,
  SlackChannelsPage,
  SlackPeoplePage,
  slackAccountNeededRefusal,
  slackEventsPath,
  slackModeratorDeleteRefusals,
  SlackSyncRetried,
  slackTextTooLongMessage,
  workspaceChannelsPath,
  workspaceSlackChannelsPath,
  workspaceSlackLinkPath,
  workspaceSlackLinksPath,
  workspaceSlackPeoplePath,
} from "@zeke/shared";
import { emojiOfSlackName } from "@zeke/shared/slackText";
import { Context, Effect } from "effect";
import { answerMcp } from "../src/connectedAgents/agentMcpServer.ts";
import { DocRooms } from "../src/DocRooms.ts";
import { Docs } from "../src/Docs.ts";
import { LinkPreviews } from "../src/LinkPreviews.ts";
import { Messages } from "../src/Messages.ts";
import { makeSendAsAgent } from "../src/messageSending.ts";
import { Push } from "../src/Push.ts";
import { Rooms } from "../src/Rooms.ts";
import { RoutingNotes } from "../src/RoutingNotes.ts";
import { Slack } from "../src/Slack.ts";
import { Workspaces } from "../src/Workspaces.ts";
import { gifOf, imageAnswer, pngOf } from "./emojiImages.ts";
import {
  type FakeSlackMessage,
  fakeGrantedScopes,
  fakeSlackSetUp,
  signedEventRequest,
  slackEvents,
} from "./fakeSlack.ts";
import {
  connectUntilCode,
  connectWorkspace,
  finish,
  type SlackTeam,
  withSlackTeam,
} from "./slackTestTeam.ts";
import { makeMemoryFileStore } from "./memoryFileStore.ts";
import { mcpRequest, toolAnswerOf, toolCall } from "./testAgentCalls.ts";
import type { TestSession } from "./testBetterAuth.ts";
import { readJson } from "./testConnectedAgents.ts";
import { bearer, bodyText, expectJson, jsonRequest, onDatabase, timeout } from "./testRoutes.ts";

/**
 * The Slack bridge's sixth layer against the local Postgres and the local
 * stand-in for Slack: what members write in a channel synced with Slack
 * goes to Slack as them (posts, replies, edits, deletes, reactions), the
 * events Slack sends back for it are known for Zeke's own, and what fails
 * says so to its author with Try again. The tests hand the queued jobs and
 * events to the live queue's consumer themselves. People, channels and
 * texts are invented.
 */

const general = "C0000GEN01";
const boundary = "1700000000.000100";
const dana = "U0000DAN01";

/** A Slack `ts` of now, as Slack's clock would stamp an event of a call just made. */
const nowTs = (offsetSeconds = 0) => `${Math.floor(Date.now() / 1000) + offsetSeconds}.000500`;

interface Linked {
  readonly channelId: string;
}

/**
 * Ada (owner) connects the workspace and Linus (member) his own Slack;
 * Grace (admin) has none; Dana is only in Slack. The Slack channel general
 * is linked to Zeke's general.
 */
const linkGeneral = (team: SlackTeam, options: { readonly boundaryReadFails?: boolean } = {}) =>
  Effect.gen(function* () {
    const teamId = team.slack.teams.test.id;
    const { ada, linus } = team.slack.people;
    team.slack.addUser({ id: ada.id, teamId, realName: "Ada Lovelace" });
    team.slack.addUser({ id: linus.id, teamId, realName: "Linus Example" });
    team.slack.addUser({ id: dana, teamId, realName: "Dana Okafor" });
    team.slack.addChannel({
      id: general,
      teamId,
      name: "general",
      members: [ada.id, linus.id, dana],
      messages: [boundary],
    });
    yield* connectWorkspace(team, team.ada);
    const own = yield* connectUntilCode(team, team.linus, linus, undefined, { purpose: "own" });
    yield* finish(team, team.linus, own.finishCode);
    const page = yield* expectJson(
      yield* team.fetchSlack(workspaceSlackChannelsPath(team.workspaceId), {
        headers: bearer(team.ada.token),
      }),
      200,
      SlackChannelsPage,
    );
    const row = page.channels.find((channel) => channel.name === "general");
    const zeke = yield* expectJson(
      yield* team.fetchSlack(workspaceChannelsPath(team.workspaceId), {
        headers: bearer(team.ada.token),
      }),
      200,
      ChannelList,
    );
    const zekeGeneral = zeke.channels.find((channel) => channel.isGeneral);
    if (options.boundaryReadFails === true) {
      team.slack.rateLimitNext("conversations.history", 30);
    }
    const linked = yield* expectJson(
      yield* team.fetchSlack(
        workspaceSlackLinksPath(team.workspaceId),
        jsonRequest("POST", team.ada.token, {
          slackChannelId: row?.id ?? "",
          target: { kind: "existing", channelId: zekeGeneral?.id ?? "" },
        }),
      ),
      200,
      SlackChannelLinked,
    );
    team.recordedRooms.told.splice(0);
    return { channelId: linked.channelId } satisfies Linked;
  });

/** Sends Slack's signed events to the events address, then hands what was queued to the consumer. */
const deliverAndTake = (team: SlackTeam, ...bodies: ReadonlyArray<unknown>) =>
  Effect.gen(function* () {
    for (const body of bodies) {
      const request = yield* signedEventRequest(body);
      const response = yield* team.fetchSlack(slackEventsPath, request);
      assert.strictEqual(response.status, 200);
    }
    return yield* team.takeQueued();
  });

const message = (team: SlackTeam, fields: FakeSlackMessage) =>
  slackEvents.message(team.slack.teams.test.id, general, { type: "message", ...fields });

/** Sends a message through the route as `session`: answers the response. */
const send = (
  team: SlackTeam,
  linked: Linked,
  session: TestSession,
  text: string,
  reply: { readonly parentMessageId: string; readonly alsoInChannel?: boolean } | null = null,
) =>
  team.fetchSlack(
    channelMessagesPath(team.workspaceId, linked.channelId),
    jsonRequest("POST", session.token, {
      clientMessageId: crypto.randomUUID(),
      text,
      ...(reply === null ? {} : reply),
    }),
  );

const sent = (team: SlackTeam, linked: Linked, session: TestSession, text: string) =>
  Effect.gen(function* () {
    return (yield* expectJson(yield* send(team, linked, session, text), 200, MessageSent)).message;
  });

const accessOf = (team: SlackTeam, linked: Linked, session: TestSession) =>
  Effect.gen(function* () {
    const member = yield* findWorkspaceMember({
      workspaceId: team.workspaceId,
      userId: session.user.id,
    });
    return yield* findChannelAccess(member, linked.channelId);
  });

/** The channel's newest main-list messages as `session` reads them, oldest first. */
const mainList = (team: SlackTeam, linked: Linked, session: TestSession = team.linus) =>
  onDatabase(
    team.database,
    Effect.gen(function* () {
      const access = yield* accessOf(team, linked, session);
      return (yield* listMessagesBefore(access, { before: undefined, limit: 50 })).messages;
    }),
  );

/** The messages a list holds that were written (no history line). */
const written = (messages: ReadonlyArray<ChannelMessage>) =>
  messages.filter((entry) => entry.text !== "");

const jobs = (team: SlackTeam) => onDatabase(team.database, slackJobsForTests(team.workspaceId));

const slackTsOf = (team: SlackTeam, messageId: string) =>
  onDatabase(team.database, slackTsOfMessageForTests(messageId));

/** Slack's writes of one method, as Zeke made them. */
const writesOf = (team: SlackTeam, method: string) =>
  team.slack.written.filter((entry) => entry.method === method);

/** The pages link previews read, in order. */
const pagesRead: Array<string> = [];

/** The web of the link preview test: one page, its title Zeke's read. */
const newsPage: typeof globalThis.fetch = (input) => {
  const url = input instanceof Request ? input.url : input.toString();
  pagesRead.push(url);
  return Promise.resolve(
    url === "https://news.example.com/a"
      ? new Response(`<html><head><meta property="og:title" content="Zeke's read"></head></html>`, {
          headers: { "content-type": "text/html" },
        })
      : new Response(null, { status: 404 }),
  );
};

describe("link previews of a message written in Zeke and edited in Slack", () => {
  it.live(
    "keeps Zeke's own previews of the new text's links, read by the server, never Slack's unfurls",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* linkGeneral(team);
            const saved = yield* sent(team, linked, team.linus, "First words");
            yield* team.takeOutbound();
            const ts = (yield* slackTsOf(team, saved.id))?.slackTs ?? "";
            const text = "See <https://news.example.com/a>";
            // The live queue's handling of the edit never waits for the page:
            // its read is background work, held here until the edit is done.
            team.recordedRooms.background.hold = true;
            yield* deliverAndTake(
              team,
              slackEvents.messageChanged(
                team.slack.teams.test.id,
                general,
                {
                  user: team.slack.people.linus.id,
                  text,
                  ts,
                  attachments: [{ from_url: "https://news.example.com/a", title: "Slack's title" }],
                },
                nowTs(),
                { user: team.slack.people.linus.id, text: "First words", ts },
              ),
            );
            const [handled] = written(yield* mainList(team, linked));
            assert.strictEqual(handled?.text, "See https://news.example.com/a");
            assert.deepStrictEqual(pagesRead, []);
            team.recordedRooms.background.hold = false;
            const held = team.recordedRooms.background.held.splice(0);
            assert.isAbove(held.length, 0);
            yield* Effect.all(held, { discard: true });
            assert.deepStrictEqual(pagesRead, ["https://news.example.com/a"]);
            const [edited] = written(yield* mainList(team, linked));
            assert.deepStrictEqual(
              edited?.linkPreviews.map((preview) => [preview.source, preview.title]),
              [["page", "Zeke's read"]],
            );

            // Slack's later change of its unfurl alone leaves Zeke's preview.
            yield* deliverAndTake(
              team,
              slackEvents.messageChanged(
                team.slack.teams.test.id,
                general,
                {
                  user: team.slack.people.linus.id,
                  text,
                  ts,
                  attachments: [{ from_url: "https://news.example.com/a", title: "Another" }],
                },
                nowTs(1),
                { user: team.slack.people.linus.id, text, ts },
              ),
            );
            const [after] = written(yield* mainList(team, linked));
            assert.strictEqual(after?.change, edited?.change);
            assert.strictEqual(after?.linkPreviews[0]?.title, "Zeke's read");
          }),
        fakeSlackSetUp,
        { pagesFetch: newsPage },
      ),
    timeout,
  );
});

describe("what members write in a channel synced with Slack", () => {
  it.live(
    "a message goes to Slack as its author, its text as mrkdwn; Slack's event of it adds nothing",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const saved = yield* sent(team, linked, team.linus, "Renewal is *done* & signed <3");
          assert.strictEqual(team.outbound.length, 1);
          yield* team.takeOutbound();
          const [post] = writesOf(team, "chat.postMessage");
          assert.strictEqual(post?.userId, team.slack.people.linus.id);
          assert.strictEqual(post?.form["text"], "Renewal is *done* &amp; signed &lt;3");
          assert.strictEqual(post?.form["parse"], "none");
          assert.strictEqual(post?.form["link_names"], "false");
          const mapped = yield* slackTsOf(team, saved.id);
          assert.strictEqual(mapped?.origin, "zeke");
          const [job] = yield* jobs(team);
          assert.strictEqual(job?.state, "done");
          assert.isNull(job?.sentText ?? null);
          // Slack sends the post back as Linus's message: nothing new in Zeke.
          yield* deliverAndTake(
            team,
            message(team, {
              user: team.slack.people.linus.id,
              text: post?.form["text"] ?? "",
              ts: mapped?.slackTs ?? "",
            }),
          );
          const shown = written(yield* mainList(team, linked));
          assert.deepStrictEqual(
            shown.map((entry) => entry.text),
            ["Renewal is *done* & signed <3"],
          );
          assert.isFalse(shown[0]?.slackNotSent ?? true);
          // A message that came from Slack is never posted back.
          yield* deliverAndTake(
            team,
            message(team, { user: dana, text: "From Dana", ts: nowTs() }),
          );
          assert.strictEqual(team.outbound.length, 0);
          assert.strictEqual((yield* jobs(team)).length, 1);
          // The logs say what happened in fixed sentences: no text, name or id.
          const logs = team.logLines.join("\n");
          for (const secret of ["Renewal", "Dana", team.slack.people.linus.id, saved.id, general]) {
            assert.notInclude(logs, secret);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "without their own Slack account nobody writes there, and a text past Slack's limit is refused",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const refused = yield* send(team, linked, team.grace, "Hello from Grace");
          assert.strictEqual(refused.status, 403);
          const refusedBody = yield* bodyText(refused);
          assert.include(refusedBody, '"_tag":"SlackAccountNeeded"');
          assert.include(refusedBody, slackAccountNeededRefusal);
          const long = yield* send(team, linked, team.linus, "a".repeat(4001));
          assert.strictEqual(long.status, 400);
          const longBody = yield* bodyText(long);
          assert.include(longBody, '"_tag":"SlackTextTooLong"');
          assert.include(longBody, slackTextTooLongMessage);
          assert.strictEqual((yield* jobs(team)).length, 0);
          // Reacting is refused the same way.
          const saved = yield* sent(team, linked, team.linus, "React to this");
          const reaction = yield* team.fetchSlack(
            messageReactionPath(team.workspaceId, linked.channelId, saved.id, "👍"),
            jsonRequest("PUT", team.grace.token, {}),
          );
          assert.strictEqual(reaction.status, 403);
          assert.include(yield* bodyText(reaction), slackAccountNeededRefusal);
        }),
      ),
    timeout,
  );

  it.live(
    "mentions: a member matched to a Slack person is Slack's mention, anyone else a plain name, and a typed token stays text",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          // Ada's Slack person is read from Slack and matched to her account.
          yield* deliverAndTake(
            team,
            message(team, { user: team.slack.people.ada.id, text: "Hi", ts: nowTs(-5) }),
          );
          yield* sent(
            team,
            linked,
            team.linus,
            `<@${team.ada.user.id}> and <@${team.grace.user.id}>, see \\<!channel> and <!here>`,
          );
          yield* team.takeOutbound();
          const [post] = writesOf(team, "chat.postMessage");
          assert.strictEqual(
            post?.form["text"],
            `<@${team.slack.people.ada.id}> and @${team.grace.user.name}, see &lt;!channel&gt; and <!here>`,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "a reply goes under its parent's Slack ts, also to the channel when asked; a reply waits for its parent's post",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const parent = yield* sent(team, linked, team.linus, "Thread start");
          const reply = yield* expectJson(
            yield* send(team, linked, team.linus, "A reply", {
              parentMessageId: parent.id,
              alsoInChannel: true,
            }),
            200,
            MessageSent,
          );
          // Both jobs in one batch: the reply waits for its parent's post.
          yield* team.takeOutbound(3);
          const posts = writesOf(team, "chat.postMessage");
          assert.strictEqual(posts.length, 2);
          const parentTs = (yield* slackTsOf(team, parent.id))?.slackTs;
          assert.isDefined(parentTs);
          assert.strictEqual(posts[1]?.form["thread_ts"], parentTs);
          assert.strictEqual(posts[1]?.form["reply_broadcast"], "true");
          assert.isNotNull(yield* slackTsOf(team, reply.message.id));
        }),
      ),
    timeout,
  );

  it.live(
    "an edit and a delete go to Slack as their author, and Slack's events of them change nothing more",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const saved = yield* sent(team, linked, team.linus, "First words");
          yield* team.takeOutbound();
          const ts = (yield* slackTsOf(team, saved.id))?.slackTs ?? "";
          const edited = yield* team.fetchSlack(
            messagePath(team.workspaceId, linked.channelId, saved.id),
            jsonRequest("PATCH", team.linus.token, { text: "Better words" }),
          );
          assert.strictEqual(edited.status, 200);
          yield* team.takeOutbound();
          const [update] = writesOf(team, "chat.update");
          assert.strictEqual(update?.userId, team.slack.people.linus.id);
          assert.strictEqual(update?.form["ts"], ts);
          assert.strictEqual(update?.form["text"], "Better words");
          const before = written(yield* mainList(team, linked));
          // Slack's event of that edit, now: no second edit in Zeke.
          yield* deliverAndTake(
            team,
            slackEvents.messageChanged(
              team.slack.teams.test.id,
              general,
              { user: team.slack.people.linus.id, text: "Better words", ts },
              nowTs(),
              { user: team.slack.people.linus.id, text: "First words", ts },
            ),
          );
          const after = written(yield* mainList(team, linked));
          assert.strictEqual(after[0]?.text, "Better words");
          assert.strictEqual(after[0]?.change, before[0]?.change);
          const deleted = yield* team.fetchSlack(
            messagePath(team.workspaceId, linked.channelId, saved.id),
            jsonRequest("DELETE", team.linus.token, {}),
          );
          assert.strictEqual(deleted.status, 200);
          yield* team.takeOutbound();
          assert.strictEqual(writesOf(team, "chat.delete")[0]?.form["ts"], ts);
          yield* deliverAndTake(
            team,
            slackEvents.messageDeleted(team.slack.teams.test.id, general, ts, nowTs()),
          );
          assert.strictEqual(written(yield* mainList(team, linked)).length, 0);
          assert.deepStrictEqual(
            (yield* jobs(team)).map((job) => [job.kind, job.state]),
            [
              ["post", "done"],
              ["edit", "done"],
              ["delete", "done"],
            ],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "what an agent sends goes to Slack as the person, named below the text; an edit keeps the line, and Slack's edits never bring it into Zeke",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const post = (text: string) =>
            team.fetchSlack(
              channelMessagesPath(team.workspaceId, linked.channelId),
              jsonRequest("POST", team.linus.token, {
                clientMessageId: crypto.randomUUID(),
                text,
                sentByAgent: "Claude Code",
              }),
            );
          const line = "\nSent by Claude Code, from Zeke";
          const plan = `https://work.zeke.so/workspaces/${team.workspaceId}/docs/${crypto.randomUUID()}`;
          const saved = (yield* expectJson(
            yield* post(`See [the plan](${plan})`),
            200,
            MessageSent,
          )).message;
          yield* team.takeOutbound();
          const [posted] = writesOf(team, "chat.postMessage");
          assert.strictEqual(posted?.userId, team.slack.people.linus.id);
          assert.strictEqual(posted?.form["text"], `See <${plan}|the plan>${line}`);
          const ts = (yield* slackTsOf(team, saved.id))?.slackTs ?? "";
          const edit = (text: string) =>
            team.fetchSlack(
              messagePath(team.workspaceId, linked.channelId, saved.id),
              jsonRequest("PATCH", team.linus.token, { text }),
            );
          assert.strictEqual((yield* edit("Better words")).status, 200);
          yield* team.takeOutbound();
          assert.strictEqual(writesOf(team, "chat.update")[0]?.form["text"], `Better words${line}`);

          const changedInSlack = (text: string, seconds: number) =>
            deliverAndTake(
              team,
              slackEvents.messageChanged(
                team.slack.teams.test.id,
                general,
                { user: team.slack.people.linus.id, text, ts },
                nowTs(seconds),
                { user: team.slack.people.linus.id, text: "before", ts },
              ),
            );
          // Slack's event of that edit is no edit; one made in Slack leaves the line there.
          const before = written(yield* mainList(team, linked));
          yield* changedInSlack(`Better words${line}`, 0);
          assert.strictEqual(written(yield* mainList(team, linked))[0]?.change, before[0]?.change);
          // Later than Slack's echo of Zeke's own edit may come.
          yield* changedInSlack(`Slack's words${line}`, 60);
          const [after] = written(yield* mainList(team, linked));
          assert.deepInclude(after, { text: "Slack's words", sentByAgent: "Claude Code" });
          // Leaving only the line would empty the message: nothing changes, as for any emptied text.
          yield* changedInSlack(line.trim(), 120);
          assert.strictEqual(written(yield* mainList(team, linked))[0]?.text, "Slack's words");

          // The line counts to Slack's 4,000, at a send and at an edit.
          const fits = 4000 - line.length;
          const refused = yield* post("a".repeat(fits + 1));
          assert.strictEqual(refused.status, 400);
          assert.include(yield* bodyText(refused), '"_tag":"SlackTextTooLong"');
          const longEdit = yield* edit("a".repeat(fits + 1));
          assert.strictEqual(longEdit.status, 400);
          assert.include(yield* bodyText(longEdit), '"_tag":"SlackTextTooLong"');
          assert.strictEqual((yield* post("a".repeat(fits))).status, 200);
          yield* team.takeOutbound();
          assert.strictEqual(writesOf(team, "chat.postMessage")[1]?.form["text"]?.length, 4000);
        }),
      ),
    timeout,
  );

  it.live(
    "what a connected agent sends goes to Slack the same way, and it hears what Slack won't take",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const connect = (session: TestSession) =>
            onDatabase(
              team.database,
              Effect.gen(function* () {
                const clientId = `app-${crypto.randomUUID()}`;
                yield* ageOAuthClientForTests(clientId, 0);
                return yield* connectAgentForTests({
                  userId: session.user.id,
                  clientId,
                  choice: { workspaces: [team.workspaceId], canSend: true, canEdit: false },
                });
              }),
            );
          const sendAsAgent = makeSendAsAgent(
            Context.make(Messages, Messages.fromDatabase(team.database)).pipe(
              Context.add(Rooms, team.rooms),
              Context.add(Push, Push.none),
              Context.add(Slack, team.slackService),
              Context.add(LinkPreviews, LinkPreviews.none),
              Context.add(RoutingNotes, RoutingNotes.fromDatabase(team.database)),
              Context.add(
                Workspaces,
                Workspaces.fromDatabase(team.database, makeMemoryFileStore().store),
              ),
            ),
          );
          const sendFrom = (connection: AgentConnection, text: string) =>
            Effect.gen(function* () {
              const answer = yield* answerMcp({
                connection,
                database: team.database,
                origin: localServerOrigin,
                readSnapshot: () => Effect.succeed(null),
                sending: { allowsSend: () => Effect.succeed(true), sendAsAgent },
                services: Context.make(Docs, Docs.unavailable).pipe(
                  Context.add(DocRooms, DocRooms.none),
                  Context.add(Rooms, team.rooms),
                ),
                request: mcpRequest(),
                body: toolCall("send_message", {
                  workspace: team.workspaceId,
                  channel: linked.channelId,
                  text,
                }),
              });
              return answer === "ended"
                ? assert.fail("The connection is live.")
                : toolAnswerOf((yield* readJson(answer))["result"]);
            });
          const linus = yield* connect(team.linus);
          const answer = yield* sendFrom(linus, "The plan is **ready**");
          assert.deepInclude(answer.data["to"], { alsoInSlack: true });
          yield* team.takeOutbound();
          const [posted] = writesOf(team, "chat.postMessage");
          assert.strictEqual(posted?.userId, team.slack.people.linus.id);
          assert.strictEqual(
            posted?.form["text"],
            "The plan is *ready*\nSent by Unverified app, from Zeke",
          );
          const long = yield* sendFrom(linus, "a".repeat(4000));
          assert.include(long.text, `Not sent. ${slackTextTooLongMessage}`);
          const grace = yield* sendFrom(yield* connect(team.grace), "Hello");
          assert.include(grace.text, "connect their Slack");
          assert.lengthOf(team.outbound, 0);
        }),
      ),
    timeout,
  );

  it.live(
    "an agent's name notifies nobody in Slack, and comes off again however Slack's text changes it",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          /** Posts one an agent sent, then changes its text in Slack: what Zeke shows. */
          const changed = (sentByAgent: string, lineSent: string, lineBack: string) =>
            Effect.gen(function* () {
              const saved = (yield* expectJson(
                yield* team.fetchSlack(
                  channelMessagesPath(team.workspaceId, linked.channelId),
                  jsonRequest("POST", team.linus.token, {
                    clientMessageId: crypto.randomUUID(),
                    text: "First words",
                    sentByAgent,
                  }),
                ),
                200,
                MessageSent,
              )).message;
              yield* team.takeOutbound();
              assert.strictEqual(
                writesOf(team, "chat.postMessage").at(-1)?.form["text"],
                `First words\n${lineSent}`,
              );
              const ts = (yield* slackTsOf(team, saved.id))?.slackTs ?? "";
              const user = team.slack.people.linus.id;
              yield* deliverAndTake(
                team,
                slackEvents.messageChanged(
                  team.slack.teams.test.id,
                  general,
                  { user, text: `Changed in Slack\n${lineBack}`, ts },
                  nowTs(60),
                  { user, text: "before", ts },
                ),
              );
              const shown = written(yield* mainList(team, linked)).find(
                ({ id }) => id === saved.id,
              );
              assert.deepInclude(shown, { text: "Changed in Slack", sentByAgent });
              assert.isNull(shown?.mentions ?? null);
            });
          const line = "Sent by A &lt;b&gt; \\ `c` :smile: \uff20here, from Zeke";
          yield* changed("A <b> \\ `c` :smile: @here", line, line);
          // As it is written in Zeke, the name mentions nobody here either.
          yield* changed(
            "Run @here",
            "Sent by Run \uff20here, from Zeke",
            "Sent by Run @here, from Zeke",
          );
        }),
      ),
    timeout,
  );

  it.live(
    "reactions go to Slack as the person, and Slack's events of them, in any order, never count twice or flicker",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          // A message from Slack takes a member's reaction too.
          yield* deliverAndTake(
            team,
            message(team, { user: dana, text: "Ship it?", ts: nowTs(-10) }),
          );
          const [saved] = written(yield* mainList(team, linked));
          const ts = (yield* slackTsOf(team, saved?.id ?? ""))?.slackTs ?? "";
          const press = (method: "PUT" | "DELETE") =>
            team.fetchSlack(
              messageReactionPath(team.workspaceId, linked.channelId, saved?.id ?? "", "👀"),
              jsonRequest(method, team.linus.token, {}),
            );
          // Pressed in a burst, the jobs each set what Zeke holds when they
          // run: one add, then Slack already has it.
          assert.strictEqual((yield* press("PUT")).status, 200);
          assert.strictEqual((yield* press("DELETE")).status, 200);
          assert.strictEqual((yield* press("PUT")).status, 200);
          yield* team.takeOutbound(3);
          const reactionWrites = () =>
            team.slack.written
              .filter((entry) => entry.method.startsWith("reactions."))
              .map((entry) => entry.method);
          assert.deepStrictEqual(reactionWrites(), [
            "reactions.add",
            "reactions.add",
            "reactions.add",
          ]);
          assert.isTrue((yield* jobs(team)).every((job) => job.state === "done"));
          // Pressed one at a time, each goes as it was.
          assert.strictEqual((yield* press("DELETE")).status, 200);
          yield* team.takeOutbound();
          assert.strictEqual((yield* press("PUT")).status, 200);
          yield* team.takeOutbound();
          assert.deepStrictEqual(reactionWrites().slice(3), ["reactions.remove", "reactions.add"]);
          const echo = (type: "reaction_added" | "reaction_removed") =>
            slackEvents.reaction(team.slack.teams.test.id, {
              type,
              user: team.slack.people.linus.id,
              reaction: "eyes",
              channel: general,
              ts,
              eventTs: nowTs(),
            });
          yield* deliverAndTake(team, echo("reaction_added"));
          yield* deliverAndTake(team, echo("reaction_removed"));
          const midway = written(yield* mainList(team, linked));
          assert.deepStrictEqual(
            midway[0]?.reactions.map((reaction) => [reaction.emoji, reaction.count]),
            [[emojiOfSlackName("eyes"), 1]],
          );
          yield* deliverAndTake(team, echo("reaction_added"));
          const after = written(yield* mainList(team, linked));
          assert.deepStrictEqual(
            after[0]?.reactions.map((reaction) => [reaction.emoji, reaction.count]),
            [[emojiOfSlackName("eyes"), 1]],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "a custom emoji imported from Slack reacts in Slack by its name; a Zeke-only one stays in Zeke",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          team.slack.grantScopes(`${fakeGrantedScopes},emoji:read`);
          const linked = yield* linkGeneral(team);
          const parrot = "https://emoji.slack-edge.com/T0000TEST1/partyparrot/1.gif";
          team.slack.setEmoji({ partyparrot: parrot });
          team.slack.addPicture(parrot, () => imageAnswer(gifOf(32, 32, 2), "image/gif"));
          yield* expectJson(
            yield* team.fetchSlack(
              workspaceEmojiImportPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, {}),
            ),
            200,
            SlackEmojiImport,
          );
          yield* team.takeEmojiImport();
          // Linus adds one of Zeke's own.
          yield* expectJson(
            yield* team.fetchSlack(workspaceEmojiAddPath(team.workspaceId, "fern"), {
              method: "POST",
              headers: { ...bearer(team.linus.token), "content-type": "application/octet-stream" },
              body: new Blob([pngOf(32, 32).slice()]),
            }),
            200,
            CustomEmojiAdded,
          );
          yield* deliverAndTake(
            team,
            message(team, { user: dana, text: "Ship it?", ts: nowTs(-10) }),
          );
          const [saved] = written(yield* mainList(team, linked));
          const press = (emoji: string, session: TestSession = team.linus) =>
            team.fetchSlack(
              messageReactionPath(team.workspaceId, linked.channelId, saved?.id ?? "", emoji),
              jsonRequest("PUT", session.token, {}),
            );
          assert.strictEqual((yield* press(":partyparrot:")).status, 200);
          assert.strictEqual((yield* press(":fern:")).status, 200);
          yield* team.takeOutbound();
          assert.deepStrictEqual(
            writesOf(team, "reactions.add").map((entry) => entry.form.name),
            ["partyparrot"],
          );
          // Grace has no Slack account: a Zeke-only emoji needs none.
          assert.strictEqual((yield* press(":fern:", team.grace)).status, 200);
          const reactions = written(yield* mainList(team, linked))[0]?.reactions ?? [];
          assert.deepStrictEqual(
            reactions.map((reaction) => [reaction.emoji, reaction.count]),
            [
              [":partyparrot:", 1],
              [":fern:", 2],
            ],
          );
          // Slack's reaction of a custom emoji comes back by its name and counts with Zeke's.
          yield* deliverAndTake(
            team,
            slackEvents.reaction(team.slack.teams.test.id, {
              type: "reaction_added",
              user: dana,
              reaction: "partyparrot",
              channel: general,
              ts: (yield* slackTsOf(team, saved?.id ?? ""))?.slackTs ?? "",
            }),
          );
          const after = written(yield* mainList(team, linked))[0]?.reactions ?? [];
          assert.deepStrictEqual(
            after.map((reaction) => [reaction.emoji, reaction.count]),
            [
              [":partyparrot:", 2],
              [":fern:", 2],
            ],
          );
          // Removed in Zeke, the emoji is still Slack's: taking the reaction
          // back takes it back there too.
          const listed = yield* expectJson(
            yield* team.fetchSlack(workspaceEmojiPath(team.workspaceId), {
              headers: bearer(team.ada.token),
            }),
            200,
            CustomEmojiList,
          );
          const parrotId = listed.emoji.find((emoji) => emoji.name === "partyparrot")?.id ?? "";
          const removed = yield* team.fetchSlack(
            workspaceEmojiItemPath(team.workspaceId, parrotId),
            {
              method: "DELETE",
              headers: { ...bearer(team.ada.token), "content-type": "application/json" },
            },
          );
          assert.strictEqual(removed.status, 200);
          const takeBack = yield* team.fetchSlack(
            messageReactionPath(
              team.workspaceId,
              linked.channelId,
              saved?.id ?? "",
              ":partyparrot:",
            ),
            jsonRequest("DELETE", team.linus.token, {}),
          );
          assert.strictEqual(takeBack.status, 200);
          yield* team.takeOutbound();
          assert.deepStrictEqual(
            writesOf(team, "reactions.remove").map((entry) => entry.form.name),
            ["partyparrot"],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "a post whose answer was lost is taken from Slack's event of it, or found in Slack, never posted twice",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          // The event of it arrives: adopted.
          team.slack.loseAnswerNext("chat.postMessage");
          const first = yield* sent(team, linked, team.linus, "Lost answer one");
          yield* team.takeOutbound();
          assert.strictEqual((yield* jobs(team))[0]?.state, "unknown");
          const [posted] = team.slack
            .messagesIn(general)
            .filter((entry) => entry["text"] === "Lost answer one");
          yield* deliverAndTake(
            team,
            message(team, {
              user: team.slack.people.linus.id,
              text: "Lost answer one",
              ts: posted?.ts ?? "",
            }),
          );
          assert.strictEqual((yield* slackTsOf(team, first.id))?.slackTs, posted?.ts);
          assert.strictEqual((yield* jobs(team))[0]?.state, "done");
          // No event: the next try finds it in Slack.
          team.slack.loseAnswerNext("chat.postMessage");
          const second = yield* sent(team, linked, team.linus, "Lost answer two");
          yield* team.takeOutbound();
          yield* onDatabase(team.database, makeSlackJobsDueForTests(team.workspaceId));
          team.outbound.push(...(yield* jobs(team)).map((job) => job.id));
          yield* team.takeOutbound();
          assert.isNotNull(yield* slackTsOf(team, second.id));
          assert.strictEqual(writesOf(team, "chat.postMessage").length, 2);
          assert.deepStrictEqual(
            written(yield* mainList(team, linked)).map((entry) => entry.text),
            ["Lost answer one", "Lost answer two"],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "Slack's event of another message of the author while their post is out waits for its answer, then is their own",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const typedInSlack = nowTs(1);
          const deferred: Array<{
            readonly rowId: string;
            readonly retryInSeconds: number | null;
          }> = [];
          team.slack.afterCall("chat.postMessage", 1, () =>
            Effect.runPromise(
              deliverAndTake(
                team,
                message(team, {
                  user: team.slack.people.linus.id,
                  text: "Typed in Slack",
                  ts: typedInSlack,
                }),
              ).pipe(
                Effect.map((results) => void deferred.push(...results)),
                Effect.scoped,
              ),
            ),
          );
          yield* sent(team, linked, team.linus, "Written in Zeke");
          yield* team.takeOutbound();
          // It waited for the post's answer, a few seconds.
          assert.strictEqual(deferred.length, 1);
          assert.strictEqual(deferred[0]?.retryInSeconds, 5);
          yield* onDatabase(team.database, makeSlackEventsDueForTests(team.workspaceId));
          team.queued.push(deferred[0]?.rowId ?? "");
          yield* team.takeQueued();
          assert.deepStrictEqual(
            written(yield* mainList(team, linked)).map((entry) => entry.text),
            ["Written in Zeke", "Typed in Slack"],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "a failure says so to its author with Try again, which sends it once Slack takes it; a rate limit only waits",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          team.slack.rateLimitNext("chat.postMessage", 30);
          const saved = yield* sent(team, linked, team.linus, "Not yet");
          yield* team.takeOutbound();
          const [waiting] = yield* jobs(team);
          assert.strictEqual(waiting?.state, "queued");
          assert.strictEqual(waiting?.attempts, 0);
          // Linus left the Slack channel meanwhile: Slack refuses the post.
          team.slack.changeChannel(general, { members: [team.slack.people.ada.id, dana] });
          yield* onDatabase(team.database, makeSlackJobsDueForTests(team.workspaceId));
          team.outbound.push(waiting?.id ?? "");
          yield* team.takeOutbound();
          const [failed] = yield* jobs(team);
          assert.strictEqual(failed?.state, "failed");
          assert.strictEqual(failed?.failure, "not-in-channel");
          const shown = written(yield* mainList(team, linked));
          assert.isTrue(shown[0]?.slackNotSent);
          // Through the route, as the app reads it: Linus's page says so, Ada's not.
          const pageAs = (session: TestSession) =>
            Effect.gen(function* () {
              return yield* expectJson(
                yield* team.fetchSlack(channelMessagesPath(team.workspaceId, linked.channelId), {
                  headers: bearer(session.token),
                }),
                200,
                MessagePage,
              );
            });
          const linusPage = yield* pageAs(team.linus);
          assert.isTrue(linusPage.messages.find((entry) => entry.id === saved.id)?.slackNotSent);
          const adaPage = yield* pageAs(team.ada);
          assert.isUndefined(adaPage.messages.find((entry) => entry.id === saved.id)?.slackNotSent);
          // The channel list says the channel is synced.
          const listed = yield* expectJson(
            yield* team.fetchSlack(workspaceChannelsPath(team.workspaceId), {
              headers: bearer(team.linus.token),
            }),
            200,
            ChannelList,
          );
          assert.isTrue(listed.channels.find((entry) => entry.isGeneral)?.slack?.synced);
          // Only Linus sees it as his own.
          assert.isFalse(written(yield* mainList(team, linked, team.ada))[0]?.slackNotSent);
          assert.isTrue(
            team.recordedRooms.told.some((entry) => entry.command.kind === "MessagesChanged"),
          );
          team.slack.changeChannel(general, {
            members: [team.slack.people.ada.id, team.slack.people.linus.id, dana],
          });
          const retried = yield* expectJson(
            yield* team.fetchSlack(
              messageSlackRetryPath(team.workspaceId, linked.channelId, saved.id),
              jsonRequest("POST", team.linus.token, {}),
            ),
            200,
            SlackSyncRetried,
          );
          assert.strictEqual(retried.queued, 1);
          yield* team.takeOutbound();
          assert.isFalse(written(yield* mainList(team, linked))[0]?.slackNotSent);
          assert.isNotNull(yield* slackTsOf(team, saved.id));
        }),
      ),
    timeout,
  );

  it.live(
    "a token Slack says is dead disconnects its account, and the job fails as needing the account",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          yield* sent(team, linked, team.linus, "Before my token died");
          team.slack.revokePerson(team.slack.people.linus.id);
          yield* team.takeOutbound();
          const [job] = yield* jobs(team);
          assert.strictEqual(job?.failure, "account");
          const refused = yield* send(team, linked, team.linus, "After");
          assert.strictEqual(refused.status, 403);
        }),
      ),
    timeout,
  );

  it.live(
    "a message from Slack: its own Slack author edits it there from Zeke; a moderator's delete Slack refuses is refused",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const ts = nowTs(-20);
          yield* deliverAndTake(
            team,
            message(team, { user: team.slack.people.ada.id, text: "Mine", ts }),
          );
          team.slack.addMessage(general, {
            type: "message",
            user: team.slack.people.ada.id,
            text: "Mine",
            ts,
          });
          const [fromSlack] = written(yield* mainList(team, linked));
          const edited = yield* team.fetchSlack(
            messagePath(team.workspaceId, linked.channelId, fromSlack?.id ?? ""),
            jsonRequest("PATCH", team.ada.token, { text: "Mine, edited in Zeke" }),
          );
          assert.strictEqual(edited.status, 200);
          yield* team.takeOutbound();
          const [update] = writesOf(team, "chat.update");
          assert.strictEqual(update?.userId, team.slack.people.ada.id);
          assert.strictEqual(update?.form["ts"], ts);
          const linusMessage = yield* sent(team, linked, team.linus, "Linus's own");
          yield* team.takeOutbound();
          // Slack lets Ada's token delete only her own: refused, left everywhere.
          const moderator = yield* team.fetchSlack(
            messagePath(team.workspaceId, linked.channelId, linusMessage.id),
            jsonRequest("DELETE", team.ada.token, {}),
          );
          assert.strictEqual(moderator.status, 403);
          assert.include(yield* bodyText(moderator), slackModeratorDeleteRefusals.refused);
        }),
      ),
    timeout,
  );

  it.live(
    "someone only in Slack named in a message from Slack: a Slack chip that counts for nobody, kept by its author's edit, Slack's mention again in Slack; an unknown id names nobody",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const ts = nowTs(-20);
          yield* deliverAndTake(
            team,
            message(team, { user: team.slack.people.ada.id, text: `Ask <@${dana}>`, ts }),
          );
          team.slack.addMessage(general, {
            type: "message",
            user: team.slack.people.ada.id,
            text: `Ask <@${dana}>`,
            ts,
          });
          const people = yield* expectJson(
            yield* team.fetchSlack(workspaceSlackPeoplePath(team.workspaceId), {
              headers: bearer(team.ada.token),
            }),
            200,
            SlackPeoplePage,
          );
          const danaId = people.people.find((person) => person.name === "Dana Okafor")?.id ?? "";
          assert.match(danaId, /^[0-9a-f-]{36}$/);
          const [fromSlack] = written(yield* mainList(team, linked));
          assert.strictEqual(fromSlack?.text, `Ask <@${danaId}>`);
          assert.deepStrictEqual(fromSlack?.mentions, {
            people: [{ userId: danaId, name: "Dana Okafor", slack: true }],
            channel: false,
            here: false,
          });
          // It counts for nobody: no reader is mentioned, no notice names anyone.
          for (const session of [team.ada, team.linus, team.grace]) {
            const [asReader] = written(yield* mainList(team, linked, session));
            assert.isFalse(asReader?.mentionsReader);
          }
          const notices = team.recordedRooms.told
            .map((entry) => entry.command)
            .filter((command) => command.kind === "ChannelMessage");
          assert.deepStrictEqual(
            notices.map((command) =>
              command.kind === "ChannelMessage" ? command.sent?.mentions : undefined,
            ),
            [null],
          );

          // On the wire: `slack` only by position; by sequence the shape it always had.
          const bySequence = yield* expectJson(
            yield* team.fetchSlack(channelMessagesPath(team.workspaceId, linked.channelId), {
              headers: bearer(team.linus.token),
            }),
            200,
            MessagePage,
          );
          const byPosition = yield* expectJson(
            yield* team.fetchSlack(
              `${channelMessagesPath(team.workspaceId, linked.channelId)}?positions=1`,
              { headers: bearer(team.linus.token) },
            ),
            200,
            MessagePage,
          );
          const peopleOf = (page: MessagePage) =>
            page.messages.find((entry) => entry.id === fromSlack?.id)?.mentions?.people;
          assert.deepStrictEqual(peopleOf(bySequence), [{ userId: danaId, name: "Dana Okafor" }]);
          assert.deepStrictEqual(peopleOf(byPosition), [
            { userId: danaId, name: "Dana Okafor", slack: true },
          ]);

          // Its Slack author edits it in Zeke: the chip stays, and Slack gets its own mention.
          const edited = yield* team.fetchSlack(
            messagePath(team.workspaceId, linked.channelId, fromSlack?.id ?? ""),
            jsonRequest("PATCH", team.ada.token, { text: `Ask <@${danaId}> today` }),
          );
          assert.strictEqual(edited.status, 200);
          yield* team.takeOutbound();
          const [update] = writesOf(team, "chat.update");
          assert.strictEqual(update?.form["text"], `Ask <@${dana}> today`);
          const [after] = written(yield* mainList(team, linked));
          assert.deepStrictEqual(after?.mentions?.people, [
            { userId: danaId, name: "Dana Okafor", slack: true },
          ]);

          // A reply's excerpt of it names Dana by name: the window reads an
          // excerpt with the people at hand only.
          const replied = yield* expectJson(
            yield* send(team, linked, team.linus, "On it", {
              parentMessageId: fromSlack?.id ?? "",
              alsoInChannel: true,
            }),
            200,
            MessageSent,
          );
          const shownReply = written(yield* mainList(team, linked)).find(
            (entry) => entry.id === replied.message.id,
          );
          assert.strictEqual(shownReply?.reply?.parentExcerpt, "Ask @Dana Okafor today");

          // Mentioning Dana from Zeke in a linked channel resolves her and
          // pings her real Slack user id; an unknown UUID still names nobody
          // and never leaks a Zeke id to Slack.
          const fromZeke = yield* sent(team, linked, team.linus, `Hi <@${danaId}>`);
          assert.deepStrictEqual(fromZeke.mentions, {
            people: [{ userId: danaId, name: "Dana Okafor" }],
            channel: false,
            here: false,
          });
          const unknownId = crypto.randomUUID();
          const unknown = yield* sent(team, linked, team.linus, `Hi <@${unknownId}>`);
          assert.isNull(unknown.mentions);
          // Linus's posts go in order: his reply, Dana's mention, then the unknown id.
          yield* team.takeOutbound(4);
          const posts = writesOf(team, "chat.postMessage").map((post) => post.form["text"]);
          assert.include(posts, `Hi <@${dana}>`);
          assert.include(posts, "Hi @someone");
          assert.isFalse(
            posts.some(
              (text) => text?.includes(danaId) === true || text?.includes(unknownId) === true,
            ),
          );
        }),
      ),
    timeout,
  );

  it.live(
    "a job whose link was turned off posts nothing and tells its author why, and the channel is Zeke's alone again",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          yield* sent(team, linked, team.linus, "Queued, then unlinked");
          const page = yield* expectJson(
            yield* team.fetchSlack(workspaceSlackChannelsPath(team.workspaceId), {
              headers: bearer(team.ada.token),
            }),
            200,
            SlackChannelsPage,
          );
          const linkId = page.channels.find((channel) => channel.name === "general")?.link?.id;
          const unlinked = yield* team.fetchSlack(
            workspaceSlackLinkPath(team.workspaceId, linkId ?? ""),
            jsonRequest("DELETE", team.ada.token, {}),
          );
          assert.strictEqual(unlinked.status, 200);
          yield* team.takeOutbound();
          // Not sent, and its author is told why.
          const [job] = yield* jobs(team);
          assert.strictEqual(job?.state, "failed");
          assert.strictEqual(job?.failure, "link-off");
          assert.strictEqual(writesOf(team, "chat.postMessage").length, 0);
          const shown = written(yield* mainList(team, linked))[0];
          assert.isTrue(shown?.slackNotSent);
          assert.strictEqual(shown?.slackNotSentReason, "link-off");
          // Not synced any more: anyone writes in Zeke alone, and nothing goes to Slack.
          assert.strictEqual((yield* send(team, linked, team.grace, "Zeke only")).status, 200);
          assert.strictEqual(team.outbound.length, 0);
        }),
      ),
    timeout,
  );

  it.live(
    "nothing goes to Slack while the link's boundary is not read, so the history copy never takes a post",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team, { boundaryReadFails: true });
          yield* sent(team, linked, team.linus, "Before the boundary");
          const [result] = yield* team.takeOutbound();
          assert.strictEqual(result?.retryInSeconds, 10);
          assert.strictEqual(writesOf(team, "chat.postMessage").length, 0);
          assert.deepStrictEqual(
            (yield* jobs(team)).map((job) => [job.state, job.attempts]),
            [["queued", 0]],
          );
          // The hourly sweep reads the boundary; then the post goes, above it.
          yield* onDatabase(team.database, makeSlackJobsDueForTests(team.workspaceId));
          yield* onDatabase(team.database, endSlackChannelsReadPauseForTests(team.workspaceId));
          yield* team.slackService.sweep;
          team.outbound.splice(0);
          team.outbound.push(...(yield* jobs(team)).map((job) => job.id));
          yield* team.takeOutbound();
          const [post] = writesOf(team, "chat.postMessage");
          assert.strictEqual(post?.form["text"], "Before the boundary");
          assert.strictEqual((yield* jobs(team))[0]?.state, "done");
        }),
      ),
    timeout,
  );

  it.live(
    "a post whose call may have gone never posts again by itself: looked for at a minute and at five, then left to its author",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          // The call never reached Slack, but nobody can know.
          team.slack.failNext("chat.postMessage");
          const saved = yield* sent(team, linked, team.linus, "Did it go?");
          yield* team.takeOutbound();
          const again = () =>
            Effect.gen(function* () {
              yield* onDatabase(team.database, makeSlackJobsDueForTests(team.workspaceId));
              team.outbound.splice(0);
              team.outbound.push(...(yield* jobs(team)).map((job) => job.id));
              return yield* team.takeOutbound();
            });
          assert.strictEqual((yield* jobs(team))[0]?.state, "unknown");
          // A minute on: looked for, not found, looked for again later.
          yield* again();
          assert.strictEqual((yield* jobs(team))[0]?.state, "unknown");
          // Five minutes on: still not found; its author decides.
          yield* onDatabase(team.database, ageSlackJobsForTests(team.workspaceId, 300));
          yield* again();
          const [failed] = yield* jobs(team);
          assert.strictEqual(failed?.state, "failed");
          assert.strictEqual(failed?.failure, "unavailable");
          assert.isNotNull(failed?.sentText ?? null);
          assert.strictEqual(writesOf(team, "chat.postMessage").length, 0);
          assert.isTrue(written(yield* mainList(team, linked))[0]?.slackNotSent);
          // Try again looks once more, then posts, since its author asked.
          yield* expectJson(
            yield* team.fetchSlack(
              messageSlackRetryPath(team.workspaceId, linked.channelId, saved.id),
              jsonRequest("POST", team.linus.token, {}),
            ),
            200,
            SlackSyncRetried,
          );
          assert.strictEqual((yield* jobs(team))[0]?.state, "unknown");
          yield* again();
          assert.strictEqual(writesOf(team, "chat.postMessage").length, 1);
          assert.isNotNull(yield* slackTsOf(team, saved.id));
          assert.isFalse(written(yield* mainList(team, linked))[0]?.slackNotSent);
        }),
      ),
    timeout,
  );

  it.live(
    "a read for a lost post that fails waits, never posts; a long window is read page by page",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          team.slack.loseAnswerNext("chat.postMessage");
          const saved = yield* sent(team, linked, team.linus, "Lost among many");
          yield* team.takeOutbound();
          // Many newer messages, and pages of 15: the post is past the first page.
          for (let index = 0; index < 20; index += 1) {
            team.slack.addMessage(general, {
              type: "message",
              user: dana,
              text: `Newer ${index}`,
              ts: nowTs(30 + index),
            });
          }
          team.slack.capMessagesPerCall(15);
          team.slack.rateLimitNext("conversations.history", 20);
          yield* onDatabase(team.database, makeSlackJobsDueForTests(team.workspaceId));
          team.outbound.push(...(yield* jobs(team)).map((job) => job.id));
          yield* team.takeOutbound();
          // Rate limited: it waits, uncounted, and nothing is posted again.
          const [waiting] = yield* jobs(team);
          assert.strictEqual(waiting?.state, "unknown");
          assert.strictEqual(writesOf(team, "chat.postMessage").length, 1);
          yield* onDatabase(team.database, makeSlackJobsDueForTests(team.workspaceId));
          team.outbound.splice(0);
          team.outbound.push(waiting?.id ?? "");
          yield* team.takeOutbound();
          assert.strictEqual((yield* jobs(team))[0]?.state, "done");
          assert.isNotNull(yield* slackTsOf(team, saved.id));
          assert.strictEqual(writesOf(team, "chat.postMessage").length, 1);
        }),
      ),
    timeout,
  );

  it.live(
    "a lost post's read is a live read: Slack's 429 or pause notes it for the history copy to step aside, and a page read clears it",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const method = "conversations.history";
          const liveWaiting = () =>
            onDatabase(team.database, slackLiveReadWaiting(team.workspaceId, method));
          const historyCalls = () => team.slack.calls.filter((call) => call === method).length;
          const again = (id: string) =>
            Effect.gen(function* () {
              team.outbound.splice(0);
              team.outbound.push(id);
              yield* team.takeOutbound();
            });
          team.slack.loseAnswerNext("chat.postMessage");
          const saved = yield* sent(team, linked, team.linus, "Lost and looked for");
          yield* team.takeOutbound();
          const [job] = yield* jobs(team);
          const jobId = job?.id ?? "";
          assert.isFalse(yield* liveWaiting());
          // A 429 on the read: the method is noted as a live read waiting.
          team.slack.rateLimitNext(method, 20);
          yield* onDatabase(team.database, makeSlackJobsDueForTests(team.workspaceId));
          yield* again(jobId);
          assert.strictEqual((yield* jobs(team))[0]?.state, "unknown");
          assert.isTrue(yield* liveWaiting());
          // Slack's pause, with no call: noted again.
          yield* onDatabase(team.database, clearSlackLiveReadWaiting(team.workspaceId, method));
          yield* onDatabase(team.database, makeSlackJobsDueForTests(team.workspaceId));
          yield* onDatabase(team.database, pauseSlackMethod(team.workspaceId, method, 60));
          const before = historyCalls();
          yield* again(jobId);
          assert.strictEqual(historyCalls(), before);
          assert.strictEqual((yield* jobs(team))[0]?.state, "unknown");
          assert.isTrue(yield* liveWaiting());
          // The pause over, a page answers: the note is cleared.
          yield* onDatabase(team.database, makeSlackJobsDueForTests(team.workspaceId));
          yield* again(jobId);
          assert.strictEqual((yield* jobs(team))[0]?.state, "done");
          assert.isNotNull(yield* slackTsOf(team, saved.id));
          assert.isFalse(yield* liveWaiting());
          assert.strictEqual(writesOf(team, "chat.postMessage").length, 1);
        }),
      ),
    timeout,
  );

  it.live(
    "a job settled after its post may have gone is unknown, never queued; only a call that surely did not go waits as queued",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          yield* sent(team, linked, team.linus, "Settled by hand");
          yield* sent(team, linked, team.ada, "Paused by hand");
          const [first, second] = yield* onDatabase(
            team.database,
            claimSlackJobs(team.outbound.splice(0)),
          );
          assert.isDefined(first);
          assert.isDefined(second);
          for (const job of [first, second]) {
            yield* onDatabase(
              team.database,
              startSlackPosting(job, {
                sentText: "x",
                threadTs: null,
                slackTs: null,
                reactionOn: null,
              }),
            );
          }
          // A failure after the call (the map's write, say): may have gone.
          const settledFirst = yield* onDatabase(
            team.database,
            settleSlackJob(first, { kind: "retry", delaySeconds: 30, counted: true }),
          );
          assert.strictEqual(settledFirst.state, "unknown");
          // Slack's 429: nothing went.
          const settledSecond = yield* onDatabase(
            team.database,
            settleSlackJob(second, {
              kind: "retry",
              delaySeconds: 30,
              counted: false,
              nothingWent: true,
            }),
          );
          assert.strictEqual(settledSecond.state, "queued");
        }),
      ),
    timeout,
  );

  it.live(
    "a delete Slack did not take shows its author, on the tombstone, and Try again deletes it in Slack",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const saved = yield* sent(team, linked, team.linus, "Delete me");
          yield* team.takeOutbound();
          team.slack.refuseCalls("chat.delete", "cant_delete_message");
          const deleted = yield* team.fetchSlack(
            messagePath(team.workspaceId, linked.channelId, saved.id),
            jsonRequest("DELETE", team.linus.token, {}),
          );
          assert.strictEqual(deleted.status, 200);
          yield* team.takeOutbound();
          assert.strictEqual((yield* jobs(team))[1]?.failure, "not-allowed");
          const changed = yield* onDatabase(
            team.database,
            Effect.gen(function* () {
              const access = yield* accessOf(team, linked, team.linus);
              return yield* listMessagesChangedAfter(access, { changedAfter: 0, limit: 50 });
            }),
          );
          const tombstone = changed.messages.find((entry) => entry.id === saved.id);
          assert.isNotNull(tombstone?.deletedAt ?? null);
          assert.isTrue(tombstone?.slackNotSent);
          // Through the route, as the app's catch-up of changes reads it.
          const routed = yield* expectJson(
            yield* team.fetchSlack(
              messagesChangedAfterPath(team.workspaceId, linked.channelId, { changedAfter: 0 }),
              { headers: bearer(team.linus.token) },
            ),
            200,
            MessageChanges,
          );
          assert.isTrue(routed.messages.find((entry) => entry.id === saved.id)?.slackNotSent);
          team.slack.refuseCalls("chat.delete", null);
          yield* expectJson(
            yield* team.fetchSlack(
              messageSlackRetryPath(team.workspaceId, linked.channelId, saved.id),
              jsonRequest("POST", team.linus.token, {}),
            ),
            200,
            SlackSyncRetried,
          );
          yield* team.takeOutbound();
          assert.strictEqual((yield* jobs(team))[1]?.state, "done");
          // Refused once, then taken.
          assert.strictEqual(team.slack.calls.filter((call) => call === "chat.delete").length, 2);
          assert.strictEqual(writesOf(team, "chat.delete").length, 1);
        }),
      ),
    timeout,
  );

  it.live(
    "a lookup cut short by Slack's page limit and a 429 ends, Try again reads the whole window afresh, and a 429 on the post keeps the author's ask",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          // The call never reached Slack, but nobody can know.
          team.slack.failNext("chat.postMessage");
          const saved = yield* sent(team, linked, team.linus, "Lost in a busy channel");
          yield* team.takeOutbound();
          // Five minutes on, in a busy channel: 40 messages around the call.
          yield* onDatabase(team.database, ageSlackJobsForTests(team.workspaceId, 300));
          for (let index = 0; index < 40; index += 1) {
            team.slack.addMessage(general, {
              type: "message",
              user: dana,
              text: `Busy ${index}`,
              ts: nowTs(-340 + index * 3),
            });
          }
          team.slack.capMessagesPerCall(15);
          const historyCalls = () =>
            team.slack.calls.filter((call) => call === "conversations.history").length;
          team.slack.rateLimitCall("conversations.history", historyCalls() + 2, 60);
          const again = () =>
            Effect.gen(function* () {
              yield* onDatabase(team.database, makeSlackJobsDueForTests(team.workspaceId));
              team.outbound.splice(0);
              team.outbound.push(...(yield* jobs(team)).map((job) => job.id));
              return yield* team.takeOutbound();
            });
          yield* again();
          // One page read, the next refused: the read is not finished by five
          // minutes, so the automatic wait ends; its progress is kept.
          const [failed] = yield* jobs(team);
          assert.strictEqual(failed?.state, "failed");
          assert.strictEqual(failed?.failure, "unavailable");
          assert.isNotNull(failed?.slackTs ?? null);
          assert.strictEqual(writesOf(team, "chat.postMessage").length, 0);
          // Try again: the post's first call meets a 429; the ask holds.
          yield* expectJson(
            yield* team.fetchSlack(
              messageSlackRetryPath(team.workspaceId, linked.channelId, saved.id),
              jsonRequest("POST", team.linus.token, {}),
            ),
            200,
            SlackSyncRetried,
          );
          team.slack.rateLimitNext("chat.postMessage", 5);
          const readsBefore = historyCalls();
          yield* again();
          // Try again reads the whole window afresh: all three pages, since
          // the post may show up anywhere in it.
          assert.strictEqual(historyCalls() - readsBefore, 3);
          assert.strictEqual(writesOf(team, "chat.postMessage").length, 0);
          assert.strictEqual((yield* jobs(team))[0]?.state, "unknown");
          yield* again();
          assert.strictEqual(writesOf(team, "chat.postMessage").length, 1);
          assert.isNotNull(yield* slackTsOf(team, saved.id));
        }),
      ),
    timeout,
  );

  it.live(
    "Slack's event of a post given up while it may have gone adopts it",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          team.slack.loseAnswerNext("chat.postMessage");
          const saved = yield* sent(team, linked, team.linus, "Late echo");
          yield* team.takeOutbound();
          const [posted] = team.slack
            .messagesIn(general)
            .filter((entry) => entry["text"] === "Late echo");
          // Its reads found nothing in their window (moved back here), and it gave up.
          yield* onDatabase(team.database, ageSlackJobsForTests(team.workspaceId, 600));
          yield* onDatabase(team.database, makeSlackJobsDueForTests(team.workspaceId));
          team.outbound.push(...(yield* jobs(team)).map((job) => job.id));
          yield* team.takeOutbound();
          assert.strictEqual((yield* jobs(team))[0]?.state, "failed");
          assert.isTrue(written(yield* mainList(team, linked))[0]?.slackNotSent);
          team.recordedRooms.told.splice(0);
          yield* deliverAndTake(
            team,
            message(team, {
              user: team.slack.people.linus.id,
              text: "Late echo",
              ts: posted?.ts ?? "",
            }),
          );
          assert.strictEqual((yield* jobs(team))[0]?.state, "done");
          assert.strictEqual((yield* slackTsOf(team, saved.id))?.slackTs, posted?.ts);
          const shown = written(yield* mainList(team, linked));
          assert.deepStrictEqual(
            shown.map((entry) => [entry.text, entry.slackNotSent]),
            [["Late echo", false]],
          );
          assert.isTrue(
            team.recordedRooms.told.some((entry) => entry.command.kind === "MessagesChanged"),
          );
        }),
      ),
    timeout,
  );

  it.live(
    "a post Slack refused keeps no text to match: the same text typed in Slack later is a new message",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          team.slack.refuseCalls("chat.postMessage", "restricted_action");
          const saved = yield* sent(team, linked, team.linus, "thanks");
          yield* team.takeOutbound();
          const [failed] = yield* jobs(team);
          // A workspace setting refused it, which the author is told in those words.
          assert.strictEqual(failed?.failure, "restricted");
          assert.isNull(failed?.sentText ?? null);
          team.slack.refuseCalls("chat.postMessage", null);
          yield* deliverAndTake(
            team,
            message(team, { user: team.slack.people.linus.id, text: "thanks", ts: nowTs(5) }),
          );
          const shown = written(yield* mainList(team, linked));
          assert.deepStrictEqual(
            shown.map((entry) => [entry.text, entry.slackNotSent]),
            [
              ["thanks", true],
              ["thanks", false],
            ],
          );
          assert.isNull(yield* slackTsOf(team, saved.id));
          assert.strictEqual((yield* jobs(team))[0]?.state, "failed");
        }),
      ),
    timeout,
  );

  it.live(
    "a failed post that may have gone is matched only within hours of its call",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          team.slack.loseAnswerNext("chat.postMessage");
          const saved = yield* sent(team, linked, team.linus, "Long ago");
          yield* team.takeOutbound();
          // Its lookups are long over: given up, its text kept.
          yield* onDatabase(team.database, ageSlackJobsForTests(team.workspaceId, 4 * 60 * 60));
          yield* onDatabase(team.database, makeSlackJobsDueForTests(team.workspaceId));
          team.outbound.push(...(yield* jobs(team)).map((job) => job.id));
          yield* team.takeOutbound();
          const [failed] = yield* jobs(team);
          assert.strictEqual(failed?.failure, "unavailable");
          assert.isNotNull(failed?.sentText ?? null);
          yield* deliverAndTake(
            team,
            message(team, { user: team.slack.people.linus.id, text: "Long ago", ts: nowTs(5) }),
          );
          assert.isNull(yield* slackTsOf(team, saved.id));
          assert.strictEqual(written(yield* mainList(team, linked)).length, 2);
        }),
      ),
    timeout,
  );
});

/** Hands every job still to do to the consumer again, due now. */
const dueAgain = (team: SlackTeam) =>
  Effect.gen(function* () {
    yield* onDatabase(team.database, makeSlackJobsDueForTests(team.workspaceId));
    team.outbound.splice(0);
    team.outbound.push(...(yield* jobs(team)).map((job) => job.id));
    return yield* team.takeOutbound();
  });

const retryAs = (team: SlackTeam, linked: Linked, messageId: string, session?: TestSession) =>
  Effect.gen(function* () {
    return yield* expectJson(
      yield* team.fetchSlack(
        messageSlackRetryPath(team.workspaceId, linked.channelId, messageId),
        jsonRequest("POST", (session ?? team.linus).token, {}),
      ),
      200,
      SlackSyncRetried,
    );
  });

describe("writing to Slack: the review's fixes", () => {
  it.live(
    "a lost post's read that covers its whole window forgets its progress, so the next read covers it all again",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          team.slack.failNext("chat.postMessage");
          yield* sent(team, linked, team.linus, "Not there yet");
          yield* team.takeOutbound();
          for (let index = 0; index < 40; index += 1) {
            team.slack.addMessage(general, {
              type: "message",
              user: dana,
              text: `Busy ${index}`,
              ts: nowTs(-50 + index),
            });
          }
          team.slack.capMessagesPerCall(15);
          const historyCalls = () =>
            team.slack.calls.filter((call) => call === "conversations.history").length;
          const before = historyCalls();
          yield* dueAgain(team);
          // Three pages, none with it: unknown still, and no progress kept.
          assert.strictEqual(historyCalls() - before, 3);
          const [looked] = yield* jobs(team);
          assert.strictEqual(looked?.state, "unknown");
          assert.isNull(looked?.slackTs ?? null);
          // The next read covers the whole window again.
          const second = historyCalls();
          yield* dueAgain(team);
          assert.strictEqual(historyCalls() - second, 3);
          assert.strictEqual(writesOf(team, "chat.postMessage").length, 0);
        }),
      ),
    timeout,
  );

  it.live(
    "a lost reply is never taken for its thread's first message of the same text, nor a message the map holds for another",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const parent = yield* sent(team, linked, team.linus, "Same words");
          yield* team.takeOutbound();
          team.slack.failNext("chat.postMessage");
          const reply = yield* expectJson(
            yield* send(team, linked, team.linus, "Same words", { parentMessageId: parent.id }),
            200,
            MessageSent,
          );
          yield* team.takeOutbound();
          yield* onDatabase(team.database, ageSlackJobsForTests(team.workspaceId, 300));
          yield* dueAgain(team);
          // And a second top-level message of the same text, whose call was
          // lost too (it waited for Linus's reply to be given up).
          team.slack.failNext("chat.postMessage");
          const twice = yield* sent(team, linked, team.linus, "Same words");
          yield* team.takeOutbound();
          yield* onDatabase(team.database, ageSlackJobsForTests(team.workspaceId, 300));
          yield* dueAgain(team);
          // Neither took the parent's Slack message: both are left to their author.
          assert.isNull(yield* slackTsOf(team, reply.message.id));
          assert.isNull(yield* slackTsOf(team, twice.id));
          const states = (yield* jobs(team)).map((job) => [job.messageId, job.state, job.failure]);
          assert.deepInclude(states, [reply.message.id, "failed", "unavailable"]);
          assert.deepInclude(states, [twice.id, "failed", "unavailable"]);
          assert.strictEqual(writesOf(team, "chat.postMessage").length, 1);
        }),
      ),
    timeout,
  );

  it.live(
    "Slack's own passing trouble answered as ok: false is out of reach: a post is unknown and looked for, never refused",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          team.slack.refuseCalls("chat.postMessage", "internal_error");
          yield* sent(team, linked, team.linus, "Maybe half done");
          yield* team.takeOutbound();
          const [job] = yield* jobs(team);
          assert.strictEqual(job?.state, "unknown");
          assert.isNotNull(job?.sentText ?? null);
          // An edit meeting `fatal_error` is tried again, counted.
          team.slack.refuseCalls("chat.postMessage", null);
          yield* dueAgain(team);
          yield* onDatabase(team.database, ageSlackJobsForTests(team.workspaceId, 300));
          yield* dueAgain(team);
          const [posted] = yield* jobs(team);
          assert.strictEqual(posted?.state, "failed");
          assert.strictEqual(posted?.failure, "unavailable");
        }),
      ),
    timeout,
  );

  it.live(
    "a consumer whose claim ran out writes nothing: its start, its settle and its map are fenced",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          yield* sent(team, linked, team.linus, "Claimed twice");
          const ids = team.outbound.splice(0);
          const [first] = yield* onDatabase(team.database, claimSlackJobs(ids));
          assert.isDefined(first);
          // Its lease runs out; another consumer claims the job.
          yield* onDatabase(team.database, makeSlackJobsDueForTests(team.workspaceId));
          const [second] = yield* onDatabase(team.database, claimSlackJobs(ids));
          assert.isDefined(second);
          if (first === undefined || second === undefined) {
            return;
          }
          const sending = { sentText: "x", threadTs: null, slackTs: null, reactionOn: null };
          assert.isFalse(yield* onDatabase(team.database, startSlackPosting(first, sending)));
          yield* onDatabase(team.database, settleSlackJob(first, { kind: "done" }));
          const mapped = yield* onDatabase(
            team.database,
            mapSlackPost(first, { slackChannelId: general, slackTs: nowTs() }),
          );
          // The map holds the truth of Slack; the job stays the second claim's.
          assert.isTrue(mapped);
          const [job] = yield* jobs(team);
          assert.strictEqual(job?.state, "queued");
          assert.strictEqual(job?.attempts, 2);
          assert.isTrue(yield* onDatabase(team.database, startSlackPosting(second, sending)));
        }),
      ),
    timeout,
  );

  it.live(
    "the limit counts the text as Slack's: a pasted text that Slack's entities lengthen is refused before it shows, also as an edit",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          // 900 characters in Zeke, 4,500 as Slack's `&amp;`.
          const refused = yield* send(team, linked, team.linus, "&".repeat(900));
          assert.strictEqual(refused.status, 400);
          assert.include(yield* bodyText(refused), '"_tag":"SlackTextTooLong"');
          const saved = yield* sent(team, linked, team.linus, "short");
          const edit = yield* team.fetchSlack(
            messagePath(team.workspaceId, linked.channelId, saved.id),
            jsonRequest("PATCH", team.linus.token, {
              text: "<".repeat(1001),
              editId: crypto.randomUUID(),
            }),
          );
          assert.strictEqual(edit.status, 400);
          assert.include(yield* bodyText(edit), '"_tag":"SlackTextTooLong"');
          // Emoji count as Slack counts them, two units each: 2,000 fit.
          assert.strictEqual(
            (yield* send(team, linked, team.linus, "😀".repeat(2000))).status,
            200,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "@channel and @here are Slack's broadcast in the main list only: in a plain thread reply they are plain text",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const parent = yield* sent(team, linked, team.linus, "<!channel> look");
          yield* team.takeOutbound();
          yield* send(team, linked, team.linus, "<!here> in the thread", {
            parentMessageId: parent.id,
          });
          yield* team.takeOutbound();
          yield* send(team, linked, team.linus, "<!here> for everyone", {
            parentMessageId: parent.id,
            alsoInChannel: true,
          });
          yield* team.takeOutbound();
          assert.deepStrictEqual(
            writesOf(team, "chat.postMessage").map((post) => post.form["text"]),
            ["<!channel> look", "@here in the thread", "<!here> for everyone"],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "an author's messages reach Slack in their order: a post waits while their earlier one is out, and is sent the queue once it is given up",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          team.slack.failNext("chat.postMessage");
          const first = yield* sent(team, linked, team.linus, "First");
          yield* team.takeOutbound();
          const second = yield* sent(team, linked, team.linus, "Second");
          const [waiting] = yield* team.takeOutbound();
          assert.isNumber(waiting?.retryInSeconds);
          assert.strictEqual(writesOf(team, "chat.postMessage").length, 0);
          // Someone else's post does not wait for Linus's.
          yield* sent(team, linked, team.ada, "Ada's own");
          yield* team.takeOutbound();
          assert.strictEqual(writesOf(team, "chat.postMessage").length, 1);
          // The queue gives up on the waiting post's message (its tries ran out).
          team.outbound.splice(0);
          // Five minutes on the first is given up, and its end sends the
          // queue the author's next post at once.
          yield* onDatabase(team.database, ageSlackJobsForTests(team.workspaceId, 300));
          yield* onDatabase(team.database, makeSlackJobsDueForTests(team.workspaceId));
          const byMessage = new Map((yield* jobs(team)).map((job) => [job.messageId, job.id]));
          team.outbound.push(byMessage.get(first.id) ?? "");
          yield* team.takeOutbound();
          assert.deepStrictEqual(team.outbound, [byMessage.get(second.id)]);
          yield* team.takeOutbound();
          assert.isNull(yield* slackTsOf(team, first.id));
          assert.isNotNull(yield* slackTsOf(team, second.id));
        }),
      ),
    timeout,
  );

  it.live(
    "what cannot go tells its author why: a reply whose thread is not in Slack, a boundary never read, a message of files alone",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          // A thread started before the link: its first message is not in Slack.
          const zeke = yield* expectJson(
            yield* team.fetchSlack(workspaceChannelsPath(team.workspaceId), {
              headers: bearer(team.ada.token),
            }),
            200,
            ChannelList,
          );
          const generalId = zeke.channels.find((channel) => channel.isGeneral)?.id ?? "";
          const before = yield* expectJson(
            yield* team.fetchSlack(
              channelMessagesPath(team.workspaceId, generalId),
              jsonRequest("POST", team.linus.token, {
                clientMessageId: crypto.randomUUID(),
                text: "Before the link",
              }),
            ),
            200,
            MessageSent,
          );
          const linked = yield* linkGeneral(team);
          const reply = yield* expectJson(
            yield* send(team, linked, team.linus, "A reply", {
              parentMessageId: before.message.id,
            }),
            200,
            MessageSent,
          );
          yield* team.takeOutbound();
          const [noThread] = yield* jobs(team);
          assert.strictEqual(noThread?.failure, "no-thread");
          // A message of files alone goes to Slack with its files (layer 7):
          // never "files-only". Here its bytes were never stored, so the
          // post has nothing to upload and is skipped, on the history
          // queue the live queue hands its uploads to.
          const sendFileAlone = (sentByAgent?: string) =>
            Effect.gen(function* () {
              const access = yield* accessOf(team, linked, team.linus);
              const { fileId } = yield* startFileUpload(access, {
                name: "photo.png",
                size: 10,
                width: 4,
                height: 3,
                installationId: null,
              });
              yield* recordUploadId(access, { fileId, uploadId: `upload-${fileId}` });
              yield* recordPiece(access, { fileId, piece: 1, tag: "tag-1", kind: "png" });
              yield* markFileReady(access, fileId);
              const filesOnly = yield* sendMessage(access, {
                clientMessageId: crypto.randomUUID(),
                text: "",
                reply: null,
                fileIds: [fileId],
                ...(sentByAgent === undefined ? {} : { sentByAgent }),
              });
              return filesOnly.slackJobId;
            });
          const fileJob = yield* onDatabase(team.database, sendFileAlone());
          assert.isDefined(fileJob);
          team.outbound.push(fileJob ?? "");
          yield* team.takeOutbound();
          assert.deepStrictEqual(team.uploadsQueued, [fileJob]);
          yield* team.takeUploads();
          const filesOnly = (yield* jobs(team)).find((job) => job.id === fileJob);
          assert.strictEqual(filesOnly?.state, "skipped");
          assert.isNull(filesOnly?.failure ?? null);
          // Nor is the line that names the agent posted alone.
          const agentJob = yield* onDatabase(team.database, sendFileAlone("Claude Code"));
          team.outbound.push(agentJob ?? "");
          yield* team.takeOutbound();
          yield* team.takeUploads();
          assert.strictEqual(
            (yield* jobs(team)).find((job) => job.id === agentJob)?.state,
            "skipped",
          );
          assert.deepStrictEqual(writesOf(team, "chat.postMessage"), []);
          const shown = yield* mainList(team, linked);
          const replyShown = (yield* onDatabase(
            team.database,
            Effect.gen(function* () {
              const access = yield* accessOf(team, linked, team.linus);
              return yield* listMessagesChangedAfter(access, { changedAfter: 0, limit: 100 });
            }),
          )).messages.find((entry) => entry.id === reply.message.id);
          assert.strictEqual(replyShown?.slackNotSentReason, "no-thread");
          assert.isNull(shown.at(-1)?.slackNotSentReason ?? null);
        }),
      ),
    timeout,
  );

  it.live(
    "a post waits for the link's boundary only so long, then tells its author, who can try again",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team, { boundaryReadFails: true });
          const saved = yield* sent(team, linked, team.linus, "Waiting on the boundary");
          yield* team.takeOutbound();
          assert.strictEqual((yield* jobs(team))[0]?.state, "queued");
          yield* onDatabase(team.database, ageSlackJobsForTests(team.workspaceId, 300));
          yield* dueAgain(team);
          const [failed] = yield* jobs(team);
          assert.strictEqual(failed?.state, "failed");
          assert.strictEqual(failed?.failure, "unavailable");
          assert.isTrue(written(yield* mainList(team, linked))[0]?.slackNotSent);
          // Try again waits again, each wait counted now.
          yield* retryAs(team, linked, saved.id);
          yield* dueAgain(team);
          const [waiting] = yield* jobs(team);
          assert.strictEqual(waiting?.state, "queued");
          assert.strictEqual(waiting?.attempts, 1);
        }),
      ),
    timeout,
  );

  it.live(
    "Try again after connecting another Slack account never looks for the old account's post: it says why instead",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          team.slack.failNext("chat.postMessage");
          const saved = yield* sent(team, linked, team.linus, "Under my old account");
          yield* team.takeOutbound();
          yield* onDatabase(team.database, ageSlackJobsForTests(team.workspaceId, 300));
          yield* dueAgain(team);
          assert.strictEqual((yield* jobs(team))[0]?.failure, "unavailable");
          // Linus connects another Slack account of the same Slack.
          const otherLinus = { id: "U0000LIN02", teamId: team.slack.teams.test.id };
          team.slack.addUser({
            id: otherLinus.id,
            teamId: otherLinus.teamId,
            realName: "Linus Two",
          });
          const own = yield* connectUntilCode(team, team.linus, otherLinus, undefined, {
            purpose: "own",
          });
          yield* finish(team, team.linus, own.finishCode);
          const retried = yield* retryAs(team, linked, saved.id);
          assert.strictEqual(retried.queued, 0);
          const [held] = yield* jobs(team);
          assert.strictEqual(held?.state, "failed");
          assert.strictEqual(held?.failure, "other-account");
          assert.strictEqual(
            written(yield* mainList(team, linked))[0]?.slackNotSentReason,
            "other-account",
          );
          yield* dueAgain(team);
          assert.strictEqual(writesOf(team, "chat.postMessage").length, 0);
        }),
      ),
    timeout,
  );

  it.live(
    "a member with no Slack account takes their own reaction back in Zeke alone; missing scopes ask to connect again",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const saved = yield* sent(team, linked, team.linus, "React here");
          yield* team.takeOutbound();
          const thumbs = "👍";
          const react = (on: boolean) =>
            team.fetchSlack(
              messageReactionPath(team.workspaceId, linked.channelId, saved.id, thumbs),
              jsonRequest(on ? "PUT" : "DELETE", team.linus.token, {}),
            );
          assert.strictEqual((yield* react(true)).status, 200);
          yield* team.takeOutbound();
          // Slack says the token is dead: Linus has no account any more.
          team.slack.revokePerson(team.slack.people.linus.id);
          yield* send(team, linked, team.linus, "This one dies");
          yield* team.takeOutbound();
          const jobsBefore = (yield* jobs(team)).length;
          assert.strictEqual((yield* react(false)).status, 200);
          assert.strictEqual((yield* jobs(team)).length, jobsBefore);
          const refusedAdd = yield* react(true);
          assert.strictEqual(refusedAdd.status, 403);
          assert.include(yield* bodyText(refusedAdd), slackAccountNeededRefusal);
        }),
      ),
    timeout,
  );

  it.live(
    "Slack's missing scope fails as needing the account again; a token of another Slack than the one connected is never used",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          team.slack.refuseCalls("chat.postMessage", "missing_scope");
          yield* sent(team, linked, team.linus, "Needs a scope");
          yield* team.takeOutbound();
          assert.strictEqual((yield* jobs(team))[0]?.failure, "account");
          team.slack.refuseCalls("chat.postMessage", null);
          yield* sent(team, linked, team.linus, "Another company's token");
          yield* onDatabase(
            team.database,
            setSlackAccountTeamForTests({
              workspaceId: team.workspaceId,
              userId: team.linus.user.id,
              slackTeamId: team.slack.teams.other.id,
            }),
          );
          yield* team.takeOutbound();
          assert.strictEqual((yield* jobs(team))[1]?.failure, "account");
          assert.strictEqual(writesOf(team, "chat.postMessage").length, 0);
        }),
      ),
    timeout,
  );

  it.live(
    "after Try again the author reads the write still on its way, and its end stamps the message so they read it went",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          team.slack.refuseCalls("chat.postMessage", "not_in_channel");
          const saved = yield* sent(team, linked, team.linus, "Once I am in");
          yield* team.takeOutbound();
          const failed = written(yield* mainList(team, linked))[0];
          assert.isTrue(failed?.slackNotSent);
          assert.isFalse(failed?.slackPending);
          team.slack.refuseCalls("chat.postMessage", null);
          yield* retryAs(team, linked, saved.id);
          // Queued again: not failed any more, but not sent either.
          const onItsWay = written(yield* mainList(team, linked))[0];
          assert.isFalse(onItsWay?.slackNotSent);
          assert.isTrue(onItsWay?.slackPending);
          team.recordedRooms.told.splice(0);
          yield* team.takeOutbound();
          const went = written(yield* mainList(team, linked))[0];
          assert.isFalse(went?.slackPending);
          assert.isFalse(went?.slackNotSent);
          assert.isAbove(went?.change ?? 0, onItsWay?.change ?? 0);
          // The room told the apps to read it.
          assert.isAbove(team.recordedRooms.told.length, 0);
          // A write never tried again stamps nothing when it goes.
          yield* sent(team, linked, team.linus, "Plain");
          const before = written(yield* mainList(team, linked)).at(-1)?.change ?? 0;
          yield* team.takeOutbound();
          assert.strictEqual(written(yield* mainList(team, linked)).at(-1)?.change ?? 0, before);
        }),
      ),
    timeout,
  );

  it.live(
    "a message holds at most one post still to do",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          yield* sent(team, linked, team.linus, "Once");
          const [job] = yield* jobs(team);
          const second = yield* onDatabase(
            team.database,
            insertSecondSlackPostForTests(job?.id ?? ""),
          ).pipe(Effect.flip);
          assert.instanceOf(second, DatabaseError);
          // Once done, another post of it (none is made) would be allowed.
          yield* team.takeOutbound();
          yield* onDatabase(team.database, insertSecondSlackPostForTests(job?.id ?? ""));
          assert.strictEqual((yield* jobs(team)).length, 2);
        }),
      ),
    timeout,
  );

  it.live(
    "mentions Slack-only workspace and external Slack Connect people from Zeke posts and edits as real Slack <@U...> pings, and exposes them via channel members with guest isolation",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const externalSlackId = "U0000EXT01";
          const secondExternalSlackId = "U0000EXT02";
          team.slack.addUser({
            id: externalSlackId,
            teamId: team.slack.teams.partner.id,
            realName: "Nadia Rivera",
          });
          team.slack.addUser({
            id: secondExternalSlackId,
            teamId: team.slack.teams.partner.id,
            realName: "Priya Shah",
          });
          // External partners post in the linked channel so Zeke ingests them as external Slack Connect people.
          yield* deliverAndTake(
            team,
            message(team, {
              ts: "1700000001.000100",
              user: externalSlackId,
              text: "Hello from Example Partner",
            }),
            message(team, {
              ts: "1700000001.000200",
              user: secondExternalSlackId,
              text: "Joining the thread",
            }),
          );
          // Add guest Mary to the linked channel to verify guest isolation on GET .../members.
          const addedGuest = yield* team.fetchSlack(
            channelMembersPath(team.workspaceId, linked.channelId),
            jsonRequest("POST", team.ada.token, { userId: team.mary.user.id }),
          );
          assert.strictEqual(addedGuest.status, 200);

          // Owner sees external channel participants (`inChannel: true`) AND internal unmatched Dana (`inChannel: false`).
          const forOwner = yield* expectJson(
            yield* team.fetchSlack(channelMembersPath(team.workspaceId, linked.channelId), {
              headers: bearer(team.ada.token),
            }),
            200,
            ChannelMemberList,
          );
          const nadia = forOwner.slackPeople?.find((person) => person.name === "Nadia Rivera");
          const priya = forOwner.slackPeople?.find((person) => person.name === "Priya Shah");
          const danaPerson = forOwner.slackPeople?.find((person) => person.name === "Dana Okafor");
          assert.isDefined(nadia);
          assert.isTrue(nadia?.inChannel);
          assert.isTrue(nadia?.external);
          assert.strictEqual(nadia?.company, team.slack.teams.partner.name);
          assert.isDefined(priya);
          assert.isTrue(priya?.inChannel);
          assert.isTrue(priya?.external);
          assert.isDefined(danaPerson);
          assert.isFalse(danaPerson?.inChannel);
          assert.isFalse(danaPerson?.external);
          assert.isNull(danaPerson?.company);

          // Guest sees ONLY channel participants (`inChannel: true`), never internal workspace-wide Dana.
          const forGuest = yield* expectJson(
            yield* team.fetchSlack(channelMembersPath(team.workspaceId, linked.channelId), {
              headers: bearer(team.mary.token),
            }),
            200,
            ChannelMemberList,
          );
          assert.deepStrictEqual(
            forGuest.slackPeople?.map((person) => person.name),
            ["Nadia Rivera", "Priya Shah"],
          );

          // Scoped `GET .../slack-people?query=...` finds matching Slack-only people
          // for non-guests, enforces guest isolation, and rejects overlong or NUL queries with 400.
          const ownerSearch = yield* expectJson(
            yield* team.fetchSlack(
              channelSlackPeoplePath(team.workspaceId, linked.channelId, "dana"),
              { headers: bearer(team.ada.token) },
            ),
            200,
            ChannelSlackPeopleList,
          );
          assert.deepStrictEqual(
            ownerSearch.slackPeople.map((person) => person.name),
            ["Dana Okafor"],
          );
          const guestSearch = yield* expectJson(
            yield* team.fetchSlack(
              channelSlackPeoplePath(team.workspaceId, linked.channelId, "dana"),
              { headers: bearer(team.mary.token) },
            ),
            200,
            ChannelSlackPeopleList,
          );
          assert.deepStrictEqual(guestSearch.slackPeople, []);
          const tooLongSearch = yield* team.fetchSlack(
            channelSlackPeoplePath(team.workspaceId, linked.channelId, ` ${"a".repeat(100)} `),
            { headers: bearer(team.ada.token) },
          );
          assert.strictEqual(tooLongSearch.status, 400);
          const nulSearch = yield* team.fetchSlack(
            channelSlackPeoplePath(team.workspaceId, linked.channelId, "a\u0000b"),
            { headers: bearer(team.ada.token) },
          );
          assert.strictEqual(nulSearch.status, 400);

          // Zeke send mentioning both external Nadia and internal Slack-only Dana (with ?positions=1 as desktop sends).
          const saved = (yield* expectJson(
            yield* team.fetchSlack(
              `${channelMessagesPath(team.workspaceId, linked.channelId)}?positions=1`,
              jsonRequest("POST", team.linus.token, {
                clientMessageId: crypto.randomUUID(),
                text: `Hi <@${nadia?.id ?? ""}> and <@${danaPerson?.id ?? ""}>`,
              }),
            ),
            200,
            MessageSent,
          )).message;
          assert.deepStrictEqual(saved.mentions?.people, [
            { userId: nadia?.id ?? "", name: "Nadia Rivera", slack: true },
            { userId: danaPerson?.id ?? "", name: "Dana Okafor", slack: true },
          ]);

          // Outbound Slack post translates both Slack-only UUIDs into real Slack `<@U...>` pings!
          yield* team.takeOutbound();
          const posts = writesOf(team, "chat.postMessage");
          assert.lengthOf(posts, 1);
          assert.strictEqual(posts[0]?.form["text"], `Hi <@${externalSlackId}> and <@${dana}>`);

          // Zeke edit adding Priya translates to real Slack `<@U...>` on chat.update!
          const editedRes = yield* team.fetchSlack(
            messagePath(team.workspaceId, linked.channelId, saved.id),
            jsonRequest("PATCH", team.linus.token, {
              text: `Updated <@${nadia?.id ?? ""}> and <@${priya?.id ?? ""}>`,
            }),
          );
          assert.strictEqual(editedRes.status, 200);
          yield* team.takeOutbound();
          const updates = writesOf(team, "chat.update");
          assert.lengthOf(updates, 1);
          assert.strictEqual(
            updates[0]?.form["text"],
            `Updated <@${externalSlackId}> and <@${secondExternalSlackId}>`,
          );
        }),
      ),
    timeout,
  );
});
