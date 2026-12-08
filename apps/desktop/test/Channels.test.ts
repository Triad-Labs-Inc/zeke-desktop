import { assert, describe, it } from "@effect/vitest";
import {
  channelPath,
  type ChannelsView,
  hideConversationPath,
  joinChannelPath,
  leaveChannelPath,
  type WorkspacesView,
} from "@zeke/shared";
import { Effect, Fiber, Ref } from "effect";
import type { Accounts } from "../src/main/accounts/Accounts.ts";
import { Channels, notices } from "../src/main/channels/Channels.ts";
import type { Members } from "../src/main/members/Members.ts";
import { Workspaces } from "../src/main/workspaces/Workspaces.ts";
import {
  ada,
  grace,
  holdRequests,
  makeWorld,
  requestUrl,
  sealForTest,
  settle,
  type TestUser,
  type TestWorld,
  waitForView,
} from "./accountsFakes.ts";
import {
  type ChannelsWorld,
  channelsLayer,
  installChannelRoutes,
  makeChannelSelectionFile,
  makeChannelsWorld,
  waitForChannels,
} from "./channelsFakes.ts";
import { installMemberRoutes, makeMembersWorld } from "./membersFakes.ts";
import { makeWorkspacesWorld, waitForWorkspaces } from "./workspacesFakes.ts";

const linus: TestUser = {
  id: "linusUserId0000000000000000000l",
  name: "Linus",
  email: "linus@test.invalid",
};

type Services = Channels | Members | Workspaces | Accounts;

const noneLoading = (view: WorkspacesView) =>
  view.accounts.every((account) => account.status !== "loading");

const channelsSettled = (view: ChannelsView) =>
  view.workspace === null || view.workspace.status !== "loading";

/** Signs `users` in on this computer, each with a session the fake server knows. */
const signedIn = (world: TestWorld, users: ReadonlyArray<TestUser>) => {
  const tokens = users.map((user) => world.server.addSession(user));
  world.file.contents = JSON.stringify({
    version: 1,
    accounts: users.map((user, index) => ({
      ...user,
      encryptedToken: sealForTest(tokens[index] ?? ""),
    })),
  });
  return tokens;
};

/**
 * Ada, signed in here, owns the Analytical Engine, with Grace as a member
 * and Linus as a guest. Besides "general" it has #design, public, with Ada
 * and Grace, and #secret, private, with Grace only. Ada is also a member
 * of Compilers, which comes later in the rail.
 */
const adaWorld = () => {
  const world = makeWorld();
  installMemberRoutes(world.server);
  const routes = installChannelRoutes(world.server);
  const [adaToken = ""] = signedIn(world, [ada]);
  const engine = world.server.addWorkspace("Analytical Engine", [
    [ada, "owner"],
    [grace, "member"],
    [linus, "guest"],
  ]);
  const compilers = world.server.addWorkspace("Compilers", [
    [grace, "owner"],
    [ada, "member"],
  ]);
  const design = routes.addChannel(engine, "design", "public", [ada, grace], grace);
  const secret = routes.addChannel(engine, "secret", "private", [grace], grace);
  return { world, routes, adaToken, engine, compilers, design, secret };
};

/** Runs `use` with the services over the worlds, once start-up has settled. */
const run = <A, E>(
  world: TestWorld,
  use: (
    channels: Channels["Service"],
    workspaces: Workspaces["Service"],
  ) => Effect.Effect<A, E, Services>,
  channelsWorld: ChannelsWorld = makeChannelsWorld(),
) =>
  Effect.gen(function* () {
    yield* waitForView((view) => view.accounts.every((account) => account.status !== "checking"));
    yield* waitForWorkspaces(noneLoading);
    yield* waitForChannels(channelsSettled);
    return yield* use(yield* Channels, yield* Workspaces);
  }).pipe(
    Effect.provide(channelsLayer(world, makeWorkspacesWorld(), makeMembersWorld(), channelsWorld)),
  );

/** The requests sent to `path` with `method`. */
const requestsTo = (world: TestWorld, method: string, path: string) =>
  world.server.requests.filter((request) => request.method === method && request.path === path);

/**
 * Holds the first answer to `path`, worked out when the request arrives,
 * until released: an answer that is already old when it lands, unlike
 * `holdRequests`, which asks the server only once released.
 */
const holdAnswer = (world: TestWorld, path: string) => {
  const answering = world.server.answer;
  const release = Promise.withResolvers<void>();
  let held = 0;
  world.server.answer = async (input, init) => {
    if (requestUrl(input).pathname !== path || held >= 1) {
      return answering(input, init);
    }
    held += 1;
    const response = await answering(input, init);
    await release.promise;
    return response;
  };
  return { release: () => release.resolve(), held: () => held };
};

/** The names of the person's channels, leaving out their conversations (see `titlesOf`). */
const namesOf = (view: ChannelsView) =>
  view.workspace?.channels
    .filter((channel) => channel.conversation === null)
    .map((channel) => channel.name);

const selectedNameOf = (view: ChannelsView) =>
  view.workspace?.channels.find((channel) => channel.id === view.workspace?.selectedChannelId)
    ?.name;

/** The people of the open channel: name, role, and whether it is the person. */
const peopleOf = (view: ChannelsView) =>
  view.workspace?.people?.people.map((person) => [person.name, person.role, person.isYou]);

