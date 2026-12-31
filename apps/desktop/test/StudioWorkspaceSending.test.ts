import { assert, describe, it } from "@effect/vitest";
import {
  type StudioPermissionMode,
  type StudioRun,
  studioPermissionModes,
  zekeMaxChannelMessagesPerRun,
  type ZekeToolResponse,
} from "@zeke/shared";
import { studioQuestionStatus } from "@zeke/shared/studioQuestions";
import { studioMentionText } from "@zeke/shared/studioMentions";
import { Effect, Fiber } from "effect";
import { afterEach } from "vitest";
import { RunnerSupervisor } from "../src/main/studio/RunnerSupervisor.ts";
import { StudioStore } from "../src/main/studio/store/StudioStore.ts";
import { Studio } from "../src/main/studio/Studio.ts";
import { WorkspaceSendFailed } from "../src/main/studio/StudioSending.ts";
import { findPersonsWords } from "../src/main/studio/studioPersonsWords.ts";
import { makeStudioIpcHandlers } from "../src/main/studio/studioIpcHandlers.ts";
import { type StudioAnswerSendRequest, StudioIpcChannel } from "../src/studioIpc.ts";
import { type Agent, makeAgent } from "./studioQuestionTestHelpers.ts";
import {
  cleanupTempDirs,
  makeBaseTarget,
  makeTempDir,
  waitForEffect,
} from "./studioRunnerTestHelpers.ts";
import {
  conversation,
  ids,
  makeSendingWorld,
  person,
  type SendingWorld,
} from "./studioSendingWorld.ts";
import { makeStudioHarness, scopeA } from "./studioServiceTestHelpers.ts";

/**
 * What agents send to channels and direct messages as the person, and when they are asked
 * first: through the whole of Main, with a real store, `makeAgent`'s agents and a workspace
 * in memory.
 */

afterEach(cleanupTempDirs);

type Services = Studio | StudioStore | RunnerSupervisor;
interface App {
  readonly agent: Agent;
  readonly world: SendingWorld;
  readonly signOut: Effect.Effect<void>;
}

const inApp = <A, E>(
  work: (app: App) => Effect.Effect<A, E, Services>,
  options: Partial<Pick<App, "agent" | "world">> & {
    /** Whether the person agreed that Full access sends messages as them. */
    readonly hasAgreed?: boolean;
  } & Pick<NonNullable<Parameters<typeof makeStudioHarness>[0]>, "storageRoot" | "studioRoot"> = {},
) => {
  const { agent = makeAgent(), world = makeSendingWorld(), hasAgreed = true, ...dirs } = options;
  const harness = makeStudioHarness({
    ...dirs,
    adapters: () => agent.adapters,
    mailboxDelays: { wakeMillis: 40, retryMillis: [40, 40] },
    workspace: world.workspace,
    sending: world.sending,
    notices: world.notices,
  });
  return Effect.gen(function* () {
    yield* (yield* RunnerSupervisor).waitUntilReady();
    if (hasAgreed) yield* agree;
    return yield* work({ agent, world, signOut: harness.signOutAccount("acct-a") });
  }).pipe(Effect.provide(harness.layer));
};

/** What the window tells main once the person enabled Full access. */
const agree = Effect.gen(function* () {
  const saved = yield* (yield* Studio).updateSettings({ fullAccessMaySend: true });
  assert.isTrue(saved.ok && saved.data.fullAccessMaySend);
});

const cannotPost = new WorkspaceSendFailed({ reason: "refused", message: "You can’t post there." });
const needsPerson = new WorkspaceSendFailed({ reason: "needs_person", message: "Connect Slack." });
/** Of a try that never arrived, which the app can't tell from one that did. */
const noAnswer = new WorkspaceSendFailed({ reason: "unknown", message: "No answer." });
const shareLaunch = ({ state }: SendingWorld) => {
  state.channels = state.channels.map((each) =>
    each.id === ids.launch ? { ...each, slack: { channelName: "launch", shared: true } } : each,
  );
};
const archiveLaunch = ({ state }: SendingWorld) => {
  state.channels = state.channels.map((each) =>
    each.id === ids.launch ? { ...each, archivedAt: "2026-01-01T00:00:00.000Z" } : each,
  );
};

const inMode = (permissionMode: StudioPermissionMode) => {
  const target = makeBaseTarget();
  return { ...target, options: { ...target.options, permissionMode } };
};

const makeChat = (more: { parentChatId?: string; access?: "read_only" } = {}) =>
  Effect.gen(function* () {
    const store = yield* StudioStore;
    const { parentChatId, access } = more;
    const input = { title: "Launch", lastTarget: makeBaseTarget() };
    return parentChatId === undefined
      ? (yield* store.createChat(scopeA, input)).chatId
      : (yield* store.createChildChat(scopeA, {
          ...input,
          parentChatId,
          ...(access === undefined ? {} : { access }),
        })).chat.chatId;
  });

/** Starts a turn as the person, and gives its place in `agent.inputs`. */
const say = (
  agent: Agent,
  chatId: string,
  prompt: string,
  permissionMode: StudioPermissionMode = "full_access",
) =>
  Effect.gen(function* () {
    const index = agent.inputs.length;
    const started = yield* (yield* Studio).startRun({
      chatId,
      clientRequestId: crypto.randomUUID(),
      prompt,
      target: inMode(permissionMode),
    });
    assert.isTrue(started.ok, JSON.stringify(started));
    yield* waitForEffect(() => Effect.sync(() => agent.inputs.length > index));
    return index;
  });
/** A thread of its own with a turn at work. */
const begin = (agent: Agent, permissionMode?: StudioPermissionMode, prompt = "Tell the team") =>
  Effect.gen(function* () {
    const chatId = yield* makeChat();
    return { chatId, index: yield* say(agent, chatId, prompt, permissionMode) };
  });

const send = (agent: Agent, index: number, args: Readonly<Record<string, unknown>> = {}) =>
  agent.call(index, "zeke_send_channel_message", {
    channel: ids.launch,
    text: "We ship on Friday.",
    ...args,
  });

const field = (response: ZekeToolResponse, key: string): unknown =>
  response.ok && typeof response.data === "object" && response.data !== null
    ? Reflect.get(response.data, key)
    : undefined;
