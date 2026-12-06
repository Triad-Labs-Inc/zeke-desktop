import { assert, describe, it } from "@effect/vitest";
import {
  InvalidWorkspaceRequest,
  Workspace,
  WorkspaceActionNotAllowed,
  WorkspaceIconNotFound,
  WorkspaceIconRefused,
  WorkspaceList,
  WorkspaceNotFound,
  workspacePath,
  workspacesPath,
} from "@zeke/shared";
import { workspaceIconMaxBytes, workspaceIconPath } from "@zeke/shared/workspaceIcons";
import { Effect } from "effect";
import { gifOf, imageAnswer, pngOf, svgBytes, webpOf } from "./emojiImages.ts";
import { connectWorkspace, type SlackTeam, withSlackTeam } from "./slackTestTeam.ts";
import type { TestSession } from "./testBetterAuth.ts";
import { bearer, expectJson, jsonHeaders, type Team, timeout, withTeam } from "./testRoutes.ts";

/**
 * A workspace's picture through the routes, against the real local
 * Postgres with real Better Auth sessions and an in-memory store in place
 * of R2; and the Slack workspace's picture taken when the workspace is
 * connected, from the local stand-in for Slack. The team: Ada owns it,
 * Grace is an admin, Linus a member, Mary a guest, and Eve is outside it.
 */

type Fetch = (path: string, init?: RequestInit) => Effect.Effect<Response>;

/** A JPEG of `width` by `height`: its signature and a frame header, all the server reads. */
const jpegOf = (width: number, height: number) =>
  new Uint8Array([
    0xff,
    0xd8,
    0xff,
    0xc0,
    0x00,
    0x11,
    0x08,
    height >>> 8,
    height & 255,
    width >>> 8,
    width & 255,
    0x03,
    ...Array.from({ length: 9 }, () => 0),
  ]);

const putRaw = (
  fetch: Fetch,
  workspaceId: string,
  session: TestSession,
  bytes: Uint8Array,
  contentType = "application/octet-stream",
) =>
  fetch(workspaceIconPath(workspaceId), {
    method: "PUT",
    headers: { ...bearer(session.token), "content-type": contentType },
    body: new Blob([bytes.slice()]),
  });

const put = (fetch: Fetch, workspaceId: string, session: TestSession, bytes: Uint8Array) =>
  Effect.flatMap(putRaw(fetch, workspaceId, session, bytes), (response) =>
    expectJson(response, 200, Workspace),
  );

const removeRaw = (fetch: Fetch, workspaceId: string, session: TestSession) =>
  fetch(workspaceIconPath(workspaceId), { method: "DELETE", headers: jsonHeaders(session.token) });

const read = (fetch: Fetch, workspaceId: string, session: TestSession, version?: number) =>
  fetch(workspaceIconPath(workspaceId, version), { headers: bearer(session.token) });

const bytesOf = (response: Response) =>
  Effect.promise(async () => new Uint8Array(await response.arrayBuffer()));

const listed = (fetch: Fetch, session: TestSession) =>
  Effect.flatMap(fetch(workspacesPath, { headers: bearer(session.token) }), (response) =>
    expectJson(response, 200, WorkspaceList),
  );

/** The keys of workspace pictures in the store. */
const iconKeys = (team: Team) =>
  [...team.memoryFiles.objects.keys()].filter((key) =>
    key.startsWith(`workspaces/${team.workspaceId}/icon/`),
  );