describe("Loading the channels", () => {
  it.effect("loads the selected workspace's channels with the account's token", () =>
    Effect.gen(function* () {
      const { world, adaToken, engine } = adaWorld();
      const channelsWorld = makeChannelsWorld();
      const view = yield* run(world, (channels) => channels.view, channelsWorld);
      assert.strictEqual(view.workspace?.workspaceId, engine);
      assert.strictEqual(view.workspace?.status, "loaded");
      // Ada is not in #secret, so it is not listed.
      assert.deepStrictEqual(namesOf(view), ["general", "design"]);
      assert.strictEqual(selectedNameOf(view), "general");
      const loads = requestsTo(world, "GET", `/api/workspaces/${engine}/channels`);
      assert.isAbove(loads.length, 0);
      for (const request of loads) {
        assert.strictEqual(request.headers["authorization"], `Bearer ${adaToken}`);
      }
      // The window was told, and was never sent a token.
      assert.deepStrictEqual(channelsWorld.channelsViews.at(-1), view);
      assert.notInclude(JSON.stringify(channelsWorld.channelsViews), adaToken);
      // Nothing is remembered from a load.
      assert.strictEqual(channelsWorld.selection.writes, 0);
    }),
  );

  it.effect("drops an answer for a workspace that is no longer selected", () =>
    Effect.gen(function* () {
      const { world, engine, compilers } = adaWorld();
      const view = yield* run(world, (channels, workspaces) =>
        Effect.gen(function* () {
          const held = holdRequests(world, `/api/workspaces/${engine}/channels`);
          const refreshing = yield* Effect.forkChild(channels.refresh);
          yield* waitForChannels(() => held.held() === 1);
          yield* workspaces.select(ada.id, compilers);
          yield* waitForChannels(
            (current) => current.workspace?.workspaceId === compilers && channelsSettled(current),
          );
          held.release();
          yield* Fiber.join(refreshing);
          return yield* channels.view;
        }),
      );
      assert.strictEqual(view.workspace?.workspaceId, compilers);
      assert.deepStrictEqual(namesOf(view), ["general"]);
    }),
  );

  it.effect("keeps the list it had, as unreachable, when a load fails", () =>
    Effect.gen(function* () {
      const { world } = adaWorld();
      const view = yield* run(world, (channels) =>
        Effect.gen(function* () {
          world.server.mode = "unavailable";
          yield* channels.refresh;
          return yield* channels.view;
        }),
      );
      assert.strictEqual(view.workspace?.status, "unreachable");
      assert.deepStrictEqual(namesOf(view), ["general", "design"]);
      // A refresh shows no notice: the window calls it whenever it gets focus.
      assert.isNull(view.notice);
    }),
  );

  it.effect("sends no token while the account is not signed in, and loads nothing", () =>
    Effect.gen(function* () {
      const world = makeWorld();
      installMemberRoutes(world.server);
      installChannelRoutes(world.server);
      signedIn(world, [ada]);
      world.server.addWorkspace("Analytical Engine", [[ada, "owner"]]);
      // The token the app holds is no longer valid on the server.
      world.server.sessions.clear();
      const view = yield* run(world, (channels) => channels.view);
      assert.isNull(view.workspace);
      assert.deepStrictEqual(
        world.server.requests.filter((request) => request.path.includes("/channels")),
        [],
      );
    }),
  );

  it.effect("takes the workspace out of the rail when the server says it is gone", () =>
    Effect.gen(function* () {
      const { world, engine } = adaWorld();
      const [channelsView, workspacesView] = yield* run(world, (channels, workspaces) =>
        Effect.gen(function* () {
          world.server.workspaces
            .find((workspace) => workspace.id === engine)
            ?.roles.delete(ada.id);
          yield* channels.refresh;
          yield* waitForWorkspaces((view) => view.selected?.workspaceId !== engine);
          return [yield* channels.view, yield* workspaces.view] as const;
        }),
      );
      assert.strictEqual(channelsView.notice, notices.noLongerIn("Analytical Engine"));
      assert.notInclude(
        workspacesView.accounts.flatMap((list) => list.workspaces.map((workspace) => workspace.id)),
        engine,
      );
    }),
  );
});

describe("Selecting a channel", () => {
  it.effect("remembers it per workspace, and only when the person chooses", () =>
    Effect.gen(function* () {
      const { world, engine, compilers, design } = adaWorld();
      const channelsWorld = makeChannelsWorld();
      const view = yield* run(
        world,
        (channels, workspaces) =>
          Effect.gen(function* () {
            yield* channels.select(ada.id, engine, design.id);
            yield* workspaces.select(ada.id, compilers);
            yield* waitForChannels(
              (current) => current.workspace?.workspaceId === compilers && channelsSettled(current),
            );
            yield* workspaces.select(ada.id, engine);
            return yield* waitForChannels(
              (current) => current.workspace?.workspaceId === engine && channelsSettled(current),
            );
          }),
        channelsWorld,
      );
      assert.strictEqual(selectedNameOf(view), "design");
      assert.strictEqual(channelsWorld.selection.writes, 1);
      assert.deepStrictEqual(JSON.parse(channelsWorld.selection.contents ?? ""), {
        version: 1,
        selected: [{ accountId: ada.id, workspaceId: engine, channelId: design.id }],
      });
    }),
  );

  it.effect("opens on the remembered channel after a restart", () =>
    Effect.gen(function* () {
      const { world, engine, design } = adaWorld();
      const selection = makeChannelSelectionFile(
        JSON.stringify({
          version: 1,
          selected: [{ accountId: ada.id, workspaceId: engine, channelId: design.id }],
        }),
      );
      const view = yield* run(world, (channels) => channels.view, makeChannelsWorld({ selection }));
      assert.strictEqual(selectedNameOf(view), "design");
      assert.strictEqual(selection.writes, 0);
    }),
  );

  it.effect("falls back to general when the remembered channel is gone", () =>
    Effect.gen(function* () {
      const { world, engine, secret } = adaWorld();
      const selection = makeChannelSelectionFile(
        JSON.stringify({
          version: 1,
          selected: [{ accountId: ada.id, workspaceId: engine, channelId: secret.id }],
        }),
      );
      const view = yield* run(world, (channels) => channels.view, makeChannelsWorld({ selection }));
      assert.strictEqual(selectedNameOf(view), "general");
      // The remembered choice is not overwritten by a load.
      assert.strictEqual(selection.writes, 0);
    }),
  );

  it.effect("treats an unreadable file as nothing remembered", () =>
    Effect.gen(function* () {
      const { world } = adaWorld();
      const selection = makeChannelSelectionFile("{ not json");
      const view = yield* run(world, (channels) => channels.view, makeChannelsWorld({ selection }));
      assert.strictEqual(selectedNameOf(view), "general");
    }),
  );

  it.effect("does nothing for a channel the person is not in, or another workspace", () =>
    Effect.gen(function* () {
      const { world, engine, compilers, secret, design } = adaWorld();
      const channelsWorld = makeChannelsWorld();
      const view = yield* run(
        world,
        (channels) =>
          Effect.gen(function* () {
            yield* channels.select(ada.id, engine, secret.id);
            yield* channels.select(ada.id, compilers, design.id);
            return yield* channels.view;
          }),
        channelsWorld,
      );
      assert.strictEqual(selectedNameOf(view), "general");
      assert.strictEqual(channelsWorld.selection.writes, 0);
    }),
  );
});

