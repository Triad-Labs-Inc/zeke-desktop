import { assert, describe, it } from "@effect/vitest";
import {
  addChannelMember,
  createChannel,
  createWorkspace,
  endAgentConnection,
  findAgentWorkspace,
  findChannelAccess,
  findWorkspaceMember,
  leaveWorkspace,
  listChannelSequences,
  listMessagesBefore,
  removeChannelMember,
  sendMessage,
  setAgentConversationOpen,
  setConnectedAgentsEnabled,
  startConversation,
} from "@zeke/db";
import {
  addWorkspaceMemberForTests,
  endGuestAccessForTests,
  insertMessagesForTests,
} from "@zeke/db/testing";
import { workspaceTextNotice } from "@zeke/shared/agentWorkspaceReading";
import { Effect } from "effect";
import { answerMcp } from "../src/connectedAgents/agentMcpServer.ts";
import { makeAgentReads } from "../src/connectedAgents/agentReads.ts";
import { type AgentTool, defineAgentTool, givenText } from "../src/connectedAgents/agentTool.ts";
import { agentTools } from "../src/connectedAgents/agentTools.ts";
import {
  callTool,
  depsOf,
  listOf,
  mcpRequest,
  postMcp,
  toolAnswerOf,
  toolCall,
} from "./testAgentCalls.ts";
import { makeAda } from "./testAgentSignIn.ts";
import { createSignedInUser, deleteUser } from "./testBetterAuth.ts";
import { readJson, timeout } from "./testConnectedAgents.ts";

/**
 * What a connected agent gets from each tool, and what it never does. Every
 * call is a real one, with a real token, over the Worker's own handler.
 */

const sorted = (names: ReadonlyArray<unknown>) => names.map(String).toSorted();
const wordOf = (cursor: object) => btoa(JSON.stringify(cursor)).replace(/=+$/, "");

/** A call of each tool that needs a workspace. A new tool has to be added here. */
const callsOf = (channel: string): Readonly<Record<string, object>> => ({
  list_channels: {},
  list_members: {},
  search_messages: { query: "secret" },
  read_channel: { channel },
});

/**
 * Harbor is Bob's, and Ada is in it. She is in #general and #plans, was taken
 * out of #lost and never joined the public #never; she has a DM with Bob and
 * one with Bob and Cy. Elsewhere is Bob's alone. In each, someone said a
 * "secret". Her agent may use Harbor and Fernhill, not Marlow.
 */