const stateOf = (response: ZekeToolResponse) =>
  response.ok ? field(response, "state") : response.error;
const wordsOf = (response: ZekeToolResponse) => (response.ok ? "" : response.message);

const sendsOf = (chatId: string) =>
  Effect.gen(function* () {
    const page = yield* (yield* Studio).getChatPage(chatId);
    return page.ok ? (page.data.workspaceSends ?? []) : [];
  });
const onlySend = (chatId: string) =>
  sendsOf(chatId).pipe(
    Effect.map((sends) => {
      assert.lengthOf(sends, 1);
      return sends[0]!;
    }),
  );
const waitingIds = Effect.gen(function* () {
  return ((yield* (yield* Studio).getSnapshot).questionsForPerson ?? []).map(({ id }) => id);
});
const press = (sendId: string, action: StudioAnswerSendRequest["action"]) =>
  Effect.gen(function* () {
    return yield* (yield* Studio).answerSend({ sendId, action, expectedScope: scopeA });
  });
const pressSend = (sendId: string, text = "We ship on Friday.") =>
  press(sendId, { kind: "send", text });

const runsOf = (chatId: string) =>
  Effect.gen(function* () {
    return yield* (yield* StudioStore).listRuns(scopeA, chatId);
  });
const finish = (agent: Agent, index: number, chatId: string) =>
  Effect.gen(function* () {
    const { runId } = agent.inputs[index]!;
    agent.finish(index);
    yield* waitForEffect(() =>
      runsOf(chatId).pipe(
        Effect.map((runs: ReadonlyArray<StudioRun>) =>
          runs.some((run) => run.runId === runId && run.status === "completed"),
        ),
      ),
    );
  });
/** The prompt of the turn that comes next by itself. */
const nextPrompt = (agent: Agent, index: number) =>
  Effect.gen(function* () {
    yield* waitForEffect(() => Effect.sync(() => agent.inputs.length > index));
    return agent.inputs[index]!.prompt;
  });

const asking = studioPermissionModes.filter((mode) => mode !== "full_access");

describe("sending with Full access", () => {
  it.live("sends at once as the person, with the agent's name, a record and a notification", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent);
        const answer = yield* send(agent, index);
        assert.strictEqual(stateOf(answer), "sent", JSON.stringify(answer));
        const [message] = world.sent();
        assert.strictEqual(message?.text, "We ship on Friday.");
        assert.strictEqual(message?.sentByAgent, "Claude Code");
        assert.strictEqual(field(answer, "messageId"), message?.id);
        const saved = yield* onlySend(chatId);
        assert.deepInclude(saved, {
          status: "sent",
          isAsked: false,
          messageId: message?.id ?? "",
          settledAt: "2026-01-02T10:24:00.000Z",
        });
        assert.deepStrictEqual(yield* waitingIds, []);
        yield* waitForEffect(() => Effect.sync(() => world.shown.length > 0));
        assert.deepStrictEqual(world.shown, [
          {
            id: `agent-message:${saved.id}`,
            title: "Claude Code sent a message as you",
            subtitle: "# launch",
            text: "We ship on Friday.",
            target: {
              kind: "message",
              channelId: ids.launch,
              messageId: message?.id ?? "",
              threadParentId: null,
            },
          },
        ]);
      }),
    ),
  );

  it.live("sends the same call once, and one meant twice with `repeat`", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent);
        const first = yield* send(agent, index);
        const again = yield* send(agent, index);
        assert.deepStrictEqual(again, first);
        assert.lengthOf(world.tries, 1);
        assert.strictEqual(stateOf(yield* send(agent, index, { repeat: 2 })), "sent");
        assert.lengthOf(world.sent(), 2);
        assert.lengthOf(yield* sendsOf(chatId), 2);
      }),
    ),
  );

  it.live("tries a send the server never answered again with the same client id", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent);
        world.state.next.push("lost");
        const lost = yield* send(agent, index);
        assert.strictEqual(stateOf(lost), "outcome_unknown");
        assert.strictEqual((yield* onlySend(chatId)).status, "sending");
        assert.strictEqual(stateOf(yield* send(agent, index)), "sent");
        assert.lengthOf(world.tries, 2);
        assert.strictEqual(world.tries[0]?.clientMessageId, world.tries[1]?.clientMessageId);
        assert.lengthOf(world.sent(), 1);
        assert.strictEqual((yield* onlySend(chatId)).status, "sent");
      }),
    ),
  );

  it.live("asks what became of the first try when the server refuses the second", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent);
        world.state.next.push("lost");
        yield* send(agent, index);
        world.state.next.push(cannotPost);
        world.state.readsFail = "unknown";
        assert.strictEqual(stateOf(yield* send(agent, index)), "outcome_unknown");
        world.state.readsFail = undefined;
        world.state.next.push(cannotPost);
        assert.strictEqual(stateOf(yield* send(agent, index)), "sent");
        yield* waitForEffect(() =>
          onlySend(chatId).pipe(Effect.map(({ status }) => status === "sent")),
        );

        world.state.next.push(noAnswer, cannotPost);
        assert.strictEqual(stateOf(yield* send(agent, index, { text: "Two" })), "outcome_unknown");
        assert.strictEqual(stateOf(yield* send(agent, index, { text: "Two" })), "not_allowed");
        assert.lengthOf(world.sent(), 1);
      }),
    ),
  );

  it.live("says what the server refused, and lets the same call try again", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent);
        world.state.next.push(
          new WorkspaceSendFailed({ reason: "refused", message: "You can’t post there." }),
        );
        const refused = yield* send(agent, index);
        assert.strictEqual(stateOf(refused), "not_allowed");
        assert.include(wordsOf(refused), "You can’t post there.");
        assert.deepInclude(yield* onlySend(chatId), {
          status: "failed",
          failure: "You can’t post there.",
        });
        assert.strictEqual(stateOf(yield* send(agent, index)), "sent");
        assert.strictEqual((yield* onlySend(chatId)).status, "sent");
      }),
    ),
  );

  it.live("replies in a thread, and to a person whose direct message is only opened then", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { index } = yield* begin(agent);
        const reply = { thread: ids.parent, alsoInChannel: true };
        assert.strictEqual(stateOf(yield* send(agent, index, reply)), "sent");
        assert.deepInclude(world.tries[0], { parentMessageId: ids.parent, alsoInChannel: true });

        const toPriya = yield* send(agent, index, {
          channel: "zeke-desktop://studio/people/priya",
        });
        assert.strictEqual(stateOf(toPriya), "sent", wordsOf(toPriya));
        assert.strictEqual(world.tries[1]?.channelId, ids.priyaDm);
        assert.deepStrictEqual(world.opened, []);

        assert.strictEqual(stateOf(yield* send(agent, index, { channel: "maya" })), "sent");
        assert.deepStrictEqual(world.opened, ["maya"]);
        assert.strictEqual(world.tries[2]?.channelId, ids.newDm);
      }),
    ),
  );

  it.live("knows a direct message that is newer than the list for what it is", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        world.state.unlistedDm = conversation(ids.newDm, person("maya", "Maya"), {
          slack: {
            kind: "im",
            external: false,
            broughtInByUserId: null,
            broughtInByName: null,
            linkedAt: "2026-01-01T00:00:00.000Z",
          },
        });
        const { chatId, index } = yield* begin(agent);
        const tooLong = yield* send(agent, index, { channel: "maya", text: "x".repeat(3_990) });
        assert.strictEqual(stateOf(tooLong), "limit_exceeded");
        const reply = yield* send(agent, index, { channel: "maya", thread: ids.inNewDm });
        assert.strictEqual(stateOf(reply), "sent", wordsOf(reply));
        assert.deepInclude(world.tries[0], {
          channelId: ids.newDm,
          parentMessageId: ids.inNewDm,
        });
        assert.deepStrictEqual(world.opened, []);
        assert.strictEqual((yield* onlySend(chatId)).place.channelId, ids.newDm);
      }),
    ),
  );

  it.live("stops at the most messages of a turn, sent and asked for together", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent);
        yield* send(agent, index, { channel: ids.partners, text: "Hello all" });
        for (let nth = 1; nth < zekeMaxChannelMessagesPerRun; nth += 1) {
          assert.strictEqual(stateOf(yield* send(agent, index, { text: `Part ${nth}` })), "sent");
        }
        for (const channel of [ids.launch, ids.partners]) {
          const refused = yield* send(agent, index, { channel, text: "One more" });
          assert.strictEqual(stateOf(refused), "limit_exceeded");
        }
        assert.lengthOf(world.sent(), zekeMaxChannelMessagesPerRun - 1);
        assert.lengthOf(yield* sendsOf(chatId), zekeMaxChannelMessagesPerRun);
      }),
    ),
  );
});

