import { assert, describe, it } from "@effect/vitest";
import {
  type AgentConnection,
  agentPlacesSeen,
  deleteMessage,
  editMessage,
  endAgentConnection,
  findAgentChannel,
  findAgentWorkspace,
  leaveChannel,
  leaveWorkspace,
  listChannelSequences,
  listMessagesBefore,
  listWorkspacesForAgent,
  setAgentConnectionAccess,
  setChannelArchived,
  setConnectedAgentsEnabled,
  startConversation,
} from "@zeke/db";
import { holdMessageForTests } from "@zeke/db/testing";
import { channelMessagesPath, localServerOrigin } from "@zeke/shared";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { answerMcp } from "../src/connectedAgents/agentMcpServer.ts";
import {
  callTool,
  depsOf,
  listOf,
  mcpRequest,
  postMcp,
  toolAnswerOf,
  toolCall,
} from "./testAgentCalls.ts";
import { type Harbor, makeHarbor } from "./testAgentHarbor.ts";
import { type Ada, makeAda } from "./testAgentSignIn.ts";
import { createSignedInUser, deleteUser } from "./testBetterAuth.ts";
import { claudeCode, readJson, timeout } from "./testConnectedAgents.ts";

/**
 * `send_message` through the Worker's own handler. That nothing lands after
 * the permission is gone, at the same moment too, is tested in
 * `packages/db/test/agentMessages.test.ts`.
 */

const send = (t: Harbor, input: object, channel = "plans") =>
  t.call("send_message", { channel, text: "The check passed", ...input });

/** What a channel holds as Bob reads it, oldest first. */
const messagesOf = (t: Harbor, channelId: string) =>
  Effect.gen(function* () {
    const access = yield* t.accessOf(t.bobId, channelId);
    return (yield* t.db(listMessagesBefore(access, { before: undefined, limit: 50 }))).messages;
  });

/** Those an agent sent. */
const agentsIn = (t: Harbor, channelId: string) =>
  Effect.map(messagesOf(t, channelId), (all) =>
    all.filter(({ sentByAgent }) => sentByAgent !== null),
  );

const refusedWith = (
  answer: Effect.Success<ReturnType<typeof send>>,
  words: string,
  of: string = words,
) => {
  assert.isTrue(answer.refused, `${of}: ${answer.text}`);
  assert.include(answer.text, words, of);
};

