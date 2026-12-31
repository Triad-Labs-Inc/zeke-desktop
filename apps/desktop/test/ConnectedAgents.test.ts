import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { IpcChannel } from "../src/ipc.ts";
import {
  ConnectedAgentsCalls,
  type ConnectedAgentsIpcHandlers,
  connectedAgentsNotices,
} from "../src/main/connectedAgents/connectedAgentsIpc.ts";
import { ServerApi } from "../src/main/ServerApi.ts";
import {
  accountsLayer,
  ada,
  json,
  makeWorld,
  requestUrl,
  scheme,
  sealForTest,
  serverAddress,
  waitForView,
} from "./accountsFakes.ts";
import { fakeAgent, fakeAgentDetails, fakeAgentList } from "./fakeConnectedAgents.ts";

/** The window's calls for connected agents, as the main process asks the server. */

const workspaceId = "11111111-1111-4111-8111-111111111111";
const conversationId = "22222222-2222-4222-8222-222222222222";

const adaWorld = (answer: (method: string, path: string) => Response | "down") => {
  const world = makeWorld();
  const token = world.server.addSession(ada);
  world.file.contents = JSON.stringify({
    version: 1,
    accounts: [{ ...ada, encryptedToken: sealForTest(token) }],
  });
  const asked: Array<{ call: string; authorization: string | null; body: unknown }> = [];
  const answering = world.server.answer;
  world.server.answer = async (input, init) => {
    const { pathname } = requestUrl(input);
    if (!pathname.includes("connected-agents")) {
      return answering(input, init);
    }
    const method = init?.method ?? "GET";
    asked.push({
      call: `${method} ${pathname}`,
      authorization: new Headers(init?.headers).get("authorization"),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    const response = answer(method, pathname);
    if (response === "down") {
      throw new TypeError("fetch failed");
    }
    return response;
  };
  return { world, token, asked };
};

const layerOf = ({ world }: ReturnType<typeof adaWorld>) =>
  ConnectedAgentsCalls.layer.pipe(
    Layer.provide(ServerApi.layer({ serverAddress, scheme, fetch: world.server.fetch })),
    Layer.provideMerge(accountsLayer(world)),
  );

const run = <A, E>(
  setup: ReturnType<typeof adaWorld>,
  use: (calls: ConnectedAgentsIpcHandlers) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    yield* waitForView((view) => view.accounts.every((account) => account.status === "signed-in"));
    return yield* use(yield* ConnectedAgentsCalls);
  }).pipe(Effect.provide(layerOf(setup)));

const agent = fakeAgent();
const list = { accountId: ada.id };
const one = { ...list, agentId: agent.id };

const ordinary404 = (): Response | "down" => new Response("Not found", { status: 404 });

describe("Connected agents in the main process", () => {
  it.effect("asks each route with the account's token, which never reaches the window", () =>
    Effect.gen(function* () {
      const setup = adaWorld((method, path) =>
        path.endsWith("/api/me/connected-agents")
          ? json(200, fakeAgentList([agent]))
          : path.includes("/dms/")
            ? json(200, { _tag: "ConnectedAgentDmSaved", isOpen: method === "PUT" })
            : path.startsWith("/api/workspaces/")
              ? json(200, { _tag: "WorkspaceConnectedAgents", enabled: false, people: 0 })
              : method === "GET"
                ? json(200, fakeAgentDetails(agent))
                : method === "DELETE"
                  ? json(200, { _tag: "ConnectedAgentEnded" })
                  : json(200, { _tag: "ConnectedAgentSaved", agent }),
      );
      const choice = { workspaces: "all", allowAgain: [workspaceId], seen: agent.seen };
      const answers = yield* run(setup, (calls) =>
        Effect.all([
          calls[IpcChannel.listConnectedAgents](list),
          calls[IpcChannel.readConnectedAgent](one),
          calls[IpcChannel.setConnectedAgentAccess]({
            ...one,
            access: { canSend: false, placesSeen: agent.placesSeen },
          }),
          calls[IpcChannel.setConnectedAgentWorkspaces]({ ...one, choice }),
          calls[IpcChannel.setConnectedAgentDm]({
            ...one,
            workspaceId,
            conversationId,
            isOpen: true,
          }),
          calls[IpcChannel.disconnectConnectedAgent](one),
          calls[IpcChannel.setWorkspaceConnectedAgents]({
            ...list,
            workspaceId,
            change: { enabled: false, people: 6 },
          }),
        ]),
      );
      assert.deepStrictEqual(answers, [
        { status: "done", value: fakeAgentList([agent]) },
        { status: "done", value: fakeAgentDetails(agent) },
        { status: "done", value: agent },
        { status: "done", value: agent },
        { status: "done", value: true },
        { status: "done", value: null },
        {
          status: "done",
          value: { _tag: "WorkspaceConnectedAgents", enabled: false, people: 0 },
        },
      ]);
      const base = `/api/me/connected-agents/${agent.id}`;
      assert.deepStrictEqual(
        setup.asked.map(({ call, body }) => [call, body]),
        [
          ["GET /api/me/connected-agents", undefined],
          [`GET ${base}`, undefined],
          [`PATCH ${base}`, { canSend: false, placesSeen: agent.placesSeen }],
          [`PUT ${base}/workspaces`, choice],
          [`PUT ${base}/workspaces/${workspaceId}/dms/${conversationId}`, undefined],
          [`DELETE ${base}`, undefined],
          [`PATCH /api/workspaces/${workspaceId}/connected-agents`, { enabled: false, people: 6 }],
        ],
      );
      assert.isTrue(
        setup.asked.every(({ authorization }) => authorization === `Bearer ${setup.token}`),
      );
      assert.notInclude(JSON.stringify(answers), setup.token);
    }),
  );

  it.effect("tells the window why there is no answer, in words for people", () =>
    Effect.gen(function* () {
      let response = ordinary404;
      const setup = adaWorld(() => response());
      yield* run(setup, (calls) =>
        Effect.gen(function* () {
          const read = calls[IpcChannel.readConnectedAgent](one);
          const refused = (status: number, tag: string) => {
            response = () => json(status, { _tag: tag, message: "Not for people." });
          };
          // Off, or a server from before the feature.
          assert.deepStrictEqual(yield* read, { status: "off" });
          refused(404, "ConnectedAgentNotFound");
          assert.deepStrictEqual(yield* read, { status: "ended" });
          refused(409, "ConnectedAgentWorkspaceChanged");
          assert.deepStrictEqual(yield* read, {
            status: "changed",
            message: connectedAgentsNotices.changed,
          });
          refused(403, "WorkspaceActionNotAllowed");
          assert.deepStrictEqual(yield* read, {
            status: "error",
            message: connectedAgentsNotices.notAllowed,
          });
          response = () => "down";
          assert.deepStrictEqual(yield* read, {
            status: "error",
            message: connectedAgentsNotices.unreachable,
          });
          response = () => json(200, { _tag: "ConnectedAgentDetails" });
          assert.deepStrictEqual(yield* read, {
            status: "error",
            message: connectedAgentsNotices.notLoaded,
          });
        }),
      );
    }),
  );

  it.effect("says the server is out of reach, not to sign in again, while it is", () =>
    Effect.gen(function* () {
      const setup = adaWorld(() => json(200, {}));
      setup.world.server.mode = "down";
      const answer = yield* Effect.gen(function* () {
        yield* waitForView((view) =>
          view.accounts.every((account) => account.status === "unreachable"),
        );
        return yield* (yield* ConnectedAgentsCalls)[IpcChannel.listConnectedAgents](list);
      }).pipe(Effect.provide(layerOf(setup)));
      assert.deepStrictEqual(answer, {
        status: "error",
        message: connectedAgentsNotices.unreachable,
      });
      assert.lengthOf(setup.asked, 0);
    }),
  );

  it.effect("asks nothing for a bad request or an account that is not here", () =>
    Effect.gen(function* () {
      const setup = adaWorld(() => json(200, {}));
      yield* run(setup, (calls) =>
        Effect.gen(function* () {
          const bad = yield* calls[IpcChannel.setConnectedAgentAccess]({
            ...one,
            access: { canSend: "yes", placesSeen: "" },
          });
          assert.strictEqual(bad.status, "error");
          const stranger = yield* calls[IpcChannel.listConnectedAgents]({ accountId: "grace" });
          assert.deepStrictEqual(stranger, {
            status: "error",
            message: connectedAgentsNotices.signedOut,
          });
        }),
      );
      assert.lengthOf(setup.asked, 0);
    }),
  );
});