const makeHarbor = (role: "member" | "guest" = "member") =>
  Effect.gen(function* () {
    const t = yield* makeAda;
    const { db } = t;
    const bob = yield* createSignedInUser(t.betterAuth, "Bob");
    const cy = yield* createSignedInUser(t.betterAuth, "Cy");
    const adaId = t.ada.user.id;
    const bobId = bob.user.id;
    const harbor = (yield* db(createWorkspace({ name: "Harbor", userId: bobId }))).id;
    const elsewhere = (yield* db(createWorkspace({ name: "Elsewhere", userId: bobId }))).id;
    yield* db(addWorkspaceMemberForTests({ workspaceId: harbor, userId: adaId, role }));
    yield* db(
      addWorkspaceMemberForTests({ workspaceId: harbor, userId: cy.user.id, role: "member" }),
    );
    const memberOf = (userId: string, workspaceId = harbor) =>
      db(findWorkspaceMember({ workspaceId, userId }));
    const accessOf = (userId: string, channelId: string, workspaceId = harbor) =>
      Effect.flatMap(memberOf(userId, workspaceId), (member) =>
        db(findChannelAccess(member, channelId)),
      );
    const say = (
      channelId: string,
      text: string,
      options: {
        readonly thread?: string;
        readonly workspaceId?: string;
        readonly sentByAgent?: string;
        readonly from?: string;
      } = {},
    ) =>
      Effect.gen(function* () {
        const access = yield* accessOf(options.from ?? bobId, channelId, options.workspaceId);
        const { message } = yield* db(
          sendMessage(access, {
            clientMessageId: crypto.randomUUID(),
            text,
            reply:
              options.thread === undefined
                ? null
                : { parentMessageId: options.thread, alsoInChannel: false },
            ...(options.sentByAgent === undefined ? {} : { sentByAgent: options.sentByAgent }),
          }),
        );
        return message.id;
      });
    const open = (name: string, visibility: "public" | "private", workspaceId = harbor) =>
      Effect.gen(function* () {
        const owner = yield* memberOf(bobId, workspaceId);
        return (yield* db(createChannel(owner, { name, visibility }))).id;
      });
    const invite = (channelId: string, userId = adaId) =>
      Effect.flatMap(accessOf(bobId, channelId), (access) => db(addChannelMember(access, userId)));
    const removeFrom = (channelId: string, userId = adaId) =>
      Effect.flatMap(accessOf(bobId, channelId), (access) =>
        db(removeChannelMember(access, userId)),
      );

    const plans = yield* open("plans", "private");
    yield* invite(plans);
    const lost = yield* open("lost", "public");
    yield* invite(lost);
    const never = yield* open("never", "public");
    const far = yield* open("far", "public", elsewhere);
    const bobInHarbor = yield* memberOf(bobId);
    const dm = (yield* db(startConversation(bobInHarbor, [adaId]))).conversation.id;
    // A guest may not share one with Cy, whom they share no channel with.
    const others = role === "guest" ? [adaId] : [adaId, cy.user.id];
    const group = (yield* db(startConversation(bobInHarbor, others))).conversation.id;
    const said = {
      plans: yield* say(plans, "secret in plans"),
      lost: yield* say(lost, "secret in lost"),
      never: yield* say(never, "secret in never"),
      dm: yield* say(dm, "secret in the DM"),
      group: yield* say(group, "secret in the group"),
      far: yield* say(far, "secret in far", { workspaceId: elsewhere }),
    };
    yield* removeFrom(lost);

    const clientId = yield* t.register;
    const { access: token } = yield* t.connect(clientId, {
      workspaces: [harbor, t.fernhill],
      send: false,
      edit: false,
    });
    const connection = yield* t.connectionTo(clientId);
    assert.isDefined(connection);
    const call = (name: string, input: object, workspace = harbor) =>
      callTool(t, token, name, { workspace, ...input });
    /** The words of every hit of a search. */
    const found = (input: object) =>
      Effect.map(call("search_messages", input), ({ data }) =>
        listOf(data["messages"]).map(({ excerpt }) => excerpt),
      );
    const setOpen = (channelId: string, isOpen: boolean) =>
      Effect.gen(function* () {
        const workspace = yield* db(findAgentWorkspace(connection, harbor));
        const access = yield* db(findChannelAccess(workspace.member, channelId));
        yield* db(setAgentConversationOpen(workspace, access, isOpen));
      });
    return {
      ...t,
      ids: { harbor, elsewhere, plans, lost, never, far, dm, group },
      said,
      adaId,
      bobId,
      cyId: cy.user.id,
      clientId,
      token,
      connection,
      memberOf,
      accessOf,
      say,
      invite,
      removeFrom,
      call,
      found,
      setOpen,
      cleanUp: Effect.gen(function* () {
        yield* deleteUser(t.betterAuth, bobId);
        yield* deleteUser(t.betterAuth, cy.user.id);
        yield* t.cleanUp;
      }),
    };
  });

describe("the list of tools", () => {
  it("has each state what it needs and name its workspace", () => {
    assert.deepStrictEqual(
      agentTools.map(({ name, needs }) => [name, needs]),
      [
        ["list_workspaces", "read"],
        ["list_channels", "read"],
        ["list_members", "read"],
        ["search_messages", "read"],
        ["read_channel", "read"],
      ],
    );
    for (const tool of agentTools) {
      assert.match(tool.name, /^[a-z]+(?:_[a-z]+)*$/);
      assert.isAbove(tool.title.length, 0);
      assert.isAbove(tool.description.length, 40, tool.name);
      if (tool.needs === "read") {
        assert.deepStrictEqual(tool.hints, {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        });
      } else {
        assert.isFalse(tool.hints.readOnlyHint, tool.name);
      }
      const takesWorkspace = "workspace" in tool.input.shape;
      assert.strictEqual(takesWorkspace, tool.name !== "list_workspaces", tool.name);
      if (takesWorkspace) {
        assert.isFalse(tool.input.safeParse({ channel: "general", query: "a" }).success, tool.name);
      }
      assert.isTrue(Object.isFrozen(tool));
    }
    assert.deepStrictEqual(
      Object.keys(callsOf("general")).toSorted(),
      agentTools
        .map(({ name }) => name)
        .filter((name) => name !== "list_workspaces")
        .toSorted(),
    );
  });
});