const favoritesOf = (view: ChannelsView) =>
  view.workspace?.channels
    .filter((channel) => channel.isFavorite === true)
    .map((channel) => channel.name);

describe("Channel actions", () => {
  it.effect("creates a channel, selects it and remembers it", () =>
    Effect.gen(function* () {
      const { world, engine, routes } = adaWorld();
      const channelsWorld = makeChannelsWorld();
      const view = yield* run(
        world,
        (channels) =>
          Effect.gen(function* () {
            yield* channels.create(ada.id, engine, "ideas", "private");
            return yield* channels.view;
          }),
        channelsWorld,
      );
      assert.deepStrictEqual(namesOf(view), ["general", "design", "ideas"]);
      assert.strictEqual(selectedNameOf(view), "ideas");
      const created = routes.channels.find((channel) => channel.name === "ideas");
      assert.strictEqual(created?.visibility, "private");
      assert.strictEqual(channelsWorld.selection.writes, 1);
      const request = requestsTo(world, "POST", `/api/workspaces/${engine}/channels`)[0];
      assert.strictEqual(request?.body, '{"name":"ideas","visibility":"private"}');
      assert.isNull(view.notice);
    }),
  );

  it.effect("says plainly when the name is taken, and changes nothing", () =>
    Effect.gen(function* () {
      const { world, engine } = adaWorld();
      const channelsWorld = makeChannelsWorld();
      const view = yield* run(
        world,
        (channels) =>
          Effect.gen(function* () {
            // A private channel's name counts too.
            yield* channels.create(ada.id, engine, "secret", "public");
            return yield* channels.view;
          }),
        channelsWorld,
      );
      assert.strictEqual(view.notice, notices.nameTaken);
      assert.deepStrictEqual(namesOf(view), ["general", "design"]);
      assert.strictEqual(channelsWorld.selection.writes, 0);
    }),
  );

  it.effect("renames a channel", () =>
    Effect.gen(function* () {
      const { world, engine, design } = adaWorld();
      const view = yield* run(world, (channels) =>
        Effect.gen(function* () {
          yield* channels.rename(ada.id, engine, design.id, "art");
          return yield* channels.view;
        }),
      );
      assert.deepStrictEqual(namesOf(view), ["general", "art"]);
    }),
  );

  it.effect("saves a channel's description trimmed, and a blank one as none", () =>
    Effect.gen(function* () {
      const { world, engine, design } = adaWorld();
      const [described, cleared] = yield* run(world, (channels) =>
        Effect.gen(function* () {
          yield* channels.setDescription(ada.id, engine, design.id, "  Drawings  ");
          const afterSave = yield* channels.view;
          yield* channels.setDescription(ada.id, engine, design.id, null);
          return [afterSave, yield* channels.view] as const;
        }),
      );
      const descriptionOf = (view: ChannelsView) =>
        view.workspace?.channels.find((channel) => channel.id === design.id)?.description;
      assert.strictEqual(descriptionOf(described), "Drawings");
      assert.isNull(descriptionOf(cleared) ?? null);
      assert.isNull(cleared.notice);
      const [first] = requestsTo(
        world,
        "PUT",
        `/api/workspaces/${engine}/channels/${design.id}/description`,
      );
      assert.strictEqual(first?.body, '{"description":"Drawings"}');
    }),
  );

  it.effect("archives a channel and brings it back", () =>
    Effect.gen(function* () {
      const { world, engine, design } = adaWorld();
      const [archived, active] = yield* run(world, (channels) =>
        Effect.gen(function* () {
          yield* channels.setArchived(ada.id, engine, design.id, true);
          const afterArchive = yield* channels.view;
          yield* channels.setArchived(ada.id, engine, design.id, false);
          return [afterArchive, yield* channels.view] as const;
        }),
      );
      const archivedAtOf = (view: ChannelsView) =>
        view.workspace?.channels.find((channel) => channel.id === design.id)?.archivedAt;
      assert.isDefined(archivedAtOf(archived) ?? undefined);
      assert.isNull(archivedAtOf(active) ?? null);
      assert.isNull(active.notice);
      assert.deepStrictEqual(
        requestsTo(world, "PUT", `/api/workspaces/${engine}/channels/${design.id}/archive`).map(
          (request) => request.body,
        ),
        ['{"archived":true}', '{"archived":false}'],
      );
    }),
  );

  it.effect("shows the server's refusal to archive #general as the notice", () =>
    Effect.gen(function* () {
      const { world, engine } = adaWorld();
      const [view, generalId] = yield* run(world, (channels) =>
        Effect.gen(function* () {
          const before = yield* channels.view;
          const id =
            before.workspace?.channels.find((channel) => channel.name === "general")?.id ?? "";
          yield* channels.setArchived(ada.id, engine, id, true);
          return [yield* channels.view, id] as const;
        }),
      );
      assert.isNotNull(view.notice);
      assert.notStrictEqual(generalId, "");
      const shown = view.workspace?.channels.find((channel) => channel.id === generalId);
      assert.isNull(shown?.archivedAt ?? null);
    }),
  );

  it.effect("stars and unstars a channel at once, and the next load agrees", () =>
    Effect.gen(function* () {
      const { world, engine, design } = adaWorld();
      const [starred, reloaded, unstarred] = yield* run(world, (channels) =>
        Effect.gen(function* () {
          yield* channels.setFavorite(ada.id, engine, design.id, true);
          const afterStar = yield* channels.view;
          yield* channels.refresh;
          const afterLoad = yield* channels.view;
          yield* channels.setFavorite(ada.id, engine, design.id, false);
          return [afterStar, afterLoad, yield* channels.view] as const;
        }),
      );
      assert.deepStrictEqual(favoritesOf(starred), ["design"]);
      assert.deepStrictEqual(favoritesOf(reloaded), ["design"]);
      assert.deepStrictEqual(favoritesOf(unstarred), []);
      assert.isNull(unstarred.notice);
      assert.lengthOf(
        requestsTo(world, "PUT", `/api/workspaces/${engine}/channels/${design.id}/favorite`),
        2,
      );
    }),
  );

  it.effect("puts a star back, with the notice, when the server cannot be reached", () =>
    Effect.gen(function* () {
      const { world, engine, design } = adaWorld();
      const view = yield* run(world, (channels) =>
        Effect.gen(function* () {
          world.server.mode = "down";
          yield* channels.setFavorite(ada.id, engine, design.id, true);
          return yield* channels.view;
        }),
      );
      assert.strictEqual(view.notice, notices.unreachable);
      assert.isFalse(
        view.workspace?.channels.find((channel) => channel.id === design.id)?.isFavorite === true,
      );
    }),
  );

  it.effect("browses the public channels, joins one, selects it and remembers it", () =>
    Effect.gen(function* () {
      const { world, engine, routes } = adaWorld();
      const lounge = routes.addChannel(engine, "lounge", "public", [grace], grace);
      const channelsWorld = makeChannelsWorld();
      const [browsed, joined] = yield* run(
        world,
        (channels) =>
          Effect.gen(function* () {
            yield* channels.browse(ada.id, engine);
            const before = yield* channels.view;
            yield* channels.join(ada.id, engine, lounge.id);
            return [before, yield* channels.view] as const;
          }),
        channelsWorld,
      );
      assert.deepStrictEqual(
        browsed.workspace?.browse?.channels.map((channel) => [channel.name, channel.isInChannel]),
        [
          ["design", true],
          ["general", true],
          ["lounge", false],
        ],
      );
      assert.deepStrictEqual(namesOf(joined), ["general", "design", "lounge"]);
      assert.strictEqual(selectedNameOf(joined), "lounge");
      // Browse now offers Open for it.
      assert.isTrue(
        joined.workspace?.browse?.channels.find((channel) => channel.id === lounge.id)?.isInChannel,
      );
      assert.strictEqual(channelsWorld.selection.writes, 1);
    }),
  );

  it.effect("leaves a channel; the selection moves on to general, with no notice", () =>
    Effect.gen(function* () {
      const { world, engine, design } = adaWorld();
      const channelsWorld = makeChannelsWorld();
      const view = yield* run(
        world,
        (channels) =>
          Effect.gen(function* () {
            yield* channels.select(ada.id, engine, design.id);
            yield* channels.leave(ada.id, engine, design.id);
            return yield* channels.view;
          }),
        channelsWorld,
      );
      assert.deepStrictEqual(namesOf(view), ["general"]);
      assert.strictEqual(selectedNameOf(view), "general");
      assert.isNull(view.notice);
      // Only the choice was written, not the leave.
      assert.strictEqual(channelsWorld.selection.writes, 1);
      const request = requestsTo(
        world,
        "POST",
        `/api/workspaces/${engine}/channels/${design.id}/leave`,
      )[0];
      assert.strictEqual(request?.headers["content-type"], "application/json");
    }),
  );

  it.effect("loads a channel's people, adds and removes one, and keeps the count", () =>
    Effect.gen(function* () {
      const { world, engine, design } = adaWorld();
      const [loaded, added, removed] = yield* run(world, (channels) =>
        Effect.gen(function* () {
          yield* channels.loadPeople(ada.id, engine, design.id);
          const first = yield* channels.view;
          yield* channels.addPerson(ada.id, engine, design.id, linus.id);
          const second = yield* channels.view;
          yield* channels.removePerson(ada.id, engine, design.id, grace.id);
          return [first, second, yield* channels.view] as const;
        }),
      );
      assert.strictEqual(loaded.workspace?.people?.channelId, design.id);
      assert.deepStrictEqual(peopleOf(loaded), [
        ["Ada", "owner", true],
        ["Grace", "member", false],
      ]);
      assert.deepStrictEqual(peopleOf(added), [
        ["Ada", "owner", true],
        ["Grace", "member", false],
        ["Linus", "guest", false],
      ]);
      assert.deepStrictEqual(peopleOf(removed), [
        ["Ada", "owner", true],
        ["Linus", "guest", false],
      ]);
      const designOf = (view: ChannelsView) =>
        view.workspace?.channels.find((channel) => channel.id === design.id);
      assert.strictEqual(designOf(removed)?.memberCount, 2);
    }),
  );

  it.effect("does nothing when the window names a workspace that is not on screen", () =>
    Effect.gen(function* () {
      const { world, engine, compilers, design } = adaWorld();
      const view = yield* run(world, (channels, workspaces) =>
        Effect.gen(function* () {
          yield* workspaces.select(ada.id, compilers);
          yield* waitForChannels((current) => current.workspace?.workspaceId === compilers);
          yield* channels.leave(ada.id, engine, design.id);
          yield* channels.rename(ada.id, engine, design.id, "art");
          return yield* channels.view;
        }),
      );
      assert.strictEqual(view.workspace?.workspaceId, compilers);
      assert.deepStrictEqual(
        world.server.requests
          .filter((request) => request.method !== "GET")
          .map((request) => request.path),
        [],
      );
    }),
  );

  it.effect("answers ChannelNotFound by taking the channel away, with a notice", () =>
    Effect.gen(function* () {
      const { world, engine, routes } = adaWorld();
      const plans = routes.addChannel(engine, "plans", "private", [ada, grace], grace);
      const channelsWorld = makeChannelsWorld();
      const view = yield* run(
        world,
        (channels) =>
          Effect.gen(function* () {
            yield* channels.select(ada.id, engine, plans.id);
            // Grace removes Ada from the private #plans elsewhere.
            plans.members.delete(ada.id);
            yield* channels.rename(ada.id, engine, plans.id, "later");
            return yield* channels.view;
          }),
        channelsWorld,
      );
      assert.strictEqual(view.notice, notices.channelGone({ kind: "channel", name: "#plans" }));
      assert.deepStrictEqual(namesOf(view), ["general", "design"]);
      assert.strictEqual(selectedNameOf(view), "general");
    }),
  );

  it.effect("shows a refusal as a plain notice and loads the list again", () =>
    Effect.gen(function* () {
      const { world, compilers, routes } = adaWorld();
      // Ada is a member of Compilers, and Grace created #core there.
      const core = routes.addChannel(compilers, "core", "public", [ada, grace], grace);
      const view = yield* run(world, (channels, workspaces) =>
        Effect.gen(function* () {
          yield* workspaces.select(ada.id, compilers);
          yield* waitForChannels(
            (current) => current.workspace?.workspaceId === compilers && channelsSettled(current),
          );
          yield* channels.rename(ada.id, compilers, core.id, "kernel");
          return yield* channels.view;
        }),
      );
      assert.strictEqual(view.notice, notices.notAllowed);
      assert.deepStrictEqual(namesOf(view), ["general", "core"]);
    }),
  );

  it.effect("says when the server cannot be reached", () =>
    Effect.gen(function* () {
      const { world, engine } = adaWorld();
      const view = yield* run(world, (channels) =>
        Effect.gen(function* () {
          world.server.mode = "down";
          yield* channels.create(ada.id, engine, "ideas", "public");
          return yield* channels.view;
        }),
      );
      assert.strictEqual(view.notice, notices.unreachable);
    }),
  );

  it.effect("loads the people again when a removal is refused because they are gone", () =>
    Effect.gen(function* () {
      const { world, engine, design } = adaWorld();
      const view = yield* run(world, (channels) =>
        Effect.gen(function* () {
          yield* channels.loadPeople(ada.id, engine, design.id);
          // Someone else removes Grace from #design meanwhile.
          design.members.delete(grace.id);
          yield* channels.removePerson(ada.id, engine, design.id, grace.id);
          return yield* channels.view;
        }),
      );
      assert.strictEqual(view.notice, notices.personGone);
      assert.deepStrictEqual(peopleOf(view), [["Ada", "owner", true]]);
    }),
  );

  it.effect("loads a channel's people quietly, keeping the notice on screen", () =>
    Effect.gen(function* () {
      const { world, engine, design } = adaWorld();
      const view = yield* run(world, (channels) =>
        Effect.gen(function* () {
          yield* channels.loadPeople(ada.id, engine, design.id);
          design.members.delete(grace.id);
          // The refusal leaves a notice, which the quiet load must not clear.
          yield* channels.removePerson(ada.id, engine, design.id, grace.id);
          design.members.add(grace.id);
          yield* channels.loadPeopleQuietly(ada.id, engine, design.id);
          return yield* channels.view;
        }),
      );
      assert.strictEqual(view.notice, notices.personGone);
      assert.deepStrictEqual(peopleOf(view), [
        ["Ada", "owner", true],
        ["Grace", "member", false],
      ]);
    }),
  );

  it.effect("repairs nothing in another workspace after a refused removal", () =>
    Effect.gen(function* () {
      const { world, engine, compilers, design } = adaWorld();
      const view = yield* run(world, (channels, workspaces) =>
        Effect.gen(function* () {
          yield* channels.loadPeople(ada.id, engine, design.id);
          // Someone else removes Grace from #design meanwhile.
          design.members.delete(grace.id);
          // The list load that follows the refusal waits until the person
          // has switched to Compilers.
          const held = holdRequests(world, `/api/workspaces/${engine}/channels`, { count: 1 });
          const removing = yield* Effect.forkChild(
            channels.removePerson(ada.id, engine, design.id, grace.id),
          );
          yield* waitForChannels(() => held.held() === 1);
          yield* workspaces.select(ada.id, compilers);
          yield* waitForChannels(
            (current) => current.workspace?.workspaceId === compilers && channelsSettled(current),
          );
          held.release();
          yield* Fiber.join(removing);
          return yield* channels.view;
        }),
      );
      assert.deepStrictEqual(
        requestsTo(world, "GET", `/api/workspaces/${compilers}/channels/${design.id}/members`),
        [],
      );
      assert.strictEqual(view.workspace?.workspaceId, compilers);
      assert.isNull(view.notice);
    }),
  );

  it.effect("keeps another channel's people on screen after a refused removal", () =>
    Effect.gen(function* () {
      const { world, engine, design } = adaWorld();
      const [generalId, view] = yield* run(world, (channels) =>
        Effect.gen(function* () {
          yield* channels.loadPeople(ada.id, engine, design.id);
          design.members.delete(grace.id);
          // The list load that follows the refusal waits until the person
          // has opened the people of "general".
          const held = holdRequests(world, `/api/workspaces/${engine}/channels`, { count: 1 });
          const removing = yield* Effect.forkChild(
            channels.removePerson(ada.id, engine, design.id, grace.id),
          );
          yield* waitForChannels(() => held.held() === 1);
          const general = (yield* channels.view).workspace?.channels.find(
            (channel) => channel.isGeneral,
          );
          yield* channels.loadPeople(ada.id, engine, general?.id ?? "");
          held.release();
          yield* Fiber.join(removing);
          return [general?.id, yield* channels.view] as const;
        }),
      );
      assert.strictEqual(view.workspace?.people?.channelId, generalId);
      assert.deepStrictEqual(peopleOf(view), [
        ["Ada", "owner", true],
        ["Grace", "member", false],
      ]);
    }),
  );

  it.effect("does not let an older list answer bring back a channel just left", () =>
    Effect.gen(function* () {
      const { world, engine, design } = adaWorld();
      const [left, after] = yield* run(world, (channels) =>
        Effect.gen(function* () {
          yield* channels.select(ada.id, engine, design.id);
          // A refresh is answered while Ada is still in #design, but the
          // answer lands only after she left.
          const held = holdAnswer(world, `/api/workspaces/${engine}/channels`);
          const refreshing = yield* Effect.forkChild(channels.refresh);
          yield* waitForChannels(() => held.held() === 1);
          yield* channels.leave(ada.id, engine, design.id);
          const leftView = yield* channels.view;
          held.release();
          yield* Fiber.join(refreshing);
          return [leftView, yield* channels.view] as const;
        }),
      );
      assert.deepStrictEqual(namesOf(left), ["general"]);
      assert.deepStrictEqual(namesOf(after), ["general"]);
      assert.strictEqual(selectedNameOf(after), "general");
    }),
  );

  it.effect("drops an action's answer that arrives after the person switched workspace", () =>
    Effect.gen(function* () {
      const { world, engine, compilers, design } = adaWorld();
      const [before, after] = yield* run(world, (channels, workspaces) =>
        Effect.gen(function* () {
          const renaming = holdRequests(world, `/api/workspaces/${engine}/channels/${design.id}`);
          // "general" cannot be left, so this one is refused.
          const general = (yield* channels.view).workspace?.channels.find(
            (channel) => channel.isGeneral,
          );
          const leaving = holdRequests(
            world,
            `/api/workspaces/${engine}/channels/${general?.id}/leave`,
          );
          const rename = yield* Effect.forkChild(channels.rename(ada.id, engine, design.id, "art"));
          const leave = yield* Effect.forkChild(channels.leave(ada.id, engine, general?.id ?? ""));
          yield* waitForChannels(() => renaming.held() === 1 && leaving.held() === 1);
          yield* workspaces.select(ada.id, compilers);
          const switched = yield* waitForChannels(
            (current) => current.workspace?.workspaceId === compilers && channelsSettled(current),
          );
          renaming.release();
          leaving.release();
          yield* Fiber.join(rename);
          yield* Fiber.join(leave);
          return [switched, yield* channels.view] as const;
        }),
      );
      assert.deepStrictEqual(after, before);
      assert.isNull(after.notice);
    }),
  );

  it.effect("drops a late people answer for a channel the dialog moved away from", () =>
    Effect.gen(function* () {
      const { world, engine, design } = adaWorld();
      const view = yield* run(world, (channels) =>
        Effect.gen(function* () {
          const held = holdRequests(
            world,
            `/api/workspaces/${engine}/channels/${design.id}/members`,
          );
          const loading = yield* Effect.forkChild(channels.loadPeople(ada.id, engine, design.id));
          yield* waitForChannels(() => held.held() === 1);
          const general = (yield* channels.view).workspace?.channels.find(
            (channel) => channel.isGeneral,
          );
          yield* channels.loadPeople(ada.id, engine, general?.id ?? "");
          held.release();
          yield* Fiber.join(loading);
          return [general?.id, yield* channels.view] as const;
        }),
      );
      const [generalId, after] = view;
      assert.strictEqual(after.workspace?.people?.channelId, generalId);
      // Everyone but the guest is in "general".
      assert.deepStrictEqual(peopleOf(after), [
        ["Ada", "owner", true],
        ["Grace", "member", false],
      ]);
    }),
  );

  it.effect("a 401 asks the accounts to be checked again and drops nothing here", () =>
    Effect.gen(function* () {
      const { world, engine, design } = adaWorld();
      const view = yield* run(world, (channels) =>
        Effect.gen(function* () {
          const checksBefore = requestsTo(world, "GET", "/api/me").length;
          const answering = world.server.answer;
          world.server.answer = async (input, init) =>
            init?.method === "PATCH" ? new Response("{}", { status: 401 }) : answering(input, init);
          yield* channels.rename(ada.id, engine, design.id, "art");
          yield* waitForView(() => requestsTo(world, "GET", "/api/me").length > checksBefore);
          return yield* channels.view;
        }),
      );
      assert.strictEqual(view.notice, notices.signInAgain);
      assert.strictEqual(view.workspace?.workspaceId, engine);
      assert.deepStrictEqual(namesOf(view), ["general", "design"]);
    }),
  );
});