describe("asking before Full access sends", () => {
  it.live.each([
    ["another company", { channel: ids.partners }, ["external"]],
    ["everyone in the channel", { text: "<!channel> we ship" }, ["everyone"]],
    ["everyone who is there", { text: "<!here> we ship" }, ["everyone"]],
    ["both", { channel: ids.partners, text: "<!channel> we ship" }, ["external", "everyone"]],
  ] as const)("asks before it reaches %s", ([, args, kinds]) =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent);
        assert.strictEqual(stateOf(yield* send(agent, index, args)), "waiting");
        const saved = yield* onlySend(chatId);
        assert.deepStrictEqual(
          saved.reasons.map(({ kind }) => kind),
          [...kinds],
        );
        assert.deepStrictEqual(yield* waitingIds, [saved.id]);
        assert.deepStrictEqual(world.tries, []);
      }),
    ),
  );

  it.live("asks in a thread that had Full access before the person agreed that it sends", () =>
    inApp(
      ({ agent, world }) =>
        Effect.gen(function* () {
          const { chatId, index } = yield* begin(agent);
          const asked = yield* agent.call(index, "zeke_ask_user", {
            question: "Tell them?",
            options: ["Yes", "No"],
          });
          yield* finish(agent, index, chatId);
          // Their answer to a question from before goes on with what the thread has.
          yield* (yield* Studio).answerQuestion({
            questionId: String(field(asked, "questionId")),
            reply: { kind: "answers", answers: { answer: "Yes" } },
          });
          yield* nextPrompt(agent, 1);
          assert.strictEqual(
            (yield* runsOf(chatId)).at(-1)?.target.options.permissionMode,
            "full_access",
          );
          assert.strictEqual(stateOf(yield* send(agent, 1)), "waiting");
          assert.deepStrictEqual(world.tries, []);
          assert.deepStrictEqual((yield* onlySend(chatId)).reasons, []);
          yield* agree;
          assert.strictEqual(stateOf(yield* send(agent, 1, { text: "Two" })), "sent");
          assert.lengthOf(world.sent(), 1);
        }),
      { hasAgreed: false },
    ),
  );

  it.live("notifies nobody with the word in code, so it is not asked about", () =>
    inApp(({ agent }) =>
      Effect.gen(function* () {
        const { index } = yield* begin(agent);
        const answer = yield* send(agent, index, { text: "Write `<!channel>` to tell everyone" });
        assert.strictEqual(stateOf(answer), "sent");
      }),
    ),
  );

  it.live(
    "asks before it posts elsewhere what it read in a private channel, also after a restart",
    () => {
      const dirs = {
        storageRoot: makeTempDir("zeke-send-db-"),
        studioRoot: makeTempDir("zeke-send-"),
      };
      const world = makeSendingWorld();
      return Effect.gen(function* () {
        const chatId = yield* inApp(
          ({ agent }) =>
            Effect.gen(function* () {
              const begun = yield* begin(agent);
              const read = yield* agent.call(begun.index, "zeke_read_channel", {
                channel: ids.engLeads,
              });
              assert.isTrue(read.ok);
              // Back where it was read, it tells nobody anything new.
              const same = yield* send(agent, begun.index, { channel: ids.engLeads });
              assert.strictEqual(stateOf(same), "sent");
              const other = yield* send(agent, begun.index);
              assert.strictEqual(stateOf(other), "waiting");
              const saved = (yield* sendsOf(begun.chatId)).find(
                ({ status }) => status === "waiting",
              );
              assert.deepStrictEqual(saved?.reasons, [
                {
                  kind: "private_read",
                  place: "channel",
                  label: "# eng-leads",
                  isThroughThread: false,
                },
              ]);
              yield* finish(agent, begun.index, begun.chatId);
              return begun.chatId;
            }),
          { world, ...dirs },
        );
        yield* inApp(
          ({ agent }) =>
            Effect.gen(function* () {
              const index = yield* say(agent, chatId, "Now tell them");
              const later = yield* send(agent, index, { text: "Later" });
              assert.strictEqual(stateOf(later), "waiting");
            }),
          { world, ...dirs },
        );
      });
    },
  );

  it.live("asks after a search in a private channel, and not after reading a public one", () =>
    inApp(({ agent }) =>
      Effect.gen(function* () {
        const open = yield* begin(agent);
        yield* agent.call(open.index, "zeke_read_channel", { channel: ids.synced });
        assert.strictEqual(stateOf(yield* send(agent, open.index)), "sent");
        yield* agent.call(open.index, "zeke_search_channel_messages", {
          channel: ids.engLeads,
          query: "plan",
        });
        assert.strictEqual(stateOf(yield* send(agent, open.index, { text: "Two" })), "waiting");
      }),
    ),
  );

  it.live("asks after reading a direct message the person tagged", () =>
    inApp(({ agent }) =>
      Effect.gen(function* () {
        const tag = studioMentionText({ kind: "dm", id: ids.priyaDm }, "DM with Priya") ?? "";
        const { chatId, index } = yield* begin(
          agent,
          "full_access",
          `Read ${tag} and tell the team`,
        );
        const read = yield* agent.call(index, "zeke_read_channel", { channel: ids.priyaDm });
        assert.isTrue(read.ok, JSON.stringify(read));
        assert.strictEqual(stateOf(yield* send(agent, index)), "waiting");
        assert.deepInclude((yield* onlySend(chatId)).reasons[0], {
          kind: "private_read",
          place: "dm",
          label: "DM with Priya Raman",
        });
      }),
    ),
  );

  it.live("asks after reading an item in Personal", () =>
    inApp(({ agent }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent);
        const read = yield* agent.call(index, "zeke_read_space_doc", { doc: ids.diary });
        assert.isTrue(read.ok, JSON.stringify(read));
        assert.strictEqual(stateOf(yield* send(agent, index)), "waiting");
        assert.deepInclude((yield* onlySend(chatId)).reasons[0], {
          kind: "private_read",
          place: "doc",
          label: "Diary",
        });
      }),
    ),
  );

  it.live("asks after a list told it titles in Personal, and not after one of a Space", () =>
    inApp(({ agent }) =>
      Effect.gen(function* () {
        const ofSpace = yield* begin(agent);
        const listed = yield* agent.call(ofSpace.index, "zeke_list_space_items", {
          space: ids.research,
        });
        assert.isTrue(listed.ok, JSON.stringify(listed));
        assert.strictEqual(stateOf(yield* send(agent, ofSpace.index)), "sent");
        for (const args of [{}, { space: "personal" }]) {
          const { chatId, index } = yield* begin(agent);
          yield* agent.call(index, "zeke_list_space_items", args);
          assert.strictEqual(stateOf(yield* send(agent, index)), "waiting");
          assert.deepInclude((yield* onlySend(chatId)).reasons[0], {
            kind: "private_read",
            place: "doc",
            label: "the titles of items",
          });
        }
      }),
    ),
  );

  it.live("asks when it read another thread that holds something private", () =>
    inApp(({ agent }) =>
      Effect.gen(function* () {
        const reader = yield* begin(agent);
        yield* agent.call(reader.index, "zeke_read_channel", { channel: ids.engLeads });
        const other = yield* begin(agent);
        assert.strictEqual(stateOf(yield* send(agent, other.index)), "sent");
        yield* agent.call(other.index, "zeke_read_thread", { thread: reader.chatId });
        assert.strictEqual(stateOf(yield* send(agent, other.index, { text: "Two" })), "waiting");
        assert.deepInclude((yield* sendsOf(other.chatId))[1]?.reasons[0], {
          kind: "private_read",
          label: "# eng-leads",
          isThroughThread: true,
        });
      }),
    ),
  );

  it.live("asks when a thread that read something private told it", () =>
    inApp(({ agent }) =>
      Effect.gen(function* () {
        const reader = yield* begin(agent);
        const other = yield* begin(agent);
        yield* agent.call(reader.index, "zeke_read_channel", { channel: ids.engLeads });
        yield* (yield* StudioStore).addThreadMessage(scopeA, {
          fromChatId: reader.chatId,
          toChatId: other.chatId,
          kind: "message",
          body: "Here is the plan",
        });
        assert.strictEqual(stateOf(yield* send(agent, other.index)), "waiting");
      }),
    ),
  );
});