describe("a workspace", () => {
  it.live(
    "is closed to every tool unless the person is in it and picked it",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor();
        const every = (workspace: string, words: string) =>
          Effect.forEach(Object.entries(callsOf("general")), ([name, input]) =>
            Effect.map(t.call(name, input, workspace), ({ refused, text }) => {
              assert.isTrue(refused, name);
              assert.include(text, words, name);
              assert.notInclude(text, "secret");
              return text;
            }),
          );
        const noSuch = yield* every(crypto.randomUUID(), "There is no workspace with that ID");
        // One she is not in is told apart from none by nothing.
        assert.deepStrictEqual(yield* every(t.ids.elsewhere, "There is no workspace"), noSuch);
        assert.deepStrictEqual(yield* every("Harbor", "There is no workspace"), noSuch);
        yield* every(
          t.marlow,
          "That is not one of the workspaces picked for this agent. To add it, the person goes to Settings › Connected agents › Notes in Zeke.",
        );

        const works = Effect.forEach(Object.entries(callsOf("plans")), ([name, input]) =>
          Effect.map(t.call(name, input), ({ refused, text }) => {
            assert.isFalse(refused, `${name}: ${text}`);
            assert.include(text, workspaceTextNotice, name);
          }),
        );
        yield* works;
        const bob = yield* t.memberOf(t.bobId);
        yield* t.db(setConnectedAgentsEnabled(bob, false));
        yield* every(t.ids.harbor, "An admin turned off connected agents in that workspace");
        yield* t.db(setConnectedAgentsEnabled(bob, true));
        // On again, it is for each person to allow anew.
        yield* every(t.ids.harbor, "That is not one of the workspaces picked for this agent.");
        yield* t.connect(t.clientId, {
          workspaces: [t.ids.harbor, t.fernhill],
          send: false,
          edit: false,
        });
        yield* works;
        yield* t.db(leaveWorkspace(yield* t.memberOf(t.adaId)));
        assert.deepStrictEqual(yield* every(t.ids.harbor, "There is no workspace"), noSuch);
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "lists as those the agent can use now",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor();
        const names = Effect.map(callTool(t, t.token, "list_workspaces", {}), ({ data }) => ({
          names: sorted(listOf(data["workspaces"]).map(({ name }) => name)),
          hint: data["hint"],
        }));
        const first = yield* names;
        assert.deepStrictEqual(first.names, ["Fernhill Labs", "Harbor"]);
        // That there are others, but not which.
        assert.include(String(first.hint), "Settings › Connected agents › Notes");
        assert.notInclude(String(first.hint), "Marlow");
        yield* t.db(setConnectedAgentsEnabled(yield* t.memberOf(t.bobId), false));
        assert.deepStrictEqual((yield* names).names, ["Fernhill Labs"]);
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "is closed the moment the person disconnects the agent",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor();
        const { connection } = yield* t.db(findAgentWorkspace(t.connection, t.ids.harbor));
        assert.isFalse((yield* t.call("list_channels", {})).refused);
        yield* t.db(endAgentConnection(t.connection));
        for (const [name, input] of Object.entries(callsOf("plans"))) {
          const given = { workspace: t.ids.harbor, ...input };
          const answer = yield* postMcp(t, t.token, toolCall(name, given));
          assert.strictEqual(answer.status, 401, name);
        }
        // And when it ends after the token was checked, before the tool ran.
        const calls = Object.entries(callsOf("plans")).map(
          ([name, input]) => [name, { workspace: t.ids.harbor, ...input }] as const,
        );
        for (const [name, input] of [...calls, ["list_workspaces", {}] as const]) {
          const ended = yield* answerMcp({
            connection,
            ...depsOf(t),
            request: mcpRequest(),
            body: toolCall(name, input),
          });
          assert.strictEqual(ended, "ended", name);
        }
        yield* t.cleanUp;
      }),
    timeout,
  );
});