describe("Viewing a channel without joining it", () => {
  it.effect("shows a public channel from Browse, unremembered, until the person joins it", () =>
    Effect.gen(function* () {
      const { world, engine, routes } = adaWorld();
      const lounge = routes.addChannel(engine, "lounge", "public", [grace], grace);
      const channelsWorld = makeChannelsWorld();
      const [viewed, writesWhileViewing, writesBeforeJoin, joined] = yield* run(
        world,
        (channels) =>
          Effect.gen(function* () {
            yield* channels.browse(ada.id, engine);
            assert.isTrue(yield* channels.viewChannel(ada.id, engine, lounge.id));
            const viewing = yield* channels.view;
            const sent = world.server.requests.filter((request) => request.method !== "GET");
            const written = channelsWorld.selection.writes;
            yield* channels.join(ada.id, engine, lounge.id);
            return [viewing, sent, written, yield* channels.view] as const;
          }),
        channelsWorld,
      );
      assert.strictEqual(viewed.workspace?.selectedChannelId, lounge.id);
      assert.strictEqual(viewed.workspace?.viewedChannel?.name, "lounge");
      assert.isFalse(viewed.workspace?.viewedChannel?.isInChannel);
      assert.deepStrictEqual(namesOf(viewed), ["general", "design"]);
      // Viewing sends nothing and remembers nothing.
      assert.deepStrictEqual(writesWhileViewing, []);
      assert.strictEqual(writesBeforeJoin, 0);
      assert.isNull(joined.workspace?.viewedChannel);
      assert.deepStrictEqual(namesOf(joined), ["general", "design", "lounge"]);
      assert.strictEqual(selectedNameOf(joined), "lounge");
      assert.strictEqual(channelsWorld.selection.writes, 1);
    }),
  );

  it.effect("stops viewing when the person selects one of their channels", () =>
    Effect.gen(function* () {
      const { world, engine, routes, design } = adaWorld();
      const lounge = routes.addChannel(engine, "lounge", "public", [grace], grace);
      const view = yield* run(world, (channels) =>
        Effect.gen(function* () {
          yield* channels.browse(ada.id, engine);
          yield* channels.viewChannel(ada.id, engine, lounge.id);
          yield* channels.select(ada.id, engine, design.id);
          return yield* channels.view;
        }),
      );
      assert.isNull(view.workspace?.viewedChannel);
      assert.strictEqual(selectedNameOf(view), "design");
    }),
  );

  it.effect("remembers it when a load shows the person joined it elsewhere", () =>
    Effect.gen(function* () {
      const { world, engine, routes } = adaWorld();
      const lounge = routes.addChannel(engine, "lounge", "public", [grace], grace);
      const channelsWorld = makeChannelsWorld();
      const view = yield* run(
        world,
        (channels) =>
          Effect.gen(function* () {
            yield* channels.browse(ada.id, engine);
            yield* channels.viewChannel(ada.id, engine, lounge.id);
            // Ada joins #lounge on another computer.
            lounge.members.add(ada.id);
            yield* channels.refresh;
            return yield* channels.view;
          }),
        channelsWorld,
      );
      assert.isNull(view.workspace?.viewedChannel);
      assert.strictEqual(selectedNameOf(view), "lounge");
      assert.deepStrictEqual(JSON.parse(channelsWorld.selection.contents ?? ""), {
        version: 1,
        selected: [{ accountId: ada.id, workspaceId: engine, channelId: lounge.id }],
      });
    }),
  );

  it.effect("shows the new name of a channel being viewed, renamed elsewhere, at a refresh", () =>
    Effect.gen(function* () {
      const { world, engine, routes } = adaWorld();
      const lounge = routes.addChannel(engine, "lounge", "public", [grace], grace);
      const view = yield* run(world, (channels) =>
        Effect.gen(function* () {
          yield* channels.browse(ada.id, engine);
          yield* channels.viewChannel(ada.id, engine, lounge.id);
          // Grace renames #lounge; Ada's own list does not carry it.
          lounge.name = "parlour";
          yield* channels.refresh;
          return yield* channels.view;
        }),
      );
      assert.strictEqual(view.workspace?.selectedChannelId, lounge.id);
      assert.strictEqual(view.workspace?.viewedChannel?.name, "parlour");
    }),
  );

  it.effect("does nothing for a channel Browse does not offer", () =>
    Effect.gen(function* () {
      const { world, engine, compilers, routes, design, secret } = adaWorld();
      const lounge = routes.addChannel(engine, "lounge", "public", [grace], grace);
      const view = yield* run(world, (channels) =>
        Effect.gen(function* () {
          // Browse is not open yet.
          assert.isFalse(yield* channels.viewChannel(ada.id, engine, lounge.id));
          yield* channels.browse(ada.id, engine);
          // One Ada is in, a private one, and another workspace.
          assert.isFalse(yield* channels.viewChannel(ada.id, engine, design.id));
          assert.isFalse(yield* channels.viewChannel(ada.id, engine, secret.id));
          assert.isFalse(yield* channels.viewChannel(ada.id, compilers, lounge.id));
          return yield* channels.view;
        }),
      );
      assert.isNull(view.workspace?.viewedChannel);
    }),
  );

  it.effect("takes a viewed channel away when another service finds it gone", () =>
    Effect.gen(function* () {
      const { world, engine, routes, adaToken } = adaWorld();
      const lounge = routes.addChannel(engine, "lounge", "public", [grace], grace);
      const view = yield* run(world, (channels) =>
        Effect.gen(function* () {
          yield* channels.browse(ada.id, engine);
          yield* channels.viewChannel(ada.id, engine, lounge.id);
          // A token that is not the one on screen changes nothing.
          yield* channels.channelGone({ accountId: ada.id, token: "old" }, engine, lounge.id);
          assert.strictEqual((yield* channels.view).workspace?.selectedChannelId, lounge.id);
          yield* channels.channelGone({ accountId: ada.id, token: adaToken }, engine, lounge.id);
          return yield* channels.view;
        }),
      );
      assert.isNull(view.workspace?.viewedChannel);
      assert.strictEqual(selectedNameOf(view), "general");
      assert.strictEqual(view.notice, notices.channelGone({ kind: "channel", name: "#lounge" }));
    }),
  );
});

