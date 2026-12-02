import { type MessagesViewEncoded, SendMessageRequest } from "@zeke/shared";
import { Effect, Schema } from "effect";
import type { Accounts } from "../src/main/accounts/Accounts.ts";
import { Cache } from "../src/main/cache/Cache.ts";
import type { Channels } from "../src/main/channels/Channels.ts";
import { Messages } from "../src/main/messages/Messages.ts";
import type { Workspaces } from "../src/main/workspaces/Workspaces.ts";
import {
  ada,
  grace,
  makeWorld,
  sealForTest,
  type TestWorld,
  waitForView,
} from "./accountsFakes.ts";
import { makeCacheFolder } from "./cacheFakes.ts";
import { installChannelRoutes, makeChannelsWorld, waitForChannels } from "./channelsFakes.ts";
import { installMemberRoutes, makeMembersWorld } from "./membersFakes.ts";
import {
  type FakeMessage,
  installMessageRoutes,
  makeMessagesWorld,
  messagesLayer,
  waitForMessages,
} from "./messagesFakes.ts";
import { makeWorkspacesWorld } from "./workspacesFakes.ts";

/**
 * A world for the tests of threads (`Threads.test.ts`,
 * `ThreadReplies.test.ts`): `Messages` over the fake server, which keeps
 * threads as the real one does, with the real local cache on SQLite
 * files, and the looks those tests share. Call `removeCacheFolders`
 * after each test.
 */

/**
 * Ada, signed in here, in the Analytical Engine, with a private #plans of
 * hers and Grace's. "general" holds Grace's "Hello" and Ada's "A question";
 * the cache lives in `folder`, shared by every start over this world.
 */
export const threadsWorld = () => {
  const folder = makeCacheFolder();
  const world = makeWorld({ cache: Cache.layer({ folder }) });
  installMemberRoutes(world.server);
  const routes = installChannelRoutes(world.server);
  const messageRoutes = installMessageRoutes(world.server, routes);
  const token = world.server.addSession(ada);
  world.file.contents = JSON.stringify({
    version: 1,
    accounts: [{ ...ada, encryptedToken: sealForTest(token) }],
  });
  const engine = world.server.addWorkspace("Analytical Engine", [
    [ada, "owner"],
    [grace, "member"],
  ]);
  const workspace = world.server.workspaces.find((candidate) => candidate.id === engine);
  if (workspace === undefined) throw new Error("No workspace");
  const general = routes.generalOf(workspace);
  const plans = routes.addChannel(engine, "plans", "private", [ada, grace], grace);
  messageRoutes.post(general, grace, "Hello");
  const question = messageRoutes.post(general, ada, "A question");
  return { folder, world, routes, messageRoutes, token, engine, general, plans, question };
};

type Services = Messages | Channels | Workspaces | Accounts | Cache;

/** One start of the app's services over `world`, running `use`. */
export const start = <A, E>(world: TestWorld, use: Effect.Effect<A, E, Services>) =>
  use.pipe(
    Effect.provide(
      messagesLayer(
        world,
        makeWorkspacesWorld(),
        makeMembersWorld(),
        makeChannelsWorld(),
        makeMessagesWorld(),
      ),
    ),
  );

/** Waits until the account and the channel on screen have loaded from the server. */
export const loadedFromServer = Effect.gen(function* () {
  yield* waitForView((view) => view.accounts.every((account) => account.status === "signed-in"));
  yield* waitForChannels((view) => view.workspace?.status === "loaded");
  return yield* waitForMessages((view) => view.channel?.status === "loaded");
});

/** Waits until the account could not be confirmed (the server is down) and the messages show. */
export const shownOffline = waitForMessages((view) => view.channel?.status === "unreachable");

export const messagesPath = (workspaceId: string, channelId: string) =>
  `/api/workspaces/${workspaceId}/channels/${channelId}/messages`;

export const repliesPath = (workspaceId: string, channelId: string, parentId: string) =>
  `${messagesPath(workspaceId, channelId)}/${parentId}/replies`;

/**
 * The queries of the `GET`s to `path`, in order, each read by position
 * without its `positions=1` (every read of the app's is by position).
 */
export const queriesTo = (world: TestWorld, path: string) =>
  world.server.requests
    .filter((request) => request.method === "GET" && request.path.split("?")[0] === path)
    .map((request) => withoutPositions(request.path.split("?")[1] ?? ""));

/** A query without its leading `positions=1`. */
export const withoutPositions = (query: string) => query.replace(/^positions=1&?/, "");

const decodeSent = Schema.decodeUnknownSync(Schema.fromJsonString(SendMessageRequest));

/** Every send to `path`, as the app sent it. */
export const sendsTo = (world: TestWorld, path: string) =>
  world.server.requests
    .filter((request) => request.method === "POST" && request.path.split("?")[0] === path)
    .map((request) => decodeSent(request.body));

export const sequencesOf = (view: MessagesViewEncoded) =>
  view.channel?.messages.map((message) => message.sequence);

export const replySequencesOf = (view: MessagesViewEncoded) =>
  view.channel?.thread?.replies.map((reply) => reply.sequence);

export const summaryOf = (view: MessagesViewEncoded, parent: FakeMessage) =>
  view.channel?.messages.find((message) => message.id === parent.id)?.thread?.replyCount;

/** Opens the thread of `parent` in the channel on screen. */
export const openThread = (engine: string, parent: FakeMessage) =>
  Effect.gen(function* () {
    yield* (yield* Messages).openThread(ada.id, engine, parent.channelId, parent.id);
  });

export const threadLoaded = waitForMessages((view) => view.channel?.thread?.status === "loaded");