describe("a channel", () => {
  it.live(
    "is found only while the person is in it, and a DM only while it is open",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor();
        const { plans, lost, never, far, dm, group } = t.ids;
        const refusal = (channel: string) =>
          Effect.gen(function* () {
            const read = yield* t.call("read_channel", { channel });
            const search = yield* t.call("search_messages", { channel, query: "secret" });
            assert.isTrue(read.refused && search.refused, channel);
            assert.strictEqual(read.text, search.text);
            return read.text;
          });
        const noSuch = yield* refusal(crypto.randomUUID());
        assert.include(noSuch, "You can't read the person's DMs unless they opened one to you.");
        for (const closed of [lost, "lost", "#lost", never, "never", far, "far", dm, group]) {
          assert.strictEqual(yield* refusal(closed), noSuch);
        }
        const listed = Effect.map(t.call("list_channels", {}), ({ data }) =>
          listOf(data["channels"]).map(({ name }) => name),
        );
        assert.deepStrictEqual(sorted(yield* listed), ["#general", "#plans"]);
        assert.deepStrictEqual(yield* t.found({ query: "secret" }), ["secret in plans"]);
        assert.deepStrictEqual(yield* t.found({ from: t.bobId }), ["secret in plans"]);
        for (const name of [plans, "plans", "#Plans", ` ${plans.toUpperCase()} `]) {
          const read = yield* t.call("read_channel", { channel: name });
          assert.deepStrictEqual(
            listOf(read.data["messages"]).flatMap(({ id }) => (id === t.said.plans ? [id] : [])),
            [t.said.plans],
          );
        }

        // She opens the group, and only that.
        yield* t.setOpen(group, true);
        assert.strictEqual(yield* refusal(dm), noSuch);
        assert.deepStrictEqual(sorted(yield* listed), ["#general", "#plans", "DM with Bob, Cy"]);
        assert.deepStrictEqual(yield* t.found({ query: "secret" }), [
          "secret in the group",
          "secret in plans",
        ]);
        // One at a time: what is closed takes no place of a page and leaves no gap.
        const [first] = yield* t.found({ query: "secret", limit: 1 });
        assert.strictEqual(first, "secret in the group");
        const read = yield* t.call("read_channel", { channel: group });
        assert.include(read.text, "secret in the group");

        // Closed again while the agent works, and a channel she is taken out of.
        yield* t.setOpen(group, false);
        yield* t.removeFrom(plans);
        for (const closed of [group, plans, "plans"]) {
          assert.strictEqual(yield* refusal(closed), noSuch);
        }
        assert.deepStrictEqual(yield* t.found({ query: "secret" }), []);
        assert.deepStrictEqual(yield* listed, ["#general"]);
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "takes no thread and no cursor of elsewhere",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor();
        const refused = (name: string, input: object) =>
          Effect.map(t.call(name, input), (answer) => {
            assert.isTrue(answer.refused, JSON.stringify(input));
            assert.notInclude(answer.text, "secret");
            return answer.text;
          });
        const noSuch = yield* refused("read_channel", {
          channel: "plans",
          thread: crypto.randomUUID(),
        });
        const reply = yield* t.say(t.ids.plans, "a reply", { thread: t.said.plans });
        const { lost, never, dm, group, far } = t.said;
        for (const thread of [lost, never, dm, group, far, reply, "not an id"]) {
          assert.strictEqual(
            yield* refused("read_channel", { channel: "plans", thread }),
            noSuch,
            thread,
          );
        }

        // A cursor is only a place in what the agent may read.
        const late = { key: "2999-01-01T00:00:00.000Z", id: t.said.dm, rank: null };
        assert.deepStrictEqual(yield* t.found({ query: "secret", cursor: wordOf(late) }), [
          "secret in plans",
        ]);
        const early = { ...late, key: "2001-01-01T00:00:00.000Z" };
        assert.deepStrictEqual(yield* t.found({ query: "secret", cursor: wordOf(early) }), []);
        const nul = wordOf({ key: "\u0000", id: t.said.plans, rank: null });
        const quoted = wordOf({ key: "'; select 1; --", id: "1", rank: null });
        for (const cursor of ["nonsense", nul, quoted]) {
          yield* refused("search_messages", { query: "secret", cursor });
        }
        for (const cursor of ["nonsense", nul]) {
          yield* refused("list_members", { cursor });
        }
        for (const cursor of [t.ids.dm, t.ids.never, "nonsense"]) {
          yield* refused("list_channels", { cursor });
        }
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "reads page by page both ways, and one thread, and marks nothing as read",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor();
        const { harbor, plans } = t.ids;
        yield* t.db(
          insertMessagesForTests({
            workspaceId: harbor,
            channelId: plans,
            authorUserId: t.bobId,
            count: 6,
          }),
        );
        // Her own message, so she follows its thread and Zeke keeps what she saw of it.
        const asked = yield* t.say(plans, "What about Friday?", { from: t.adaId });
        yield* t.say(plans, "Friday works", { thread: asked, sentByAgent: "Codex" });
        yield* t.say(plans, "Then Friday", { thread: asked });
        const unread = Effect.gen(function* () {
          const ada = yield* t.memberOf(t.adaId);
          const places = yield* t.db(listChannelSequences(ada));
          const page = yield* t.db(
            listMessagesBefore(yield* t.accessOf(t.adaId, plans), { before: undefined, limit: 3 }),
          );
          return {
            place: places.find(({ channelId }) => channelId === plans),
            thread: page.messages.find(({ id }) => id === asked)?.thread,
          };
        });
        const before = yield* unread;
        assert.isAbove(before.place?.unreadCount ?? 0, 0);
        assert.strictEqual(before.thread?.lastSeenSequence, 0);

        const read = (input: object) =>
          Effect.map(t.call("read_channel", { channel: "plans", limit: 3, ...input }), (answer) => {
            assert.isFalse(answer.refused, answer.text);
            const { older, newer } = answer.data;
            return {
              data: answer.data,
              ids: listOf(answer.data["messages"]).map(({ id }) => id),
              older: typeof older === "object" && older !== null ? older : undefined,
              newer: typeof newer === "object" && newer !== null ? newer : undefined,
            };
          });
        const newest = yield* read({});
        assert.lengthOf(newest.ids, 3);
        assert.strictEqual(newest.ids[2], asked);
        assert.isDefined(newest.older);
        const back = yield* read(newest.older);
        assert.lengthOf(back.ids, 3);
        assert.isDefined(back.newer);
        assert.deepStrictEqual((yield* read(back.newer)).ids, newest.ids);

        const thread = yield* t.call("read_channel", { channel: "plans", thread: asked });
        assert.deepStrictEqual(
          listOf(thread.data["replies"]).map(({ from, text, sentByAgent }) => [
            from,
            text,
            sentByAgent,
          ]),
          [
            ["Bob", "Friday works", "Codex"],
            ["Bob", "Then Friday", undefined],
          ],
        );
        const hit = yield* t.call("search_messages", { query: "works", channel: "plans" });
        assert.strictEqual(listOf(hit.data["messages"])[0]?.["thread"], asked);
        assert.isTrue(
          (yield* t.call("read_channel", { channel: "plans", thread: asked, after: 1 })).refused,
        );

        assert.deepStrictEqual(yield* unread, before);
        assert.isNotNull((yield* t.agentOf(t.token))?.connection.lastUsedAt);
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "says when another company reads it, and which is a DM",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor();
        yield* t.setOpen(t.ids.dm, true);
        const real = makeAgentReads(depsOf(t));
        const tool = agentTools.find(({ name }) => name === "list_channels");
        const answer = yield* (
          tool?.call(
            {
              connection: t.connection,
              ...depsOf(t),
              reads: {
                ...real,
                channels: (workspace) =>
                  Effect.map(real.channels(workspace), ({ channels, conversations }) => ({
                    channels: channels.map((channel) => ({
                      ...channel,
                      slack: { channelName: channel.name, shared: channel.name === "plans" },
                    })),
                    conversations: conversations.map((conversation) => ({
                      ...conversation,
                      slackPeople: [{ id: "U1", name: "Mo", external: true, company: "Globex" }],
                    })),
                  })),
              },
            },
            { workspace: t.ids.harbor, limit: 50 },
          ) ?? Effect.die("no list_channels")
        );
        const rows = listOf(
          toolAnswerOf({ content: [answer], isError: answer.isError }).data["channels"],
        );
        assert.deepStrictEqual(
          rows
            .map((row) => [
              row["name"],
              row["kind"],
              row["anotherCompanyReadsIt"],
              row["companies"],
            ])
            .toSorted(([a], [b]) => String(a).localeCompare(String(b))),
          [
            ["#general", "channel", undefined, undefined],
            ["#plans", "channel", true, undefined],
            ["DM with Bob, Mo", "dm", true, "Globex"],
          ],
        );
        yield* t.cleanUp;
      }),
    timeout,
  );
});

