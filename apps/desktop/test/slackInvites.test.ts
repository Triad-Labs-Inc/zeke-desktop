import { assert, describe, it } from "@effect/vitest";
import type { MembersView, WorkspacesView } from "@zeke/shared";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { Accounts } from "../src/main/accounts/Accounts.ts";
import { Members, notices } from "../src/main/members/Members.ts";
import { Workspaces } from "../src/main/workspaces/Workspaces.ts";
import {
  activeRecentlyInvitedIds,
  buildSlackInviteBatch,
  pruneUnavailableSlackSelection,
  type SelectedSlackPerson,
  type SlackPeopleView,
  type SlackPersonRow,
} from "../src/renderer/lib/slackInvites.ts";
import {
  ada,
  grace,
  holdRequests,
  makeWorld,
  sealForTest,
  type TestWorld,
  waitForView,
} from "./accountsFakes.ts";
import {
  installMemberRoutes,
  makeMembersWorld,
  membersLayer,
  waitForMembers,
} from "./membersFakes.ts";
import { makeWorkspacesWorld, waitForWorkspaces } from "./workspacesFakes.ts";

const noneLoading = (view: WorkspacesView) =>
  view.accounts.every((account) => account.status !== "loading");

const membersSettled = (view: MembersView) =>
  view.workspace === null || view.workspace.status !== "loading";

const tomorrow = () => {
  const date = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const year = String(date.getFullYear());
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
};

const adaWorld = () => {
  const world = makeWorld();
  const routes = installMemberRoutes(world.server);
  const token = world.server.addSession(ada);
  world.file.contents = JSON.stringify({
    version: 1,
    accounts: [{ ...ada, encryptedToken: sealForTest(token) }],
  });
  const engine = world.server.addWorkspace("Analytical Engine", [
    [ada, "owner"],
    [grace, "member"],
  ]);
  const compilers = world.server.addWorkspace("Compilers", [[ada, "member"]]);
  return { world, routes, engine, compilers };
};

type Services = Members | Workspaces | Accounts;

const run = <A, E>(
  world: TestWorld,
  use: (
    members: Members["Service"],
    workspaces: Workspaces["Service"],
  ) => Effect.Effect<A, E, Services>,
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.now());
    yield* waitForView((view) => view.accounts.every((account) => account.status !== "checking"));
    yield* waitForWorkspaces(noneLoading);
    yield* waitForMembers(membersSettled);
    return yield* use(yield* Members, yield* Workspaces);
  }).pipe(Effect.provide(membersLayer(world, makeWorkspacesWorld(), makeMembersWorld())));