describe("Following the channel on screen", () => {
  it.effect("runs followers after every change, and tells them the channel and the token", () =>
    Effect.gen(function* () {
      const { world, engine, adaToken, design } = adaWorld();
      const seen = yield* run(world, (channels) =>
        Effect.gen(function* () {
          const onScreen = yield* Ref.make<ReadonlyArray<string | undefined>>([]);
          yield* channels.follow(
            channels.onScreen.pipe(
              Effect.flatMap((channel) =>
                Ref.update(onScreen, (list) => [...list, channel?.channelId]),
              ),
            ),
          );
          yield* channels.select(ada.id, engine, design.id);
          return { list: yield* Ref.get(onScreen), now: yield* channels.onScreen };
        }),
      );
      assert.include(seen.list, design.id);
      assert.deepStrictEqual(seen.now, {
        accountId: ada.id,
        workspaceId: engine,
        channelId: design.id,
        token: adaToken,
        accountChecking: false,
      });
    }),
  );

  it.effect("reports the workspace gone for another service, with the notice", () =>
    Effect.gen(function* () {
      const { world, engine, adaToken } = adaWorld();
      const view = yield* run(world, (channels) =>
        Effect.gen(function* () {
          world.server.workspaces
            .find((workspace) => workspace.id === engine)
            ?.roles.delete(ada.id);
          yield* channels.workspaceGone({ accountId: ada.id, token: adaToken }, engine);
          return yield* waitForChannels((current) => current.workspace?.workspaceId !== engine);
        }),
      );
      assert.strictEqual(view.notice, notices.noLongerIn("Analytical Engine"));
    }),
  );
});