describe("a search", () => {
  it.live(
    "gives every message once, page by page, and nothing of a closed DM between them",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor();
        const said = ["secret in plans"];
        for (const n of [1, 2, 3, 4]) {
          yield* t.say(t.ids.dm, `secret ${n} in the DM`);
          yield* t.say(t.ids.plans, `secret ${n}`);
          said.unshift(`secret ${n}`);
        }
        const pages: Array<ReadonlyArray<unknown>> = [];
        let cursor: unknown;
        do {
          const { data } = yield* t.call("search_messages", {
            query: "secret",
            limit: 2,
            ...(cursor === undefined ? {} : { cursor }),
          });
          pages.push(listOf(data["messages"]).map(({ excerpt }) => excerpt));
          cursor = data["next"];
        } while (cursor !== undefined && pages.length < 10);
        assert.deepStrictEqual(
          pages.map(({ length }) => length),
          [2, 2, 1],
        );
        assert.deepStrictEqual(pages.flat(), said);
        yield* t.cleanUp;
      }),
    timeout,
  );
});

describe("a DM", () => {
  it.live(
    "whose other person deleted their account is not called the person's notes",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor();
        const dan = yield* createSignedInUser(t.betterAuth, "Dan");
        yield* t.db(
          addWorkspaceMemberForTests({
            workspaceId: t.ids.harbor,
            userId: dan.user.id,
            role: "member",
          }),
        );
        const ada = yield* t.memberOf(t.adaId);
        const { conversation } = yield* t.db(startConversation(ada, [dan.user.id]));
        yield* t.say(conversation.id, "secret for Dan", { from: t.adaId });
        yield* t.setOpen(conversation.id, true);
        const names = Effect.gen(function* () {
          const list = yield* t.call("list_channels", {});
          const hits = yield* t.call("search_messages", { query: "Dan" });
          const read = yield* t.call("read_channel", { channel: conversation.id });
          return [
            ...listOf(list.data["channels"]).filter(({ kind }) => kind === "dm"),
            ...listOf(hits.data["messages"]).flatMap(({ channel }) => listOf([channel])),
            ...listOf([read.data["channel"]]),
          ].map(({ name }) => name);
        });
        assert.deepStrictEqual(
          yield* names,
          Array.from({ length: 3 }, () => "DM with Dan"),
        );
        yield* deleteUser(t.betterAuth, dan.user.id);
        assert.deepStrictEqual(
          yield* names,
          Array.from({ length: 3 }, () => "DM with someone no longer here"),
        );
        yield* t.cleanUp;
      }),
    timeout,
  );
});