describe("a workspace's picture", () => {
  it.live(
    "owners and admins set it, everyone in it reads it, and each picture is a new version",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const { fetch, workspaceId } = team;
          // None yet: every answer says so, and a read is the picture's own 404.
          assert.strictEqual((yield* listed(fetch, team.ada)).workspaces[0]?.iconVersion, null);
          yield* expectJson(
            yield* read(fetch, workspaceId, team.linus),
            404,
            WorkspaceIconNotFound,
          );

          const toldBefore = team.recordedRooms.told.length;
          const first = yield* put(fetch, workspaceId, team.ada, pngOf(64, 64));
          assert.strictEqual(first.iconVersion, 1);
          assert.strictEqual(first.role, "owner");
          assert.lengthOf(iconKeys(team), 1);
          // Everyone's apps load the workspaces again.
          assert.isAbove(team.recordedRooms.told.length, toldBefore);

          for (const session of [team.ada, team.linus, team.mary]) {
            const kept = yield* read(fetch, workspaceId, session, 1);
            assert.strictEqual(kept.status, 200);
            assert.strictEqual(kept.headers.get("content-type"), "image/png");
            assert.strictEqual(kept.headers.get("x-content-type-options"), "nosniff");
            assert.match(kept.headers.get("content-security-policy") ?? "", /sandbox/);
            assert.match(kept.headers.get("cache-control") ?? "", /private/);
            assert.match(kept.headers.get("cache-control") ?? "", /immutable/);
            assert.deepStrictEqual(yield* bytesOf(kept), pngOf(64, 64));
          }
          // Without the current version it is checked every time.
          for (const version of [undefined, 0, 2]) {
            const fresh = yield* read(fetch, workspaceId, team.linus, version);
            assert.strictEqual(fresh.status, 200);
            assert.notMatch(fresh.headers.get("cache-control") ?? "", /immutable/);
            assert.match(fresh.headers.get("cache-control") ?? "", /no-cache/);
            yield* bytesOf(fresh);
          }

          // An admin replaces it: a new version, and the old bytes go.
          const second = yield* put(fetch, workspaceId, team.grace, jpegOf(320, 200));
          assert.strictEqual(second.iconVersion, 2);
          assert.strictEqual(second.role, "admin");
          assert.lengthOf(iconKeys(team), 1);
          const jpeg = yield* read(fetch, workspaceId, team.mary, 2);
          assert.strictEqual(jpeg.headers.get("content-type"), "image/jpeg");
          assert.deepStrictEqual(yield* bytesOf(jpeg), jpegOf(320, 200));

          const third = yield* put(fetch, workspaceId, team.ada, webpOf(64, 64));
          assert.strictEqual(third.iconVersion, 3);
          const webp = yield* read(fetch, workspaceId, team.linus, 3);
          assert.strictEqual(webp.headers.get("content-type"), "image/webp");
          yield* bytesOf(webp);

          const [seen] = (yield* listed(fetch, team.mary)).workspaces;
          assert.strictEqual(seen?.iconVersion, 3);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses members, guests and outsiders, and bytes that are not a PNG, JPEG or WebP",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const { fetch, workspaceId } = team;
          for (const session of [team.linus, team.mary]) {
            yield* expectJson(
              yield* putRaw(fetch, workspaceId, session, pngOf(16, 16)),
              403,
              WorkspaceActionNotAllowed,
            );
            // The role is asked before a byte is read: too large or not an
            // image, a member still hears only that they may not.
            for (const bytes of [svgBytes, pngOf(64, 64, { size: workspaceIconMaxBytes + 1 })]) {
              yield* expectJson(
                yield* putRaw(fetch, workspaceId, session, bytes),
                403,
                WorkspaceActionNotAllowed,
              );
            }
            yield* expectJson(
              yield* removeRaw(fetch, workspaceId, session),
              403,
              WorkspaceActionNotAllowed,
            );
          }
          yield* expectJson(
            yield* putRaw(fetch, workspaceId, team.eve, pngOf(16, 16)),
            404,
            WorkspaceNotFound,
          );
          yield* expectJson(yield* read(fetch, workspaceId, team.eve), 404, WorkspaceNotFound);
          yield* expectJson(yield* removeRaw(fetch, workspaceId, team.eve), 404, WorkspaceNotFound);
          // Nothing a refused request sent was stored.
          assert.lengthOf(iconKeys(team), 0);

          const refusal = (bytes: Uint8Array) =>
            Effect.flatMap(putRaw(fetch, workspaceId, team.ada, bytes), (response) =>
              expectJson(response, 400, WorkspaceIconRefused),
            );
          assert.strictEqual((yield* refusal(svgBytes)).reason, "not-an-image");
          assert.strictEqual((yield* refusal(gifOf(16, 16))).reason, "not-an-image");
          assert.strictEqual(
            (yield* refusal(new TextEncoder().encode("<!doctype html><script></script>"))).reason,
            "not-an-image",
          );
          assert.strictEqual(
            (yield* refusal(new Uint8Array([0x4d, 0x5a, 0x90, 0]))).reason,
            "not-an-image",
          );
          assert.strictEqual((yield* refusal(new Uint8Array())).reason, "too-large");
          assert.strictEqual(
            (yield* refusal(pngOf(64, 64, { size: workspaceIconMaxBytes + 1 }))).reason,
            "too-large",
          );
          assert.strictEqual((yield* refusal(pngOf(5000, 16))).reason, "too-many-pixels");
          // The picture's bytes only ever as raw bytes.
          yield* expectJson(
            yield* putRaw(fetch, workspaceId, team.ada, pngOf(16, 16), "image/png"),
            400,
            InvalidWorkspaceRequest,
          );
          assert.lengthOf(iconKeys(team), 0);
          // At the limit it is taken.
          const atLimit = yield* put(
            fetch,
            workspaceId,
            team.ada,
            pngOf(64, 64, { size: workspaceIconMaxBytes }),
          );
          assert.strictEqual(atLimit.iconVersion, 1);
        }),
      ),
    timeout,
  );

  it.live(
    "owners and admins remove it: the bytes go and reads answer the picture's 404",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          const { fetch, workspaceId } = team;
          // Removing when there is none tells nobody: nothing changed.
          const toldBefore = team.recordedRooms.told.length;
          const none = yield* expectJson(
            yield* removeRaw(fetch, workspaceId, team.ada),
            200,
            Workspace,
          );
          assert.strictEqual(none.iconVersion, null);
          assert.strictEqual(team.recordedRooms.told.length, toldBefore);

          yield* put(fetch, workspaceId, team.ada, pngOf(32, 32));
          const toldBeforeRemoval = team.recordedRooms.told.length;
          const removed = yield* expectJson(
            yield* removeRaw(fetch, workspaceId, team.grace),
            200,
            Workspace,
          );
          assert.strictEqual(removed.iconVersion, null);
          assert.isAbove(team.recordedRooms.told.length, toldBeforeRemoval);
          assert.lengthOf(iconKeys(team), 0);
          yield* expectJson(
            yield* read(fetch, workspaceId, team.linus, 1),
            404,
            WorkspaceIconNotFound,
          );
          assert.strictEqual((yield* listed(fetch, team.linus)).workspaces[0]?.iconVersion, null);
          // A new picture after the removal has a version past every earlier one.
          const again = yield* put(fetch, workspaceId, team.ada, pngOf(32, 32));
          assert.strictEqual(again.iconVersion, 3);
        }),
      ),
    timeout,
  );

  it.live(
    "goes with its workspace",
    () =>
      withTeam((team) =>
        Effect.gen(function* () {
          yield* put(team.fetch, team.workspaceId, team.ada, pngOf(32, 32));
          assert.lengthOf(iconKeys(team), 1);
          const deleted = yield* team.fetch(workspacePath(team.workspaceId), {
            method: "DELETE",
            headers: jsonHeaders(team.ada.token),
          });
          yield* expectJson(deleted, 200, WorkspaceList);
          assert.lengthOf(iconKeys(team), 0);
        }),
      ),
    timeout,
  );
});