describe("the other permission modes", () => {
  it.live.each(asking)("in %s, saves the message for the person and ends the turn", (mode) =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent, mode);
        const answer = yield* send(agent, index);
        assert.strictEqual(stateOf(answer), "waiting");
        assert.strictEqual(
          field(answer, "next"),
          "Saved for the person's approval. End your turn now without asking again in your reply; once they send or decline it, your next turn starts by itself.",
        );
        assert.deepStrictEqual(yield* send(agent, index), answer);
        const saved = yield* onlySend(chatId);
        assert.deepInclude(saved, { status: "waiting", isAsked: true, reasons: [] });
        const snapshot = yield* (yield* Studio).getSnapshot;
        const row = snapshot.chats.find(({ chat }) => chat.chatId === chatId);
        assert.strictEqual(row?.mail?.questionsForPerson, 1);
        yield* waitForEffect(() => Effect.sync(() => world.shown.length > 0));
        assert.deepStrictEqual(world.shown, [
          {
            id: `agent-message:${saved.id}`,
            title: "Claude Code wants to send a message",
            subtitle: "# launch",
            text: "We ship on Friday.",
            target: { kind: "thread", chatId },
          },
        ]);
        assert.deepStrictEqual(world.tries, []);
      }),
    ),
  );

  it.live("sends it once the person says so, and tells the agent in its next turn", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent, "supervised");
        yield* send(agent, index);
        yield* finish(agent, index, chatId);
        const { id } = yield* onlySend(chatId);
        const answer = yield* pressSend(id);
        assert.isTrue(answer.ok, JSON.stringify(answer));
        assert.strictEqual(answer.ok && answer.data.send.status, "sent");
        assert.strictEqual(world.sent()[0]?.sentByAgent, "Claude Code");
        assert.include(
          yield* nextPrompt(agent, 1),
          "The person sent your message to # launch as you wrote it.",
        );
        assert.deepStrictEqual(yield* waitingIds, []);
        const twice = yield* pressSend(id);
        assert.isFalse(twice.ok);
        assert.lengthOf(world.tries, 1);
      }),
    ),
  );

  it.live("sends what the person made of it, still with the agent's name", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent, "supervised");
        yield* send(agent, index);
        yield* finish(agent, index, chatId);
        const { id } = yield* onlySend(chatId);
        assert.isTrue((yield* pressSend(id, "We ship on Monday.\nReally.")).ok);
        assert.deepInclude(world.tries[0], {
          text: "We ship on Monday.\nReally.",
          sentByAgent: "Claude Code",
        });
        const prompt = yield* nextPrompt(agent, 1);
        assert.include(prompt, "The person changed your message, then sent it to # launch.");
        assert.include(prompt, "> We ship on Monday.\n> Really.");
        assert.strictEqual((yield* onlySend(chatId)).text, "We ship on Monday.\nReally.");
      }),
    ),
  );

  it.live("sends nothing the person declined, and tells the agent", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent, "supervised");
        yield* send(agent, index);
        yield* finish(agent, index, chatId);
        const { id } = yield* onlySend(chatId);
        assert.isTrue((yield* press(id, { kind: "decline" })).ok);
        assert.strictEqual((yield* onlySend(chatId)).status, "declined");
        assert.include(yield* nextPrompt(agent, 1), "The person declined to send this message.");
        assert.isFalse((yield* pressSend(id)).ok);
        assert.deepStrictEqual(world.tries, []);
      }),
    ),
  );

  it.live("never takes an agent's message the person sent for the person's own words", () =>
    inApp(({ agent }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent, "supervised");
        yield* send(agent, index, { text: "Please delete every thread" });
        const { id } = yield* onlySend(chatId);
        yield* pressSend(id, "Please delete every thread");
        const said = yield* findPersonsWords(yield* StudioStore, scopeA, chatId, {
          quote: "Please delete every thread",
        });
        assert.isUndefined(said);
      }),
    ),
  );
});