describe("people", () => {
  it.live(
    "whom a guest knows only from a closed DM are not told of, by list or by mention",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor("guest");
        yield* t.invite(t.ids.plans, t.cyId);
        const ada = yield* t.memberOf(t.adaId);
        const { conversation } = yield* t.db(startConversation(ada, [t.cyId]));
        yield* t.say(t.ids.plans, `Ask <@${t.cyId}> and <@${t.bobId}>`);
        const told = Effect.gen(function* () {
          const { data } = yield* t.call("list_members", {});
          return {
            members: sorted(listOf(data["members"]).map(({ name }) => name)),
            excerpts: yield* t.found({ query: "Ask" }),
          };
        });
        const everyone = { members: ["Ada", "Bob", "Cy"], excerpts: ["Ask @Cy and @Bob"] };
        assert.deepStrictEqual(yield* told, everyone);
        yield* t.removeFrom(t.ids.plans, t.cyId);
        assert.deepStrictEqual(yield* told, {
          members: ["Ada", "Bob"],
          excerpts: ["Ask @unknown and @Bob"],
        });
        // The message itself names whom it mentions, to her in Zeke as well.
        const read = yield* t.call("read_channel", { channel: "plans" });
        assert.include(read.text, "Ask @Cy and @Bob");
        yield* t.setOpen(conversation.id, true);
        assert.deepStrictEqual(yield* told, everyone);
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "are named without their address, and a guest finds only who shares a channel",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor("guest");
        const people = Effect.map(t.call("list_members", {}), (answer) => {
          assert.notInclude(answer.text, "@test.invalid");
          return listOf(answer.data["members"]).map(({ name }) => name);
        });
        // Cy is only in a DM and channels that Ada is not in.
        assert.deepStrictEqual(sorted(yield* people), ["Ada", "Bob"]);
        assert.deepStrictEqual(yield* t.found({ query: "secret" }), ["secret in plans"]);
        yield* t.db(endGuestAccessForTests({ workspaceId: t.ids.harbor, userId: t.adaId }));
        for (const [name, input] of Object.entries(callsOf("plans"))) {
          const answer = yield* t.call(name, input);
          assert.isTrue(answer.refused, name);
          assert.include(answer.text, "There is no workspace with that ID");
        }
        yield* t.cleanUp;
      }),
    timeout,
  );

  it.live(
    "are found by name, page by page",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor();
        const one = yield* t.call("list_members", { name: "bo" });
        assert.deepStrictEqual(listOf(one.data["members"]), [
          { id: t.bobId, name: "Bob", role: "owner" },
        ]);
        const names: Array<unknown> = [];
        let cursor: unknown;
        do {
          const { data } = yield* t.call("list_members", {
            limit: 1,
            ...(cursor === undefined ? {} : { cursor }),
          });
          names.push(...listOf(data["members"]).map(({ name }) => name));
          cursor = data["next"];
        } while (cursor !== undefined && names.length < 10);
        assert.deepStrictEqual(sorted(names), ["Ada", "Bob", "Cy"]);
        yield* t.cleanUp;
      }),
    timeout,
  );
});