const slackIconAddress = (size: number) =>
  `https://avatars.slack-edge.com/2026-01-01/team_${crypto.randomUUID()}_${size}.png`;

/** The test Slack workspace's picture, with its addresses. */
const giveTeamIcon = (team: SlackTeam, icon: Readonly<Record<string, unknown>>) =>
  team.slack.setTeamIcon(team.slack.teams.test.id, icon);

const slackIconKeys = (team: SlackTeam) =>
  [...team.files.objects.keys()].filter((key) =>
    key.startsWith(`workspaces/${team.workspaceId}/icon/`),
  );

/** How many times the rooms were told the workspace's members changed (its apps load the workspaces again). */
const membersChangedTold = (team: SlackTeam) =>
  team.recordedRooms.told.filter(
    (entry) => entry.command.kind === "NotesRefreshed" && entry.command.membersChanged,
  ).length;

/**
 * Connects with the background work held, so the test sees the answer
 * before it, then runs that work.
 */
const connectThenRunBackground = (team: SlackTeam, session: TestSession) =>
  Effect.gen(function* () {
    const { background } = team.recordedRooms;
    background.hold = true;
    const finished = yield* connectWorkspace(team, session).pipe(
      Effect.ensuring(Effect.sync(() => (background.hold = false))),
    );
    const before = {
      iconVersion: (yield* listed(team.fetchSlack, session)).workspaces[0]?.iconVersion,
      membersChanged: membersChangedTold(team),
    };
    for (const work of background.held.splice(0)) {
      yield* work;
    }
    return { finished, before };
  });