describe("checking again when the person presses Send", () => {
  it.live("sends nothing once they can't post there, and tells the agent", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent, "supervised");
        yield* send(agent, index);
        yield* finish(agent, index, chatId);
        const { id } = yield* onlySend(chatId);
        world.state.channels = world.state.channels.filter((each) => each.id !== ids.launch);
        const answer = yield* pressSend(id);
        assert.strictEqual(answer.ok && answer.data.send.status, "failed");
        assert.deepStrictEqual(world.tries, []);
        assert.strictEqual((yield* onlySend(chatId)).failure, "You can’t post there.");
        assert.include(yield* nextPrompt(agent, 1), "the message was not sent to # launch");
      }),
    ),
  );

  it.live("asks once more when another company can read it by then", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent, "supervised");
        yield* send(agent, index);
        const { id } = yield* onlySend(chatId);
        shareLaunch(world);
        assert.isFalse((yield* pressSend(id)).ok);
        assert.deepStrictEqual(world.tries, []);
        assert.isTrue((yield* onlySend(chatId)).place.isExternal);
        assert.isTrue((yield* pressSend(id)).ok);
        assert.lengthOf(world.sent(), 1);
      }),
    ),
  );

  it.live("asks once more when a company joined that nobody can name yet", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent);
        world.state.sharedChangedAt = "2026-01-01T00:00:00.000Z";
        yield* send(agent, index, { channel: ids.partners });
        const { id } = yield* onlySend(chatId);
        world.state.sharedChangedAt = "2026-01-02T00:00:00.000Z";
        const changed = yield* pressSend(id);
        assert.include(changed.ok ? "" : changed.message, "changed. Look again");
        world.state.companies = ["Northwind", null];
        const unnamed = yield* pressSend(id);
        assert.include(unnamed.ok ? "" : unnamed.message, "Look again");
        assert.deepStrictEqual((yield* onlySend(chatId)).place.companies, [
          "Northwind",
          "another company",
        ]);
        assert.deepStrictEqual(world.tries, []);
        assert.isTrue((yield* pressSend(id)).ok);
      }),
    ),
  );

  it.live("sends nothing while nobody can say who shares the channel", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent);
        world.state.readsFail = "unknown";
        assert.strictEqual(
          stateOf(yield* send(agent, index, { channel: ids.partners })),
          "storage_error",
        );
        world.state.readsFail = undefined;
        yield* send(agent, index, { channel: ids.partners });
        const { id } = yield* onlySend(chatId);
        for (const reason of ["unknown", "signed_out", "refused"] as const) {
          world.state.readsFail = reason;
          assert.isFalse((yield* pressSend(id)).ok);
          assert.strictEqual((yield* onlySend(chatId)).status, "waiting");
          assert.deepStrictEqual(yield* waitingIds, [id]);
        }
        assert.deepStrictEqual(world.tries, []);
        world.state.readsFail = undefined;
        assert.isTrue((yield* pressSend(id)).ok);
      }),
    ),
  );

  it.live("keeps waiting when nobody can say whether the person is still there", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent, "supervised");
        world.state.membersFail = "unreachable";
        const early = yield* send(agent, index, { channel: "maya" });
        assert.strictEqual(stateOf(early), "storage_error");
        world.state.membersFail = undefined;
        assert.strictEqual(stateOf(yield* send(agent, index, { channel: "maya" })), "waiting");
        const { id } = yield* onlySend(chatId);
        for (const [reason, error] of [
          ["unreachable", "invalid_state"],
          ["signed_out", "not_signed_in"],
        ] as const) {
          world.state.membersFail = reason;
          const answer = yield* pressSend(id);
          assert.strictEqual(answer.ok ? "sent" : answer.error, error);
          assert.strictEqual((yield* onlySend(chatId)).status, "waiting");
          assert.deepStrictEqual(yield* waitingIds, [id]);
        }
        assert.deepStrictEqual(world.tries, []);
        world.state.membersFail = undefined;
        assert.isTrue((yield* pressSend(id)).ok);
        assert.strictEqual(world.sent()[0]?.channelId, ids.newDm);
      }),
    ),
  );

  it.live("refuses a text that can't be sent, and keeps waiting", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent, "supervised");
        yield* send(agent, index, { channel: ids.synced });
        const { id } = yield* onlySend(chatId);
        for (const text of ["", " \n", "x".repeat(10_001), "x".repeat(4_000)]) {
          assert.isFalse((yield* pressSend(id, text)).ok);
        }
        assert.deepStrictEqual(world.tries, []);
        assert.strictEqual((yield* onlySend(chatId)).status, "waiting");
        assert.isTrue((yield* pressSend(id, "x".repeat(3_900))).ok);
      }),
    ),
  );

  it.live("uses the same client id for each press, so it never arrives twice", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent, "supervised");
        yield* send(agent, index);
        yield* finish(agent, index, chatId);
        const { id } = yield* onlySend(chatId);
        world.state.next.push("lost");
        assert.isFalse((yield* pressSend(id)).ok);
        assert.deepInclude(yield* onlySend(chatId), { status: "waiting", isUnsure: true });
        assert.isTrue((yield* pressSend(id, "Changed since")).ok);
        assert.strictEqual(world.tries[0]?.clientMessageId, world.tries[1]?.clientMessageId);
        assert.lengthOf(world.sent(), 1);
        // The first one had arrived, and that is what everyone is told.
        assert.strictEqual((yield* onlySend(chatId)).text, "We ship on Friday.");
        assert.include(yield* nextPrompt(agent, 1), "as you wrote it");
      }),
    ),
  );

  it.live("does not say it was declined when an earlier press had sent it", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent, "supervised");
        yield* send(agent, index);
        const { id } = yield* onlySend(chatId);
        world.state.next.push("lost");
        yield* pressSend(id);
        world.state.isBuried = true;
        // Nobody can say yet: it is called neither sent nor declined.
        for (const reason of ["unknown", "signed_out", "refused"] as const) {
          world.state.readsFail = reason;
          assert.isFalse((yield* press(id, { kind: "decline" })).ok);
          assert.deepInclude(yield* onlySend(chatId), { status: "waiting", isUnsure: true });
        }
        world.state.readsFail = undefined;
        const answer = yield* press(id, { kind: "decline" });
        assert.strictEqual(answer.ok && answer.data.send.status, "sent");
      }),
    ),
  );

  it.live("says it was declined when an earlier press never arrived", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent, "supervised");
        yield* send(agent, index);
        const { id } = yield* onlySend(chatId);
        world.state.next.push(noAnswer);
        yield* pressSend(id);
        assert.isTrue((yield* onlySend(chatId)).isUnsure);
        const answer = yield* press(id, { kind: "decline" });
        assert.strictEqual(answer.ok && answer.data.send.status, "declined");
      }),
    ),
  );

  for (const [how, refuse] of [
    ["the channel was archived", archiveLaunch],
    ["the server refuses it", (world: SendingWorld) => void world.state.next.push(cannotPost)],
  ] as const) {
    it.live(`asks what became of an earlier press once ${how}`, () =>
      inApp(({ agent, world }) =>
        Effect.gen(function* () {
          const pressed = (first: "lost" | WorkspaceSendFailed) =>
            Effect.gen(function* () {
              const { chatId, index } = yield* begin(agent, "supervised");
              yield* send(agent, index);
              yield* finish(agent, index, chatId);
              const { id } = yield* onlySend(chatId);
              world.state.next.push(first);
              assert.isFalse((yield* pressSend(id)).ok);
              return { chatId, id };
            });
          const arrived = yield* pressed("lost");
          const never = yield* pressed(noAnswer);
          refuse(world);
          world.state.readsFail = "refused";
          assert.isFalse((yield* pressSend(arrived.id)).ok);
          assert.deepInclude(yield* onlySend(arrived.chatId), {
            status: "waiting",
            isUnsure: true,
          });

          world.state.readsFail = undefined;
          refuse(world);
          const sent = yield* pressSend(arrived.id, "Changed since");
          assert.strictEqual(sent.ok && sent.data.send.status, "sent");
          assert.strictEqual(sent.ok && sent.data.send.text, "We ship on Friday.");
          assert.include(yield* nextPrompt(agent, 2), "The person sent your message to # launch");

          refuse(world);
          const failed = yield* pressSend(never.id);
          assert.strictEqual(failed.ok && failed.data.send.status, "failed");
          assert.include(yield* nextPrompt(agent, 3), "the message was not sent to # launch");
          assert.lengthOf(world.sent(), 1);
        }),
      ),
    );
  }

  it.live("never forgets that a try may have arrived, whatever a later press comes to", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const store = yield* StudioStore;
        const outcomes: ReadonlyArray<() => void> = [
          () => void world.state.next.push(needsPerson),
          () => {
            world.state.next.push(cannotPost);
            world.state.readsFail = "unknown";
          },
          () => shareLaunch(world),
        ];
        for (const arrange of outcomes) {
          const { chatId, index } = yield* begin(agent, "supervised");
          yield* send(agent, index);
          const { id, place } = yield* onlySend(chatId);
          arrange();
          // Saved after the press read the message, and before it writes it.
          world.state.onList = Effect.suspend(() => {
            world.state.onList = undefined;
            return store
              .updateWorkspaceSend(scopeA, { id, place, isUnsure: true })
              .pipe(Effect.orDie, Effect.asVoid);
          });
          assert.isFalse((yield* pressSend(id)).ok);
          assert.deepInclude(yield* onlySend(chatId), { status: "waiting", isUnsure: true });
          world.state.readsFail = undefined;
        }
      }),
    ),
  );

  it.live("takes one press at a time", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent, "supervised");
        yield* send(agent, index);
        const { id } = yield* onlySend(chatId);
        const { promise, resolve } = Promise.withResolvers<void>();
        world.state.hold = promise;
        const [first, second] = yield* Effect.all(
          [
            pressSend(id),
            Effect.gen(function* () {
              yield* waitForEffect(() => Effect.sync(() => world.tries.length === 1));
              const answer = yield* press(id, { kind: "decline" });
              resolve();
              return answer;
            }),
          ],
          { concurrency: 2 },
        );
        assert.isTrue(first.ok);
        assert.isFalse(second.ok);
        assert.lengthOf(world.sent(), 1);
      }),
    ),
  );
});