describe("Members Slack invites", () => {
  it.effect("sends Slack invites, records SlackInvitesOutcomeView, and clears on switch", () =>
    Effect.gen(function* () {
      const { world, routes, engine, compilers } = adaWorld();
      const memberPerson = routes.addSlackPerson({
        id: "00000000-0000-4000-8000-000000000301",
        name: "Dana",
        email: "dana@test.invalid",
      });
      const guestPerson = routes.addSlackPerson({
        id: "00000000-0000-4000-8000-000000000302",
        name: "Eli",
        email: "eli@test.invalid",
      });
      const alreadyPerson = routes.addSlackPerson({
        id: "00000000-0000-4000-8000-000000000303",
        name: "Grace",
        email: grace.email,
      });
      const noMailPerson = routes.addSlackPerson({
        id: "00000000-0000-4000-8000-000000000304",
        name: "No Mail",
        email: null,
      });
      const dupPerson = routes.addSlackPerson({
        id: "00000000-0000-4000-8000-000000000305",
        name: "Twin",
        email: "dana@test.invalid",
      });
      const bouncePerson = routes.addSlackPerson({
        id: "00000000-0000-4000-8000-000000000306",
        name: "Bounce",
        email: "bounce@test.invalid",
      });
      routes.emailControls.failEmails.add("bounce@test.invalid");
      const day = tomorrow();

      const { afterSend, afterSwitch } = yield* run(world, (members, workspaces) =>
        Effect.gen(function* () {
          yield* members.sendSlackInvites(ada.id, engine, [
            { slackPersonId: memberPerson.id, role: "member", guestAccessEndDay: null },
            { slackPersonId: guestPerson.id, role: "guest", guestAccessEndDay: day },
            { slackPersonId: alreadyPerson.id, role: "member", guestAccessEndDay: null },
            { slackPersonId: noMailPerson.id, role: "member", guestAccessEndDay: null },
            { slackPersonId: dupPerson.id, role: "member", guestAccessEndDay: null },
            { slackPersonId: bouncePerson.id, role: "member", guestAccessEndDay: null },
          ]);
          const sentView = yield* members.view;
          yield* workspaces.select(ada.id, compilers);
          yield* workspaces.select(ada.id, engine);
          const switched = yield* waitForMembers(
            (current) => current.workspace?.workspaceId === engine && membersSettled(current),
          );
          return { afterSend: sentView, afterSwitch: switched };
        }),
      );

      assert.isNull(afterSend.notice);
      assert.strictEqual(afterSend.workspace?.invites?.length, 2);
      assert.deepStrictEqual(afterSend.workspace?.slackInviteOutcome, {
        sentCount: 2,
        alreadyMembers: ["Grace"],
        noEmail: ["No Mail"],
        duplicateEmail: ["Twin"],
        failed: [
          {
            slackPersonId: bouncePerson.id,
            name: "Bounce",
            message: "Could not deliver email.",
          },
        ],
      });
      assert.isUndefined(afterSwitch.workspace?.slackInviteOutcome);
    }),
  );

  it.effect(
    "clears stale Slack invite outcome on a past guest end day, ignores off-screen sends, and maps refusals",
    () =>
      Effect.gen(function* () {
        const { world, routes, engine, compilers } = adaWorld();
        const person = routes.addSlackPerson({
          id: "00000000-0000-4000-8000-000000000311",
          name: "Dana",
          email: "dana@test.invalid",
        });

        const { offScreenView, pastView, goneView, limitedView, disabledView } = yield* run(
          world,
          (members) =>
            Effect.gen(function* () {
              yield* members.sendSlackInvites(ada.id, engine, [
                { slackPersonId: person.id, role: "member", guestAccessEndDay: null },
              ]);
              assert.isDefined((yield* members.view).workspace?.slackInviteOutcome);

              yield* members.sendSlackInvites(ada.id, compilers, [
                { slackPersonId: person.id, role: "guest", guestAccessEndDay: "2020-01-01" },
              ]);
              const offScreen = yield* members.view;

              yield* members.sendSlackInvites(ada.id, engine, [
                { slackPersonId: person.id, role: "guest", guestAccessEndDay: "2020-01-01" },
              ]);
              const past = yield* members.view;

              yield* members.sendSlackInvites(ada.id, engine, [
                {
                  slackPersonId: "00000000-0000-4000-8000-000000000999",
                  role: "member",
                  guestAccessEndDay: null,
                },
              ]);
              const gone = yield* members.view;

              routes.emailControls.rateLimitEmails = true;
              yield* members.sendSlackInvites(ada.id, engine, [
                { slackPersonId: person.id, role: "member", guestAccessEndDay: null },
              ]);
              const limited = yield* members.view;
              routes.emailControls.rateLimitEmails = false;

              routes.emailControls.emailEnabled = false;
              yield* members.sendSlackInvites(ada.id, engine, [
                { slackPersonId: person.id, role: "member", guestAccessEndDay: null },
              ]);
              const disabled = yield* members.view;

              return {
                offScreenView: offScreen,
                pastView: past,
                goneView: gone,
                limitedView: limited,
                disabledView: disabled,
              };
            }),
        );

        assert.isNull(offScreenView.notice);
        assert.isDefined(offScreenView.workspace?.slackInviteOutcome);
        assert.strictEqual(pastView.notice, notices.dateHasPassed);
        assert.isUndefined(pastView.workspace?.slackInviteOutcome);
        assert.strictEqual(goneView.notice, notices.slackPersonGone);
        assert.strictEqual(limitedView.notice, notices.emailInviteTryLater);
        assert.strictEqual(disabledView.notice, notices.emailInvitesDisabled);
        assert.strictEqual(disabledView.workspace?.emailEnabled, false);
      }),
  );

  it.effect(
    "serializes concurrent invite writes and ignores stale invite lists from older loads",
    () =>
      Effect.gen(function* () {
        const { world, routes, engine } = adaWorld();
        const firstPerson = routes.addSlackPerson({
          id: "00000000-0000-4000-8000-000000000321",
          name: "Dana",
          email: "dana@test.invalid",
        });
        const secondPerson = routes.addSlackPerson({
          id: "00000000-0000-4000-8000-000000000322",
          name: "Eli",
          email: "eli@test.invalid",
        });

        const view = yield* run(world, (members) =>
          Effect.gen(function* () {
            // Hold a background reload's GET /invites so it resolves AFTER both invite writes.
            const heldLoad = holdRequests(world, `/api/workspaces/${engine}/invites`);
            const reloading = yield* Effect.forkChild(members.refreshQuietly);
            yield* waitForMembers(() => heldLoad.held() === 1);

            // Start two concurrent Slack invite writes: semaphore serializes them cleanly.
            const firstWrite = yield* Effect.forkChild(
              members.sendSlackInvites(ada.id, engine, [
                { slackPersonId: firstPerson.id, role: "member", guestAccessEndDay: null },
              ]),
            );
            const secondWrite = yield* Effect.forkChild(
              members.sendSlackInvites(ada.id, engine, [
                { slackPersonId: secondPerson.id, role: "guest", guestAccessEndDay: null },
              ]),
            );
            yield* Fiber.join(firstWrite);
            yield* Fiber.join(secondWrite);

            // Releasing the stale GET /invites must NOT overwrite the two newer live invites.
            heldLoad.release();
            yield* Fiber.join(reloading);
            return yield* members.view;
          }),
        );

        const emails = (view.workspace?.invites ?? [])
          .map((invite) => invite.email ?? "")
          .toSorted((left, right) => left.localeCompare(right));
        assert.deepStrictEqual(emails, ["dana@test.invalid", "eli@test.invalid"]);
      }),
  );

  it.effect(
    "does not let a stale GET /invites restore emailEnabled after a revoke disables it",
    () =>
      Effect.gen(function* () {
        const { world, routes, engine } = adaWorld();

        const view = yield* run(world, (members) =>
          Effect.gen(function* () {
            yield* members.createInvite(ada.id, engine, "member", null);
            const createdId = (yield* members.view).workspace?.createdInvite?.id;
            assert.isDefined(createdId);

            // Start a background reload while email invites are still enabled, and hold GET /invites.
            const heldLoad = holdRequests(world, `/api/workspaces/${engine}/invites`);
            const reloading = yield* Effect.forkChild(members.refreshQuietly);
            yield* waitForMembers(() => heldLoad.held() === 1);

            // Server turns email invites off and the revoke response reports emailEnabled: false.
            routes.emailControls.emailEnabled = false;
            yield* members.revokeInvite(ada.id, engine, createdId);

            // Releasing the stale GET /invites must keep both the revoked list and emailEnabled: false.
            heldLoad.release();
            yield* Fiber.join(reloading);
            return yield* members.view;
          }),
        );

        assert.deepStrictEqual(view.workspace?.invites, []);
        assert.strictEqual(view.workspace?.emailEnabled, false);
      }),
  );

  it.effect(
    "keeps loaded invites when createInvite finishes before the initial workspace load settles",
    () =>
      Effect.gen(function* () {
        const { world, routes, compilers } = adaWorld();
        const workshop = world.server.addWorkspace("Workshop", [[ada, "owner"]]);
        const person = routes.addSlackPerson({
          id: "00000000-0000-4000-8000-000000000323",
          name: "Eli",
          email: null,
        });

        const view = yield* run(world, (members, workspaces) =>
          Effect.gen(function* () {
            // Seed an existing invite in Workshop, then switch away so returning starts a fresh load.
            yield* workspaces.select(ada.id, workshop);
            yield* waitForMembers(
              (current) =>
                current.workspace?.workspaceId === workshop &&
                current.workspace.status === "loaded",
            );
            yield* members.createInvite(ada.id, workshop, "member", null);
            const existingId = (yield* members.view).workspace?.createdInvite?.id;
            assert.isDefined(existingId);

            yield* workspaces.select(ada.id, compilers);
            yield* waitForMembers(
              (current) =>
                current.workspace?.workspaceId === compilers &&
                current.workspace.status === "loaded",
            );

            // Hold Workshop's initial GET /invites while invites is still null, then create a Slack link.
            const heldLoad = holdRequests(world, `/api/workspaces/${workshop}/invites`, {
              count: 1,
            });
            yield* workspaces.select(ada.id, workshop);
            yield* waitForMembers(() => heldLoad.held() === 1);

            assert.strictEqual((yield* members.view).workspace?.invites, null);
            yield* members.createInvite(ada.id, workshop, "guest", null, person.id);
            const slackCreatedId = (yield* members.view).workspace?.createdInvite?.id;
            assert.isDefined(slackCreatedId);

            // Dismissing the invite dialog (clicking Done) before GET /invites resolves must not lose the link.
            yield* members.dismissInviteLink(ada.id, workshop);
            assert.strictEqual((yield* members.view).workspace?.createdInvite, null);

            // Releasing the initial GET /invites must load the invite list including the dismissed created link.
            heldLoad.release();
            yield* waitForMembers(
              (current) =>
                current.workspace?.workspaceId === workshop &&
                current.workspace.status === "loaded",
            );
            const finalView = yield* members.view;
            return { finalView, existingId, slackCreatedId };
          }),
        );

        assert.isNotNull(view.finalView.workspace?.invites);
        assert.strictEqual(view.finalView.workspace?.emailEnabled, true);
        const ids = (view.finalView.workspace?.invites ?? []).map((invite) => invite.id);
        assert.include(ids, view.existingId);
        assert.include(ids, view.slackCreatedId);
      }),
  );
});