describe("Optimistic channel and conversation actions", () => {
  it.effect(
    "hideConversation removes the DM and advances selection before the server answers, and rolls back on failure",
    () =>
      Effect.gen(function* () {
        const { world, engine } = adaWorld();
        yield* run(world, (channels) =>
          Effect.gen(function* () {
            yield* channels.startConversation(ada.id, engine, [grace.id]);
            const before = yield* channels.view;
            const dm = before.workspace?.channels.find(
              (c) => c.conversation !== null && !c.conversation.isNotes,
            );
            assert.isDefined(dm);
            assert.strictEqual(before.workspace?.selectedChannelId, dm.id);

            // Hold POST /hide so we can observe the immediate optimistic removal.
            const held = holdRequests(world, hideConversationPath(engine, dm.id), { count: 1 });
            const hiding = yield* Effect.forkChild(
              channels.hideConversation(ada.id, engine, dm.id),
            );
            while (held.held() < 1) {
              yield* settle;
            }

            const midFlight = yield* channels.view;
            assert.isUndefined(midFlight.workspace?.channels.find((c) => c.id === dm.id));
            assert.isDefined(midFlight.workspace?.hiddenConversations?.find((c) => c.id === dm.id));
            assert.notStrictEqual(midFlight.workspace?.selectedChannelId, dm.id);

            held.release();
            yield* Fiber.join(hiding);
            const after = yield* channels.view;
            assert.isUndefined(after.workspace?.channels.find((c) => c.id === dm.id));
            assert.isNull(after.notice);

            // Re-open, then fail server: optimistic removal rolls back with a notice.
            yield* channels.startConversation(ada.id, engine, [grace.id]);
            assert.isDefined(
              (yield* channels.view).workspace?.channels.find((c) => c.id === dm.id),
            );
            world.server.mode = "down";
            yield* channels.hideConversation(ada.id, engine, dm.id);
            const rolledBack = yield* channels.view;
            assert.isDefined(rolledBack.workspace?.channels.find((c) => c.id === dm.id));
            assert.strictEqual(rolledBack.notice, notices.unreachable);
          }),
        );
      }),
  );

  it.effect(
    "leave and join update the sidebar and Browse immediately, and roll back cleanly when the server is down",
    () =>
      Effect.gen(function* () {
        const { world, engine, routes, design } = adaWorld();
        const lounge = routes.addChannel(engine, "lounge", "public", [grace], grace);
        yield* run(world, (channels) =>
          Effect.gen(function* () {
            yield* channels.browse(ada.id, engine);
            yield* channels.select(ada.id, engine, design.id);

            // Optimistic leave while POST /leave is held.
            const heldLeave = holdRequests(world, leaveChannelPath(engine, design.id), {
              count: 1,
            });
            const leaving = yield* Effect.forkChild(channels.leave(ada.id, engine, design.id));
            while (heldLeave.held() < 1) {
              yield* settle;
            }
            const midLeave = yield* channels.view;
            assert.notInclude(namesOf(midLeave) ?? [], "design");
            assert.strictEqual(selectedNameOf(midLeave), "general");
            assert.isFalse(
              midLeave.workspace?.browse?.channels.find((c) => c.id === design.id)?.isInChannel,
            );
            heldLeave.release();
            yield* Fiber.join(leaving);
            assert.notInclude(namesOf(yield* channels.view) ?? [], "design");

            // Optimistic join while POST /join is held.
            const heldJoin = holdRequests(world, joinChannelPath(engine, lounge.id), { count: 1 });
            const joining = yield* Effect.forkChild(channels.join(ada.id, engine, lounge.id));
            while (heldJoin.held() < 1) {
              yield* settle;
            }
            const midJoin = yield* channels.view;
            assert.include(namesOf(midJoin) ?? [], "lounge");
            assert.strictEqual(selectedNameOf(midJoin), "lounge");
            assert.isTrue(
              midJoin.workspace?.browse?.channels.find((c) => c.id === lounge.id)?.isInChannel,
            );
            heldJoin.release();
            yield* Fiber.join(joining);
            assert.include(namesOf(yield* channels.view) ?? [], "lounge");

            // Server down on leave and join rolls both back with notices.
            world.server.mode = "down";
            yield* channels.leave(ada.id, engine, lounge.id);
            const afterFailedLeave = yield* channels.view;
            assert.include(namesOf(afterFailedLeave) ?? [], "lounge");
            assert.strictEqual(afterFailedLeave.notice, notices.unreachable);

            yield* channels.join(ada.id, engine, design.id);
            const afterFailedJoin = yield* channels.view;
            assert.notInclude(namesOf(afterFailedJoin) ?? [], "design");
            assert.strictEqual(afterFailedJoin.notice, notices.unreachable);
          }),
        );
      }),
  );

  it.effect(
    "overlapping failed leaves on distinct channels both roll back without hiding either channel",
    () =>
      Effect.gen(function* () {
        const { world, engine, routes, design } = adaWorld();
        const craft = routes.addChannel(engine, "craft", "public", [ada, grace], ada);
        yield* run(world, (channels) =>
          Effect.gen(function* () {
            const heldDesign = holdRequests(world, leaveChannelPath(engine, design.id), {
              count: 1,
            });
            const heldCraft = holdRequests(world, leaveChannelPath(engine, craft.id), {
              count: 1,
            });
            const leaveDesign = yield* Effect.forkChild(channels.leave(ada.id, engine, design.id));
            const leaveCraft = yield* Effect.forkChild(channels.leave(ada.id, engine, craft.id));
            while (heldDesign.held() < 1 || heldCraft.held() < 1) {
              yield* settle;
            }
            // Both removed optimistically while requests are held.
            const mid = namesOf(yield* channels.view) ?? [];
            assert.notInclude(mid, "design");
            assert.notInclude(mid, "craft");

            // Both fail: per-channel versions allow BOTH channels to roll back.
            heldDesign.release("fail");
            heldCraft.release("fail");
            yield* Fiber.join(leaveDesign);
            yield* Fiber.join(leaveCraft);
            const after = namesOf(yield* channels.view) ?? [];
            assert.include(after, "design");
            assert.include(after, "craft");
          }),
        );
      }),
  );

  it.effect(
    "rename, setDescription, and setArchived update immediately while in flight and roll back on failure",
    () =>
      Effect.gen(function* () {
        const { world, engine, design } = adaWorld();
        yield* run(world, (channels) =>
          Effect.gen(function* () {
            // Rename optimistic while PATCH is held.
            const heldRename = holdRequests(world, channelPath(engine, design.id), { count: 1 });
            const renaming = yield* Effect.forkChild(
              channels.rename(ada.id, engine, design.id, "brand"),
            );
            while (heldRename.held() < 1) {
              yield* settle;
            }
            assert.include(namesOf(yield* channels.view) ?? [], "brand");
            assert.notInclude(namesOf(yield* channels.view) ?? [], "design");
            heldRename.release();
            yield* Fiber.join(renaming);
            assert.include(namesOf(yield* channels.view) ?? [], "brand");

            // Server down rolls back rename, description, and archive.
            world.server.mode = "down";
            yield* channels.rename(ada.id, engine, design.id, "studio");
            assert.include(namesOf(yield* channels.view) ?? [], "brand");
            assert.strictEqual((yield* channels.view).notice, notices.unreachable);

            yield* channels.setDescription(ada.id, engine, design.id, "Visual craft");
            const afterDesc = yield* channels.view;
            assert.isNull(
              afterDesc.workspace?.channels.find((c) => c.id === design.id)?.description ?? null,
            );
            assert.strictEqual(afterDesc.notice, notices.unreachable);

            yield* channels.setArchived(ada.id, engine, design.id, true);
            const afterArchive = yield* channels.view;
            assert.isNull(
              afterArchive.workspace?.channels.find((c) => c.id === design.id)?.archivedAt ?? null,
            );
            assert.strictEqual(afterArchive.notice, notices.unreachable);
          }),
        );
      }),
  );
});