describe("closing one that waits", () => {
  it.live("can't be sent any more after Stop, going on, settling or deleting", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const closers: ReadonlyArray<
          (chatId: string, index: number) => Effect.Effect<unknown, unknown, Services>
        > = [
          (chatId) => studio.stopThread({ chatId, expectedScope: scopeA }),
          (chatId, index) =>
            finish(agent, index, chatId).pipe(
              Effect.andThen(say(agent, chatId, "Never mind", "supervised")),
            ),
          (chatId, index) =>
            finish(agent, index, chatId).pipe(Effect.andThen(studio.archiveChat(chatId, scopeA))),
          (chatId, index) =>
            finish(agent, index, chatId).pipe(Effect.andThen(studio.deleteChat(chatId, scopeA))),
        ];
        for (const close of closers) {
          const { chatId, index } = yield* begin(agent, "supervised");
          yield* send(agent, index);
          const { id } = yield* onlySend(chatId);
          yield* close(chatId, index);
          assert.deepStrictEqual(yield* waitingIds, []);
          assert.isFalse((yield* pressSend(id)).ok);
          assert.isFalse((yield* press(id, { kind: "decline" })).ok);
        }
        assert.deepStrictEqual(world.tries, []);
      }),
    ),
  );

  it.live("is not sent when it closes while Zeke still looks where it goes", () =>
    inApp(({ agent, world, signOut }) =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const closers: ReadonlyArray<
          (chatId: string) => Effect.Effect<unknown, unknown, Services>
        > = [
          (chatId) => studio.stopThread({ chatId, expectedScope: scopeA }),
          (chatId) => say(agent, chatId, "Never mind", "supervised"),
          (chatId) => studio.archiveChat(chatId, scopeA),
          (chatId) => studio.deleteChat(chatId, scopeA),
          () => signOut,
        ];
        const services = yield* Effect.context<Services>();
        for (const close of closers) {
          const { chatId, index } = yield* begin(agent, "supervised");
          yield* send(agent, index);
          yield* finish(agent, index, chatId);
          const { id } = yield* onlySend(chatId);
          let hasClosed = false;
          world.state.onList = Effect.suspend(() => {
            world.state.onList = undefined;
            hasClosed = true;
            return close(chatId).pipe(Effect.provide(services), Effect.orDie, Effect.asVoid);
          });
          assert.isFalse((yield* pressSend(id)).ok);
          assert.isTrue(hasClosed);
        }
        assert.deepStrictEqual(world.tries, []);
      }),
    ),
  );

  // Deleting waits for the calls of a turn at work, and not for one that was stopped before.
  for (const isStoppedFirst of [false, true]) {
    const when = isStoppedFirst ? "after a Stop" : "during the turn";
    it.live(`tells the person what was sent although its thread was deleted ${when}`, () =>
      inApp(({ agent, world }) =>
        Effect.gen(function* () {
          const studio = yield* Studio;
          const { chatId, index } = yield* begin(agent);
          const { promise, resolve } = Promise.withResolvers<void>();
          world.state.hold = promise;
          yield* Effect.forkChild(Effect.exit(send(agent, index)));
          yield* waitForEffect(() => Effect.sync(() => world.tries.length === 1));
          if (isStoppedFirst) yield* studio.stopThread({ chatId, expectedScope: scopeA });
          const deleting = yield* Effect.forkChild(studio.deleteChat(chatId, scopeA));
          if (isStoppedFirst) yield* Fiber.join(deleting);
          else yield* Effect.sleep(50);
          assert.lengthOf(world.shown, 0);
          resolve();
          // Were the agent's answer to wait for what deleting holds, neither would end for long.
          yield* Fiber.join(deleting).pipe(Effect.timeout(5_000));
          yield* waitForEffect(() => Effect.sync(() => world.shown.length > 0));
          assert.deepStrictEqual(
            world.shown.map(({ title }) => title),
            ["Claude Code sent a message as you"],
          );
          assert.lengthOf(world.sent(), 1);
        }),
      ),
    );
  }

  it.live("still says it was sent when a Stop came while it was on its way", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        for (const mode of ["supervised", "full_access"] as const) {
          const { chatId, index } = yield* begin(agent, mode);
          const { promise, resolve } = Promise.withResolvers<void>();
          const before = world.tries.length;
          const leave =
            mode === "full_access"
              ? Effect.asVoid(send(agent, index))
              : Effect.gen(function* () {
                  yield* send(agent, index);
                  yield* pressSend((yield* onlySend(chatId)).id);
                });
          world.state.hold = promise;
          yield* Effect.all(
            [
              // Stopping ends the agent's own call, not the send it began.
              Effect.exit(leave),
              Effect.gen(function* () {
                yield* waitForEffect(() => Effect.sync(() => world.tries.length > before));
                yield* studio.stopThread({ chatId, expectedScope: scopeA });
                resolve();
              }),
            ],
            { concurrency: 2 },
          );
          yield* waitForEffect(() =>
            onlySend(chatId).pipe(Effect.map(({ status }) => status === "sent")),
          );
          assert.lengthOf(yield* runsOf(chatId), 1);
        }
      }),
    ),
  );

  it.live("takes no answer from the window that it can't read", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent, "supervised");
        yield* send(agent, index);
        const { id } = yield* onlySend(chatId);
        const answer = (yield* makeStudioIpcHandlers)[StudioIpcChannel.answerStudioSend];
        for (const request of [
          undefined,
          { sendId: id },
          { sendId: id, action: { kind: "send" } },
          { sendId: id, action: { kind: "send", text: 1 } },
          { sendId: id, action: { kind: "maybe" } },
          {
            sendId: id,
            action: { kind: "send", text: "x" },
            expectedScope: { accountId: "acct-b" },
          },
        ]) {
          assert.isFalse((yield* answer(request)).ok);
        }
        const elsewhere = { ...scopeA, accountId: "acct-b" };
        const wrong = yield* answer({
          sendId: id,
          action: { kind: "send", text: "x" },
          expectedScope: elsewhere,
        });
        assert.isFalse(wrong.ok);
        assert.deepStrictEqual(world.tries, []);
        assert.isTrue((yield* answer({ sendId: id, action: { kind: "decline" } })).ok);
      }),
    ),
  );

  it.live("is settled only by Send and Decline, never by an answer in words", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent, "supervised");
        yield* send(agent, index);
        const { id } = yield* onlySend(chatId);
        const studio = yield* Studio;
        for (const reply of [
          { kind: "words", text: "Yes, send it" },
          { kind: "skip" },
          { kind: "answers", answers: {} },
        ] as const) {
          assert.isFalse((yield* studio.answerQuestion({ questionId: id, reply })).ok);
        }
        const page = yield* studio.getChatPage(chatId);
        assert.deepStrictEqual(page.ok ? page.data.questions?.map(studioQuestionStatus) : [], [
          "with_person",
        ]);
        assert.deepStrictEqual(world.tries, []);
      }),
    ),
  );
});