describe("the Slack workspace's picture, when the workspace is connected", () => {
  it.live(
    "is taken after the answer, its 230-pixel one first, and everyone's apps hear of it",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const large = slackIconAddress(230);
          const small = slackIconAddress(132);
          giveTeamIcon(team, { image_default: false, image_230: large, image_132: small });
          team.slack.addPicture(large, () => imageAnswer(pngOf(230, 230)));
          team.slack.addPicture(small, () => imageAnswer(pngOf(132, 132)));
          const toldBefore = membersChangedTold(team);
          const { finished, before } = yield* connectThenRunBackground(team, team.ada);
          assert.strictEqual(finished.connection.workspace?.status, "connected");
          // The answer never waited on Slack's picture.
          assert.isNull(before.iconVersion);
          assert.strictEqual(before.membersChanged, toldBefore);
          assert.strictEqual(membersChangedTold(team), toldBefore + 1);
          assert.deepStrictEqual(team.slack.picturesAsked, [large]);
          assert.lengthOf(slackIconKeys(team), 1);
          const [seen] = (yield* listed(team.fetchSlack, team.linus)).workspaces;
          assert.strictEqual(seen?.iconVersion, 1);
          const served = yield* read(team.fetchSlack, team.workspaceId, team.linus, 1);
          assert.strictEqual(served.status, 200);
          assert.deepStrictEqual(yield* bytesOf(served), pngOf(230, 230));
        }),
      ),
    timeout,
  );

  it.live(
    "falls back to the 132-pixel one",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const small = slackIconAddress(132);
          giveTeamIcon(team, { image_132: small });
          team.slack.addPicture(small, () => imageAnswer(jpegOf(132, 132), "image/jpeg"));
          const toldBefore = membersChangedTold(team);
          yield* connectWorkspace(team, team.ada);
          assert.strictEqual(membersChangedTold(team), toldBefore + 1);
          const served = yield* read(team.fetchSlack, team.workspaceId, team.ada, 1);
          assert.strictEqual(served.headers.get("content-type"), "image/jpeg");
          yield* bytesOf(served);
        }),
      ),
    timeout,
  );

  it.live(
    "is never Slack's default picture",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const large = slackIconAddress(230);
          giveTeamIcon(team, { image_default: true, image_230: large });
          team.slack.addPicture(large, () => imageAnswer(pngOf(230, 230)));
          const toldBefore = membersChangedTold(team);
          yield* connectWorkspace(team, team.ada);
          assert.strictEqual(membersChangedTold(team), toldBefore);
          assert.deepStrictEqual(team.slack.picturesAsked, []);
          assert.lengthOf(slackIconKeys(team), 0);
        }),
      ),
    timeout,
  );

  it.live(
    "never replaces a picture the workspace has, nor comes back after a removal",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const large = slackIconAddress(230);
          giveTeamIcon(team, { image_230: large });
          team.slack.addPicture(large, () => imageAnswer(pngOf(230, 230)));
          // Ada chose one, then removed it.
          const chosen = yield* put(team.fetchSlack, team.workspaceId, team.ada, pngOf(48, 48));
          assert.strictEqual(chosen.iconVersion, 1);
          yield* expectJson(
            yield* removeRaw(team.fetchSlack, team.workspaceId, team.ada),
            200,
            Workspace,
          );
          const toldBefore = membersChangedTold(team);
          yield* connectWorkspace(team, team.ada);
          assert.strictEqual(membersChangedTold(team), toldBefore);
          // Slack is not even asked.
          assert.notInclude(team.slack.calls, "team.info");
          assert.deepStrictEqual(team.slack.picturesAsked, []);
          assert.strictEqual(
            (yield* listed(team.fetchSlack, team.ada)).workspaces[0]?.iconVersion,
            null,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "is left alone when the workspace already has one",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const large = slackIconAddress(230);
          giveTeamIcon(team, { image_230: large });
          team.slack.addPicture(large, () => imageAnswer(pngOf(230, 230)));
          yield* put(team.fetchSlack, team.workspaceId, team.ada, pngOf(48, 48));
          const toldBefore = membersChangedTold(team);
          yield* connectWorkspace(team, team.ada);
          assert.strictEqual(membersChangedTold(team), toldBefore);
          assert.deepStrictEqual(team.slack.picturesAsked, []);
          const served = yield* read(team.fetchSlack, team.workspaceId, team.ada, 1);
          assert.deepStrictEqual(yield* bytesOf(served), pngOf(48, 48));
        }),
      ),
    timeout,
  );

  it.live(
    "never fails the connection: team.info failing, the picture missing, or not an image",
    () =>
      Effect.gen(function* () {
        for (const setUp of [
          (team: SlackTeam) => {
            const large = slackIconAddress(230);
            giveTeamIcon(team, { image_230: large });
            team.slack.addPicture(large, () => imageAnswer(pngOf(230, 230)));
            team.slack.loseAnswerNext("team.info");
          },
          (team: SlackTeam) => giveTeamIcon(team, { image_230: slackIconAddress(230) }),
          (team: SlackTeam) => {
            const large = slackIconAddress(230);
            giveTeamIcon(team, { image_230: large });
            team.slack.addPicture(large, () => imageAnswer(svgBytes, "image/svg+xml"));
          },
          (team: SlackTeam) => {
            // Off Slack's picture hosts.
            const elsewhere = "https://example.com/team_230.png";
            giveTeamIcon(team, { image_230: elsewhere });
            team.slack.addPicture(elsewhere, () => imageAnswer(pngOf(230, 230)));
          },
        ]) {
          yield* withSlackTeam((team) =>
            Effect.gen(function* () {
              setUp(team);
              const toldBefore = membersChangedTold(team);
              const finished = yield* connectWorkspace(team, team.ada);
              assert.strictEqual(finished.connection.workspace?.status, "connected");
              assert.strictEqual(membersChangedTold(team), toldBefore);
              assert.lengthOf(slackIconKeys(team), 0);
            }),
          );
        }
      }),
    timeout * 3,
  );
});