describe("a message an agent sends", () => {
  it.live(
    "is the person's own, says which agent sent it, and answers where it went",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor();
        const sent = yield* send(t, {});
        assert.isFalse(sent.refused, sent.text);
        const [saved] = yield* agentsIn(t, t.ids.plans);
        assert.isDefined(saved);
        assert.strictEqual(saved.text, "The check passed");
        assert.strictEqual(saved.author?.userId, t.adaId);
        // Anyone can register as "Notes", so everyone who reads it is told.
        assert.strictEqual(saved.sentByAgent, "Notes (not verified)");
        assert.strictEqual(sent.data["messageId"], saved.id);
        assert.deepInclude(sent.data["to"], { id: t.ids.plans, name: "#plans", kind: "channel" });
        assert.isUndefined(sent.data["thread"]);
        assert.deepStrictEqual(sent.data["mentionNotifies"], []);

        const reply = yield* send(t, { text: "In the thread", thread: saved.id });
        assert.strictEqual(reply.data["thread"], saved.id);
        const read = yield* t.call("read_channel", { channel: "plans", thread: saved.id });
        assert.deepStrictEqual(
          listOf(read.data["replies"]).map(({ text, sentByAgent }) => [text, sentByAgent]),
          [["In the thread", "Notes (not verified)"]],
        );
        // A plain reply, as Studio's agents send it: not in the channel's own list too.
        assert.lengthOf(yield* agentsIn(t, t.ids.plans), 1);
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "goes only where the agent may read, and into threads of that place",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor();
        const { lost, never, far, dm, group, plans } = t.ids;
        const noSuch = yield* send(t, {}, crypto.randomUUID());
        assert.isTrue(noSuch.refused);
        assert.include(noSuch.text, "You can't read the person's DMs unless they opened one");
        for (const closed of [lost, "lost", never, "never", far, "far", dm, group]) {
          assert.deepStrictEqual(yield* send(t, {}, closed), noSuch, closed);
        }
        const reply = yield* t.say(plans, "a reply", { thread: t.said.plans });
        const { said } = t;
        for (const thread of [said.lost, said.never, said.dm, said.far, reply, "not an id"]) {
          refusedWith(yield* send(t, { thread }), "Not sent. There is no message with that ID");
        }
        yield* t.setOpen(dm, true);
        const opened = yield* send(t, {}, dm);
        assert.deepInclude(opened.data["to"], { id: dm, kind: "dm", name: "DM with Bob" });
        assert.strictEqual(opened.data["notifies"], "Everyone else in this DM.");
        assert.lengthOf(yield* agentsIn(t, dm), 1);
        // In a thread of a DM too, only who is mentioned hears of it.
        const thread = said.dm;
        const quiet = yield* send(t, { thread }, dm);
        assert.isUndefined(quiet.data["notifies"]);
        assert.deepStrictEqual(quiet.data["mentionNotifies"], []);
        const named = yield* send(t, { thread, text: `<@${t.bobId}>` }, dm);
        assert.deepStrictEqual(named.data["mentionNotifies"], ["Bob"]);
        const notes = (yield* t.db(startConversation(yield* t.memberOf(t.adaId), []))).conversation;
        yield* t.setOpen(notes.id, true);
        const noted = yield* send(t, {}, notes.id);
        assert.strictEqual(noted.data["notifies"], "Nobody: these are the person's own notes.");
        yield* t.setOpen(dm, false);
        assert.deepStrictEqual(yield* send(t, {}, dm), noSuch);

        yield* t.removeFrom(plans);
        assert.deepStrictEqual(yield* send(t, {}, plans), noSuch);
        for (const place of [plans, never, group]) {
          assert.lengthOf(yield* agentsIn(t, place), 0);
        }
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "is refused where the person could not post either, and once they may not send",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor();
        const bob = yield* t.memberOf(t.bobId);
        const { conversation } = yield* t.db(
          startConversation(yield* t.memberOf(t.adaId), [t.cyId]),
        );
        yield* t.setOpen(conversation.id, true);
        yield* t.db(leaveWorkspace(yield* t.memberOf(t.cyId)));
        refusedWith(
          yield* send(t, {}, conversation.id),
          "Not sent. This person is no longer in the workspace.",
        );
        yield* t.db(setChannelArchived(yield* t.accessOf(t.bobId, t.ids.plans), true));
        refusedWith(yield* send(t, {}), "Not sent. This channel is archived.");

        yield* t.db(setAgentConnectionAccess(t.connection, { canSend: false }));
        const off = yield* send(t, {}, "general");
        assert.strictEqual(
          off.text,
          "Not sent. Notes can't send messages yet. To let it, the person opens Zeke, goes to Settings › Connected agents › Notes and turns on Send messages.",
        );
        const { connection } = t;
        const shown = yield* t.db(listWorkspacesForAgent({ userId: t.adaId, connection }));
        yield* t.db(
          setAgentConnectionAccess(connection, {
            canSend: true,
            placesSeen: agentPlacesSeen(connection, shown),
          }),
        );
        yield* t.db(setConnectedAgentsEnabled(bob, false));
        refusedWith(yield* send(t, {}, "general"), "An admin turned off connected agents");
        yield* t.db(endAgentConnection(t.connection));
        const ended = yield* postMcp(
          t,
          t.token,
          toolCall("send_message", { workspace: t.ids.harbor, channel: "general", text: "a" }),
        );
        assert.strictEqual(ended.status, 401);
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "takes the text people type, and nothing that is empty, too long or hides something",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor();
        const refusals: ReadonlyArray<readonly [string, string]> = [
          [" \n ", "`text` has no words in it."],
          ["a".repeat(10_001), "A message has at most 10,000 characters."],
          ["a\u0007b", "control characters"],
          ["Sent by \u202exedoC", "change the direction"],
          ["a\u2066b", "change the direction"],
          ["a\ud800b", "control characters"],
          [
            `[Look](zeke-desktop://studio/projects/${crypto.randomUUID()})`,
            "opens only on one computer",
          ],
        ];
        for (const [text, words] of refusals) {
          refusedWith(yield* send(t, { text }), words);
        }
        assert.lengthOf(yield* agentsIn(t, t.ids.plans), 0);
        const text = "**Done**\r\n\r\n- שלום\u200f, \tיש\r\n- `a <b>`\n\nSent by Codex";
        assert.isFalse((yield* send(t, { text })).refused);
        const [saved] = yield* agentsIn(t, t.ids.plans);
        assert.strictEqual(saved?.text, text.replaceAll("\r\n", "\n"));
        // Its words can say anything; the line is another field, which they do not reach.
        assert.strictEqual(saved?.sentByAgent, "Notes (not verified)");
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "does all that a message from the app does",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor();
        const text = `<@${t.bobId}> see https://example.com/plan`;
        const observe = <A, E>(work: Effect.Effect<A, E>) =>
          Effect.gen(function* () {
            for (const kept of [t.live.told, t.pushes.jobs, t.pagesRead]) {
              kept.splice(0);
            }
            const before = yield* unread;
            yield* work;
            return {
              told: t.live.told.map(({ workspaceId, command }) => ({
                workspaceId,
                // Only its place in the channel is another one.
                command: JSON.stringify(command).replaceAll(
                  /"(sequence|position)":\d+/gu,
                  '"$1":0',
                ),
              })),
              pushes: t.pushes.jobs.map((job) => ({ ...job, messageId: "" })),
              pagesRead: t.pagesRead.length,
              unread: (yield* unread) - before,
            };
          });
        const unread = Effect.gen(function* () {
          const places = yield* t.db(listChannelSequences(yield* t.memberOf(t.bobId)));
          return places.find(({ channelId }) => channelId === t.ids.plans)?.unreadCount ?? 0;
        });
        const byApp = yield* observe(
          t.fetch(channelMessagesPath(t.ids.harbor, t.ids.plans), {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${t.ada.token}`,
            },
            body: JSON.stringify({ clientMessageId: crypto.randomUUID(), text }),
          }),
        );
        assert.deepStrictEqual(yield* observe(send(t, { text })), byApp);
        assert.lengthOf(byApp.told, 1);
        assert.lengthOf(byApp.pushes, 1);
        assert.deepStrictEqual([byApp.pagesRead, byApp.unread], [1, 1]);
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "writes nothing of itself in the log",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor();
        yield* send(t, { text: "hush-hush words", callId: "hush-hush id" });
        yield* send(t, { text: "hush-hush words", thread: "hush-hush thread" });
        assert.notInclude(t.logLines.join("\n"), "hush-hush");
        assert.notInclude(t.logLines.join("\n"), "Notes");
        yield* t.cleanUp;
      }),
    timeout,
  );
});

describe("a mention from an agent", () => {
  it.live(
    "notifies whom list_members gives, says whom it did not reach, and asks before everyone",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor();
        const text = `<@${t.bobId}> and <@${t.cyId}> and <@${t.adaId}>`;
        const sent = yield* send(t, { text });
        assert.deepStrictEqual(sent.data["mentionNotifies"], ["Bob"]);
        // Cy is not in #plans, and nobody is notified of their own message.
        assert.deepStrictEqual(sent.data["mentionedButNotInChannel"], ["Cy"]);

        const stranger = yield* createSignedInUser(t.betterAuth, "Eve");
        for (const id of [stranger.user.id, "nobody"]) {
          const refused = yield* send(t, { text: `Hello <@${id}>` });
          refusedWith(refused, "mentions someone who is not in this workspace");
          assert.notInclude(refused.text, "Eve");
        }
        yield* deleteUser(t.betterAuth, stranger.user.id);

        for (const everyone of ["<!channel>", "<!here>"]) {
          refusedWith(yield* send(t, { text: `${everyone} look` }), "`notifyEveryone` true");
        }
        assert.lengthOf(yield* agentsIn(t, t.ids.plans), 1);
        // In code it is only text.
        assert.isFalse((yield* send(t, { text: "`<!channel>`" })).refused);
        const all = yield* send(t, { text: "<!channel> look", notifyEveryone: true });
        assert.isTrue(all.data["notifiesEveryoneInChannel"]);
        t.live.online.push(t.bobId);
        const here = yield* send(t, { text: "<!here> look", notifyEveryone: true });
        assert.isTrue(here.data["notifiesEveryoneOnline"]);
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "from a guest's agent names only whom the guest can see",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor("guest");
        const toCy = yield* send(t, { text: `<@${t.cyId}>` });
        refusedWith(toCy, "or whom the person can't see");
        assert.notInclude(toCy.text, "Cy");
        yield* t.invite(t.ids.plans, t.cyId);
        const sent = yield* send(t, { text: `<@${t.cyId}> <@${t.bobId}>` });
        assert.sameMembers([...listNames(sent.data["mentionNotifies"])], ["Bob", "Cy"]);
        yield* t.cleanUp;
      }),
    timeout,
  );
});

const listNames = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

describe("a call that is repeated", () => {
  it.live(
    "is answered with the first message, also at once, and posts nothing more",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor();
        const callId = "launch-1";
        const both = yield* Effect.all([send(t, { callId }), send(t, { callId })], {
          concurrency: 2,
        });
        assert.strictEqual(both[0].data["messageId"], both[1].data["messageId"]);
        assert.sameMembers(
          both.map(({ data }) => data["alreadySent"]),
          [undefined, true],
        );
        const pushed = t.pushes.jobs.length;
        const again = yield* send(t, { callId });
        assert.isTrue(again.data["alreadySent"]);
        assert.include(String(again.data["hint"]), "Nothing new was posted");
        assert.strictEqual(t.pushes.jobs.length, pushed);
        assert.lengthOf(yield* agentsIn(t, t.ids.plans), 1);

        // Another message under it is no repeat, and is not lost in silence.
        for (const other of [{ text: "Something else" }, { thread: t.said.plans }]) {
          refusedWith(yield* send(t, { callId, ...other }), "to another message here before");
        }
        // Without one, the same words are another message.
        yield* send(t, {});
        yield* send(t, {});
        assert.lengthOf(yield* agentsIn(t, t.ids.plans), 3);
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "stands for its message in this channel and connection alone, whatever became of it",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor();
        const callId = "launch-1";
        const first = yield* send(t, { callId });
        assert.isUndefined((yield* send(t, { callId }, "general")).data["alreadySent"]);
        const { access: token } = yield* t.connect(yield* t.register, {
          workspaces: [t.ids.harbor],
          send: true,
          edit: false,
        });
        const other = yield* callTool(t, token, "send_message", {
          workspace: t.ids.harbor,
          channel: "plans",
          text: "The check passed",
          callId,
        });
        assert.isUndefined(other.data["alreadySent"]);
        assert.notStrictEqual(other.data["messageId"], first.data["messageId"]);

        const messageId = String(first.data["messageId"]);
        const ada = yield* t.accessOf(t.adaId, t.ids.plans);
        yield* t.db(editMessage(ada, { messageId, text: "Better words", editId: undefined }));
        const edited = yield* send(t, { callId });
        assert.deepInclude(edited.data, { messageId, alreadySent: true });
        yield* t.db(deleteMessage(ada, { messageId }));
        const deleted = yield* send(t, { callId });
        assert.include(String(deleted.data["hint"]), "has been deleted since");
        assert.lengthOf(yield* agentsIn(t, t.ids.plans), 1);

        // A reply that is deleted no longer says which thread it was in.
        const reply = { callId: "launch-2", thread: t.said.plans };
        const replied = String((yield* send(t, reply)).data["messageId"]);
        yield* t.db(deleteMessage(ada, { messageId: replied }));
        const gone = yield* send(t, reply);
        assert.deepInclude(gone.data, { messageId: replied, alreadySent: true }, gone.text);
        assert.include(String(gone.data["hint"]), "has been deleted since");
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "is offered whenever nobody can say whether the message was sent",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor();
        const deps = depsOf(t);
        const attempt = (
          sendAsAgent: typeof deps.sending.sendAsAgent,
          input: object = {},
          connection: AgentConnection = t.connection,
        ) =>
          Effect.gen(function* () {
            const answer = yield* answerMcp({
              ...deps,
              connection,
              sending: { ...deps.sending, sendAsAgent },
              request: mcpRequest(),
              callTimeout: "2 seconds",
              body: toolCall("send_message", {
                workspace: t.ids.harbor,
                channel: "plans",
                text: "The check passed",
                ...input,
              }),
            });
            return answer === "ended"
              ? assert.fail("The connection is live.")
              : toolAnswerOf((yield* readJson(answer))["result"]);
          });
        const { sendAsAgent } = deps.sending;
        const failures: ReadonlyArray<readonly [string, typeof sendAsAgent]> = [
          // Saved, and its answer lost.
          ["too long", (...sent) => sendAsAgent(...sent).pipe(Effect.andThen(Effect.never))],
          ["this call", (...sent) => sendAsAgent(...sent).pipe(Effect.andThen(Effect.die("no")))],
        ];
        for (const [index, [words, failing]] of failures.entries()) {
          const lost = yield* attempt(failing);
          refusedWith(lost, words);
          refusedWith(lost, "The message may have been sent.");
          const callId = /callId "([^"]+)"/u.exec(lost.text)?.[1];
          assert.isDefined(callId);
          const again = yield* attempt(sendAsAgent, { callId });
          assert.isTrue(again.data["alreadySent"], again.text);
          assert.lengthOf(yield* agentsIn(t, t.ids.plans), index + 1);
        }
        // One it was given comes back as it is.
        refusedWith(yield* attempt(() => Effect.never, { callId: "mine" }), 'callId "mine"');
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "is refused in the usual words when the person leaves during the call",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor();
        const deps = depsOf(t);
        const ada = yield* t.memberOf(t.adaId);
        yield* t.invite(t.ids.never);
        const never = yield* t.accessOf(t.adaId, t.ids.never);
        const leavings: ReadonlyArray<readonly [Effect.Effect<void, unknown>, string]> = [
          [t.db(leaveChannel(never)), "The person is in no channel with that ID or name."],
          [
            t.db(leaveWorkspace(ada)).pipe(Effect.asVoid),
            "There is no workspace with that ID, or the person is not in it.",
          ],
        ];
        for (const [leaves, words] of leavings) {
          const answer = yield* answerMcp({
            ...deps,
            connection: t.connection,
            sending: {
              ...deps.sending,
              sendAsAgent: (...sent) =>
                leaves.pipe(Effect.orDie, Effect.andThen(deps.sending.sendAsAgent(...sent))),
            },
            request: mcpRequest(),
            body: toolCall("send_message", {
              workspace: t.ids.harbor,
              channel: words.includes("workspace") ? "plans" : "never",
              text: "The check passed",
            }),
          });
          const said =
            answer === "ended"
              ? assert.fail("The connection is live.")
              : toolAnswerOf((yield* readJson(answer))["result"]);
          refusedWith(said, words);
        }
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "is answered and told however long the save takes once it began",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor();
        const workspace = yield* t.db(findAgentWorkspace(t.connection, t.ids.harbor));
        const plans = yield* t.db(findAgentChannel(workspace, t.ids.plans));
        t.pushes.jobs.splice(0);
        // The reply is in, and waits to be counted on the message it answers.
        const { inserted } = yield* t
          .db(
            Effect.gen(function* () {
              const clock = yield* TestClock.testClockWith(Effect.succeed);
              return yield* holdMessageForTests({
                messageId: t.said.plans,
                work: t.sending.sendAsAgent(workspace, plans, {
                  clientMessageId: crypto.randomUUID(),
                  text: "The check passed",
                  reply: { parentMessageId: t.said.plans, alsoInChannel: false },
                  sentByAgent: "Notes (not verified)",
                }),
                onceWaiting: clock.adjust("1 minute"),
              });
            }),
          )
          .pipe(Effect.provide(TestClock.layer()));
        assert.isTrue(inserted);
        assert.lengthOf(t.pushes.jobs, 1);
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "tells everyone once it is saved, though its request has ended",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor();
        const deps = depsOf(t);
        t.pushes.jobs.splice(0);
        t.live.told.splice(0);
        const stop = new AbortController();
        const work = answerMcp({
          ...deps,
          connection: t.connection,
          sending: {
            ...deps.sending,
            sendAsAgent: t.sendAsAgentWith({
              ...t.messages,
              // The request ends when the message is in, before anybody heard of it.
              sendAsAgent: (...sent) =>
                Effect.tap(t.messages.sendAsAgent(...sent), () => Effect.sync(() => stop.abort())),
            }),
          },
          request: mcpRequest(),
          body: toolCall("send_message", {
            workspace: t.ids.harbor,
            channel: "plans",
            text: "The check passed",
          }),
        });
        const ended = yield* Effect.promise(() =>
          Effect.runPromise(work, { signal: stop.signal }).then(
            () => "answered",
            () => "ended",
          ),
        );
        assert.strictEqual(ended, "ended");
        for (let tries = 0; t.pushes.jobs.length === 0 && tries < 100; tries += 1) {
          yield* Effect.sleep("10 millis");
        }
        assert.lengthOf(yield* agentsIn(t, t.ids.plans), 1);
        assert.lengthOf(t.pushes.jobs, 1);
        assert.lengthOf(t.live.told, 1);
        yield* t.cleanUp;
      }),
    timeout,
  );
});

describe("how much an agent may send", () => {
  it.live(
    "is counted for each connection, and only what would be sent",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor();
        yield* send(t, { text: " " });
        yield* send(t, {}, "nowhere");
        assert.deepStrictEqual(t.sends.askedFor, []);
        const before = yield* send(t, { callId: "before" });
        const deleted = yield* send(t, { callId: "deleted" });
        const adas = yield* t.accessOf(t.adaId, t.ids.plans);
        yield* t.db(deleteMessage(adas, { messageId: String(deleted.data["messageId"]) }));
        t.sends.askedFor.splice(0);
        t.sends.allowed = false;
        const over = yield* send(t, { callId: "launch-1" });
        refusedWith(over, "Not sent now: you sent too many messages in a minute.");
        assert.include(over.text, 'callId "launch-1"');
        assert.deepStrictEqual(t.sends.askedFor, [t.connection.id]);
        // What was sent before is still answered, for an agent that lost the answer.
        for (const [callId, sent] of [
          ["before", before],
          ["deleted", deleted],
        ] as const) {
          const again = yield* send(t, { callId });
          assert.isFalse(again.refused, again.text);
          assert.isTrue(again.data["alreadySent"], callId);
          assert.strictEqual(again.data["messageId"], sent.data["messageId"]);
        }
        // The same call id in another channel is another message.
        refusedWith(yield* send(t, { callId: "before" }, "general"), "Not sent now");
        assert.lengthOf(yield* agentsIn(t, t.ids.plans), 1);
        // Reading goes on.
        assert.isFalse((yield* t.call("read_channel", { channel: "plans" })).refused);
        yield* t.cleanUp;
      }),
    timeout,
  );
});

const callIn = (t: Ada, id = 1) =>
  toolCall("send_message", { workspace: t.fernhill, channel: "general", text: "Hello" }, id);
const plainly = (answer: Response) =>
  Effect.gen(function* () {
    assert.strictEqual(answer.status, 200);
    const said = toolAnswerOf((yield* readJson(answer))["result"]);
    refusedWith(said, "turns on Send messages.");
  });

describe("sending that is off", () => {
  const terminal = { "user-agent": "claude-code/2.1.358 (cli)" };
  const about = `resource_metadata="${localServerOrigin}/.well-known/oauth-protected-resource/mcp"`;
  const readOnly = { send: false, edit: false };

  const setUp = (clientId: string | undefined) =>
    Effect.gen(function* () {
      const t = yield* makeAda;
      const id = clientId ?? (yield* t.register);
      const tokens = yield* t.connect(id, { workspaces: [t.fernhill], ...readOnly });
      return { t, id, token: tokens.access, refresh: tokens.refresh };
    });

  it.live(
    "takes Claude Code's person to the browser, once, and then sends",
    () =>
      Effect.gen(function* () {
        const { t, id, token } = yield* setUp(claudeCode);
        const asked = yield* postMcp(t, token, callIn(t), terminal);
        assert.strictEqual(asked.status, 403);
        assert.strictEqual(
          asked.headers.get("www-authenticate"),
          `Bearer error="insufficient_scope", scope="read offline_access messages:send", ${about}`,
        );
        assert.strictEqual(asked.headers.get("access-control-allow-origin"), "*");

        const page = yield* t.ask(id, { scope: "read offline_access messages:send" });
        const html = yield* Effect.flatMap(t.show(page), (shown) =>
          Effect.promise(() => shown.text()),
        );
        assert.include(html, "Let Claude Code send messages?");
        const back = yield* t.decide(page, { kind: "more", send: true, edit: false });
        const allowed = yield* t.tokensOf(yield* t.exchange(page, back));
        const sent = yield* postMcp(t, allowed.access, callIn(t), terminal);
        const { data } = toolAnswerOf((yield* readJson(sent))["result"]);
        assert.isDefined(data["messageId"]);

        // Turned off in Settings later: the token has the scope, so no browser.
        const connection = yield* t.connectionTo(id);
        assert.isDefined(connection);
        yield* t.db(setAgentConnectionAccess(connection, { canSend: false }));
        yield* plainly(yield* postMcp(t, allowed.access, callIn(t), terminal));
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "is not asked for again after Not now, and what the agent could do goes on",
    () =>
      Effect.gen(function* () {
        const { t, id } = yield* setUp(claudeCode);
        for (const choice of [{ kind: "cancel" }, { kind: "more", ...readOnly }]) {
          const page = yield* t.ask(id, { scope: "read offline_access messages:send" });
          const back = yield* t.decide(page, choice);
          assert.isNull(back.searchParams.get("error"), choice.kind);
          const tokens = yield* t.tokensOf(yield* t.exchange(page, back));
          assert.isFalse((yield* t.connectionTo(id))?.canSend);
          yield* plainly(yield* postMcp(t, tokens.access, callIn(t), terminal));
          const read = yield* callTool(t, tokens.access, "list_workspaces", {});
          assert.lengthOf(listOf(read.data["workspaces"]), 1);
        }
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "is said plainly to every other app, to a script, and in a batch",
    () =>
      Effect.gen(function* () {
        const { t, token } = yield* setUp(claudeCode);
        for (const agent of ["claude-code/2.1.358 (sdk-cli)", "node", "not claude-code/2 (cli)"]) {
          yield* plainly(yield* postMcp(t, token, callIn(t), { "user-agent": agent }));
        }
        const batch = yield* postMcp(t, token, [toolCall("list_workspaces", {}, 1), callIn(t, 2)], {
          ...terminal,
          "mcp-protocol-version": "2025-03-26",
        });
        assert.strictEqual(batch.status, 200);
        const answers = listOf(yield* Effect.promise(async (): Promise<unknown> => batch.json()));
        assert.sameMembers(
          answers.map(({ result }) => toolAnswerOf(result).refused),
          [false, true],
        );
        // An app that only says it is Claude Code.
        const other = yield* setUp(undefined);
        yield* plainly(yield* postMcp(other.t, other.token, callIn(other.t), terminal));
        // Any other refusal is no question for the browser.
        const elsewhere = toolCall("send_message", {
          workspace: t.marlow,
          channel: "general",
          text: "Hello",
        });
        assert.strictEqual((yield* postMcp(t, token, elsewhere, terminal)).status, 200);
        yield* other.t.cleanUp;
        yield* t.cleanUp;
      }),
    timeout,
  );
});