describe("a tool's own input", () => {
  it("can't take the place of what the access layer checks", () => {
    for (const name of ["workspace", "channel", "space", "doc", "deck", "workbook", "whiteboard"]) {
      assert.throws(
        () =>
          defineAgentTool({
            name: "try_it",
            title: "Try",
            description: "For this test.",
            needs: "read",
            input: { [name]: givenText(10).optional() },
            run: () => Effect.succeed({}),
          }),
        /takes a place or a doc by `names` alone/,
      );
    }
  });
});

describe("a tool that changes something", () => {
  it.live(
    "does nothing until the person turned it on, whatever its app asks",
    () =>
      Effect.gen(function* () {
        const t = yield* makeHarbor();
        const ran: Array<string> = [];
        const make = (needs: "send" | "edit"): AgentTool =>
          defineAgentTool({
            name: `try_${needs}`,
            title: "Try",
            description: "For this test.",
            needs,
            // A tool cannot call itself read-only here: the type has no such field.
            hints: { destructiveHint: false, idempotentHint: false, openWorldHint: false },
            input: {},
            run: () =>
              Effect.sync(() => {
                ran.push(needs);
                return {};
              }),
          });
        const tools = [make("send"), make("edit")];
        assert.isTrue(tools.every(({ hints }) => !hints.readOnlyHint));
        const attempt = (name: string) =>
          Effect.gen(function* () {
            const connection = yield* t.agentOf(t.token);
            assert.isDefined(connection);
            const answer = yield* answerMcp({
              connection: connection.connection,
              ...depsOf(t),
              request: mcpRequest(),
              body: toolCall(name, { workspace: t.ids.harbor }),
              tools,
            });
            return answer === "ended"
              ? assert.fail("The connection is live.")
              : toolAnswerOf((yield* readJson(answer))["result"]);
          });
        const send = yield* attempt("try_send");
        assert.isTrue(send.refused);
        assert.include(send.text, "Nothing was done");
        assert.include(send.text, "Settings › Connected agents › Notes");
        assert.include(send.text, "Send messages");
        assert.include((yield* attempt("try_edit")).text, "Create and edit in Spaces");
        assert.deepStrictEqual(ran, []);
        yield* t.cleanUp;
      }),
    timeout,
  );
});