const personRow = (
  overrides: Partial<SlackPersonRow> & Pick<SlackPersonRow, "id" | "name">,
): SlackPersonRow => ({
  kind: "person",
  company: null,
  external: false,
  match: null,
  pinned: false,
  hasEmail: true,
  ...overrides,
});

const peopleView = (
  people: ReadonlyArray<SlackPersonRow>,
  overrides: Partial<SlackPeopleView> = {},
): SlackPeopleView => ({
  query: "",
  show: { tab: "members", filter: "notInZeke" },
  counts: { all: people.length, inZeke: 0, invited: 0, notInZeke: people.length },
  status: "loaded",
  people,
  hasMore: false,
  loadingMore: false,
  matchedUserIds: [],
  matching: [],
  refused: false,
  matchFailures: [],
  ...overrides,
});

describe("Slack invite selection helpers", () => {
  it("validates empty, oversized, and out-of-range guest end days in buildSlackInviteBatch", () => {
    const empty = buildSlackInviteBatch(new Map(), {}, "");
    assert.deepStrictEqual(empty, { ok: false, error: "Select at least one person." });

    const fiftyOne = new Map<string, SelectedSlackPerson>(
      Array.from({ length: 51 }, (_, index) => [
        `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
        { isGuest: false, query: "", filter: "all" as const },
      ]),
    );
    const oversized = buildSlackInviteBatch(fiftyOne, {}, "");
    assert.deepStrictEqual(oversized, {
      ok: false,
      error: "Select at most 50 people at a time.",
    });

    const guestSelection = new Map<string, SelectedSlackPerson>([
      ["p-guest", { isGuest: true, query: "", filter: "notInZeke" }],
      ["p-member", { isGuest: false, query: "", filter: "notInZeke" }],
    ]);
    const badYear = buildSlackInviteBatch(guestSelection, {}, "9999-01-01");
    assert.strictEqual(badYear.ok, false);
    if (!badYear.ok) {
      assert.include(badYear.error, "Pick an end date between the years");
    }

    const valid = buildSlackInviteBatch(guestSelection, { "p-member": "guest" }, "2099-01-01");
    assert.deepStrictEqual(valid, {
      ok: true,
      people: [
        { slackPersonId: "p-guest", role: "guest", guestAccessEndDay: "2099-01-01" },
        { slackPersonId: "p-member", role: "guest", guestAccessEndDay: "2099-01-01" },
      ],
    });
  });

  it("prunes matched, invited, no-email, and disappeared people while preserving paged selections", () => {
    const selected = new Map<string, SelectedSlackPerson>([
      ["matched", { isGuest: false, query: "", filter: "all" }],
      ["invited", { isGuest: false, query: "", filter: "all" }],
      ["no-email", { isGuest: true, query: "", filter: "all" }],
      ["gone", { isGuest: false, query: "", filter: "notInZeke" }],
      ["kept", { isGuest: false, query: "", filter: "notInZeke" }],
    ]);

    const pruned = pruneUnavailableSlackSelection(
      selected,
      peopleView([
        personRow({
          id: "matched",
          name: "Matched",
          match: { userId: "u1", name: "Ada", how: "email" },
        }),
        personRow({ id: "invited", name: "Invited", invited: true }),
        personRow({ id: "no-email", name: "No Email", hasEmail: false }),
        personRow({ id: "kept", name: "Kept", hasEmail: true }),
      ]),
    );
    assert.deepStrictEqual([...pruned.keys()], ["kept"]);

    // When hasMore is true, an off-page selection is kept until a complete reload omits it.
    const paged = pruneUnavailableSlackSelection(
      new Map<string, SelectedSlackPerson>([
        ["off-page", { isGuest: false, query: "", filter: "notInZeke" }],
      ]),
      peopleView([personRow({ id: "other", name: "Other" })], { hasMore: true }),
    );
    assert.deepStrictEqual([...paged.keys()], ["off-page"]);

    // Live isGuest changes on visible rows sync onto the selection in both directions.
    const synced = pruneUnavailableSlackSelection(
      new Map<string, SelectedSlackPerson>([
        ["became-guest", { isGuest: false, query: "", filter: "all" }],
        ["became-member", { isGuest: true, query: "", filter: "all" }],
      ]),
      peopleView([
        personRow({ id: "became-guest", name: "Now Guest", isGuest: true }),
        personRow({ id: "became-member", name: "Now Member", isGuest: false }),
      ]),
    );
    assert.strictEqual(synced.get("became-guest")?.isGuest, true);
    assert.strictEqual(synced.get("became-member")?.isGuest, false);
  });

  it("releases recentlyInvitedIds once the roster reflects invited/matched or drops them from notInZeke", () => {
    const active = activeRecentlyInvitedIds(
      new Set(["still-not-in-zeke", "now-invited", "removed-from-not-in-zeke"]),
      peopleView([
        personRow({ id: "still-not-in-zeke", name: "Waiting", invited: false }),
        personRow({ id: "now-invited", name: "Invited", invited: true }),
      ]),
    );
    assert.deepStrictEqual([...active], ["still-not-in-zeke"]);
  });
});