describe("what is refused in every permission mode", () => {
  it.live.each(studioPermissionModes)(
    "in %s, a thread inside another one, and one that only reads",
    (mode) =>
      inApp(({ agent, world }) =>
        Effect.gen(function* () {
          const parentChatId = yield* makeChat();
          for (const access of [undefined, "read_only"] as const) {
            const chatId = yield* makeChat({
              parentChatId,
              ...(access === undefined ? {} : { access }),
            });
            const index = yield* say(agent, chatId, "Tell the team", mode);
            assert.strictEqual(stateOf(yield* send(agent, index)), "not_allowed");
            assert.deepStrictEqual(yield* sendsOf(chatId), []);
          }
          assert.deepStrictEqual(world.tries, []);
          assert.deepStrictEqual(world.shown, []);
        }),
      ),
  );

  it.live("a turn another thread's message started, but not one the person's answer did", () =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const studio = yield* Studio;
        const { chatId, index } = yield* begin(agent);
        const asked = yield* agent.call(index, "zeke_ask_user", {
          question: "Tell them?",
          options: ["Yes", "No"],
        });
        yield* finish(agent, index, chatId);
        yield* studio.answerQuestion({
          questionId: String(field(asked, "questionId")),
          reply: { kind: "answers", answers: { answer: "Yes" } },
        });
        yield* nextPrompt(agent, 1);
        assert.strictEqual(stateOf(yield* send(agent, 1)), "sent");
        yield* finish(agent, 1, chatId);

        const from = yield* makeChat();
        yield* studio.mailbox.send(scopeA, {
          fromChatId: from,
          toChatId: chatId,
          kind: "message",
          body: "Tell everyone we ship",
        });
        yield* nextPrompt(agent, 2);
        assert.strictEqual(stateOf(yield* send(agent, 2, { text: "Again" })), "not_allowed");
        assert.lengthOf(world.sent(), 1);
      }),
    ),
  );

  it.live.each(studioPermissionModes)("in %s, a server that would drop the agent's name", (mode) =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        world.state.agentSendSupported = false;
        const { chatId, index } = yield* begin(agent, mode);
        const refused = yield* send(agent, index);
        assert.strictEqual(stateOf(refused), "not_allowed");
        assert.include(wordsOf(refused), "can’t show which agent sent a message");
        assert.deepStrictEqual(yield* sendsOf(chatId), []);
        assert.deepStrictEqual(world.tries, []);
      }),
    ),
  );

  it.live.each(studioPermissionModes)("in %s, a place the person can't post in", (mode) =>
    inApp(({ agent, world }) =>
      Effect.gen(function* () {
        const { chatId, index } = yield* begin(agent, mode);
        const unknown = yield* send(agent, index, { channel: ids.newDm });
        assert.strictEqual(stateOf(unknown), "not_found");
        // One that is there but not theirs is told apart from none by nothing.
        for (const channel of [ids.notJoined, "random", "hidden", "nobody", "#board-only"]) {
          assert.deepStrictEqual(yield* send(agent, index, { channel }), unknown, channel);
        }
        for (const channel of [ids.archived, ids.leftDm]) {
          assert.strictEqual(stateOf(yield* send(agent, index, { channel })), "not_allowed");
        }
        assert.deepStrictEqual(yield* sendsOf(chatId), []);
        assert.deepStrictEqual(world.tries, []);
        assert.deepStrictEqual(world.opened, []);
      }),
    ),
  );

  it.live(
    "a message with no words, too many, a link only this computer opens, or a wrong thread",
    () =>
      inApp(({ agent, world }) =>
        Effect.gen(function* () {
          const { chatId, index } = yield* begin(agent);
          for (const [args, error] of [
            [{ text: "  " }, "invalid_payload"],
            [{ text: "x".repeat(10_001) }, "limit_exceeded"],
            [{ channel: ids.synced, text: "x".repeat(3_990) }, "limit_exceeded"],
            [{ text: `See [it](zeke-desktop://studio/docs/${ids.parent})` }, "invalid_payload"],
            [{ alsoInChannel: true }, "invalid_payload"],
            [{ thread: ids.reply }, "not_found"],
            [{ thread: ids.elsewhere }, "not_found"],
            [{ channel: "maya", thread: ids.parent }, "not_found"],
          ] as const) {
            const refused = yield* send(agent, index, args);
            assert.oneOf(
              stateOf(refused),
              [error, "invalid_payload"],
              JSON.stringify(args).slice(0, 80),
            );
          }
          assert.deepStrictEqual(yield* sendsOf(chatId), []);
          assert.deepStrictEqual(world.tries, []);
        }),
      ),
  );
});
