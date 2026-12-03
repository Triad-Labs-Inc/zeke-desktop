import { assert, describe, it } from "@effect/vitest";
import {
  type ChannelMessage,
  findChannelAccess,
  findLinkedChannel,
  findSlackAuthorReader,
  findSlackFileToDownload,
  findWorkspaceMember,
  listMessagesBefore,
} from "@zeke/db";
import {
  markSlackChannelPrivateForTests,
  setSlackFileStateForTests,
  slackTsOfMessageForTests,
  tombstoneAsBeforeFilesForTests,
} from "@zeke/db/testing";
import {
  ChannelList,
  ChannelNotFound,
  DownloadingTooFast,
  FileNotFound,
  MessagePage,
  channelMessagesPath,
  SlackChannelLinked,
  SlackChannelsPage,
  SlackFileTryLater,
  SlackFileUnreachable,
  slackDownloadStartLimit,
  slackEventsPath,
  WorkspaceActionNotAllowed,
  WorkspaceNotFound,
  workspaceChannelsPath,
  workspaceSlackChannelsPath,
  workspaceSlackLinkPath,
  workspaceSlackLinksPath,
} from "@zeke/shared";
import { maxFileSize } from "@zeke/shared/messageFileRules";
import {
  messageSlackFileDownloadPath,
  slackFileTryLaterSentence,
  slackFileUnreachableSentence,
} from "@zeke/shared/slackFiles";
import { Duration, Effect, Redacted, Schema } from "effect";
import { SlackNotInChannel, SlackRefused } from "../src/slack/slackApi.ts";
import {
  type SlackFileReader,
  type SlackFileReaderSource,
  slackFileReadersAtMost,
  slackFileReadersFor,
} from "../src/slack/slackFileReaders.ts";
import {
  type FakeSlackFile,
  type FakeSlackMessage,
  fakeFileUrl,
  signedEventRequest,
  slackEvents,
  slackFileObject,
} from "./fakeSlack.ts";
import {
  connectUntilCode,
  connectWorkspace,
  finish,
  slackChangedFor,
  type SlackTeam,
  withSlackTeam,
} from "./slackTestTeam.ts";
import type { TestSession } from "./testBetterAuth.ts";
import { bearer, expectJson, jsonRequest, onDatabase, timeout } from "./testRoutes.ts";

/**
 * Downloading a Slack file left in Slack through the server, against the
 * local Postgres and the local stand-in for Slack (its Web API and its
 * file host, `files.slack.com`): who may, whose token reads it, Slack's
 * rate limits, the answer's headers, where a token may go, the exact
 * length, a body that streams without being held, and the logs. Files,
 * people and texts are invented, and every file's bytes are made here.
 */

const general = "C0000GEN01";
const dana = "U0000DAN01";
const bot = "U0000BOT01";

/** Thirty days ago, in whole seconds. */
const base = Math.floor(Date.now() / 1000) - 30 * 86_400;
const boundary = `${base + 1000}.000100`;
/** A live Slack `ts` `n` seconds after the boundary. */
const live = (n: number) => `${base + 2000 + n}.000200`;

/** What Slack says when the message is shared: past Zeke's copy limit, so it stays in Slack. */
const claimedTooLarge = maxFileSize + 1;

/** Plain bytes of `length`, from a seed. */
const plainBytes = (length: number, seed = 3) => {
  const bytes = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) {
    bytes[index] = (index * 31 + seed) % 251;
  }
  return bytes;
};

const sameBytes = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((byte, index) => byte === b[index]);

interface Linked {
  readonly channelId: string;
  readonly linkId: string;
}

/**
 * Ada (owner) connects the workspace and Linus (member) his own Slack;
 * Grace (admin) and Mary (guest) have no Slack, and Dana is only in
 * Slack. Slack's general is linked to Zeke's general.
 */
const linkGeneral = (team: SlackTeam) =>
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
    });
    team.slack.addMessage(general, { type: "message", user: dana, text: "Newest", ts: boundary });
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
    return { channelId: linked.channelId, linkId: linked.linkId } satisfies Linked;
  });

const deliver = (team: SlackTeam, body: unknown) =>
  Effect.gen(function* () {
    const request = yield* signedEventRequest(body);
    const response = yield* team.fetchSlack(slackEventsPath, request);
    assert.strictEqual(response.status, 200);
    return yield* team.takeQueued();
  });

const accessOf = (team: SlackTeam, linked: Linked, session: TestSession) =>
  Effect.gen(function* () {
    const member = yield* findWorkspaceMember({
      workspaceId: team.workspaceId,
      userId: session.user.id,
    });
    return yield* findChannelAccess(member, linked.channelId);
  });

const messageAt = (team: SlackTeam, linked: Linked, ts: string) =>
  onDatabase(
    team.database,
    Effect.gen(function* () {
      const access = yield* accessOf(team, linked, team.grace);
      const page = yield* listMessagesBefore(access, { before: undefined, limit: 50 });
      for (const message of page.messages) {
        const mapped = yield* slackTsOfMessageForTests(message.id);
        if (mapped?.slackTs === ts) {
          return message;
        }
      }
      return undefined as ChannelMessage | undefined;
    }),
  );

interface Shared {
  readonly messageId: string;
  readonly file: FakeSlackFile;
}

/**
 * Slack's `author` shares `file` in general at `ts`, saying it is too large
 * for Zeke to copy, so it stays in Slack; then Slack describes it with its
 * real size. Answers the Zeke message.
 */
const shareLeftInSlack = (
  team: SlackTeam,
  input: {
    readonly ts: string;
    readonly author?: string;
    readonly file: Omit<FakeSlackFile, "shares">;
    readonly extra?: Partial<FakeSlackMessage>;
  },
) =>
  Effect.gen(function* () {
    const ts = input.ts;
    const said: FakeSlackFile = { ...input.file, size: claimedTooLarge, shares: { [general]: ts } };
    team.slack.addFile(said);
    yield* deliver(
      team,
      slackEvents.message(team.slack.teams.test.id, general, {
        type: "message",
        subtype: "file_share",
        user: input.author ?? dana,
        text: "",
        ts,
        files: [slackFileObject(said)],
        ...input.extra,
      }),
    );
    const file: FakeSlackFile = { ...input.file, shares: { [general]: ts } };
    team.slack.addFile(file);
    return file;
  });

const shared = (team: SlackTeam, linked: Linked, input: Parameters<typeof shareLeftInSlack>[1]) =>
  Effect.gen(function* () {
    const file = yield* shareLeftInSlack(team, input);
    const message = yield* messageAt(team, linked, input.ts);
    assert.isDefined(message);
    return { messageId: message?.id ?? "", file } satisfies Shared;
  });

const download = (
  team: SlackTeam,
  linked: Linked,
  session: TestSession | null,
  messageId: string,
  position: number | string = 0,
  headers: Record<string, string> = {},
) =>
  team.fetchSlack(
    typeof position === "number"
      ? messageSlackFileDownloadPath(team.workspaceId, linked.channelId, messageId, position)
      : `${channelMessagesPath(team.workspaceId, linked.channelId)}/${encodeURIComponent(messageId)}/slack-files/${position}/download`,
    { headers: { ...(session === null ? {} : bearer(session.token)), ...headers } },
  );

const bodyBytes = (response: Response) =>
  Effect.promise(async () => new Uint8Array(await response.arrayBuffer()));

/** Whether reading the whole body failed (a stream that errored). */
const bodyFails = (response: Response) =>
  Effect.promise(() =>
    response.arrayBuffer().then(
      () => false,
      () => true,
    ),
  );

/** The persons whose tokens called `files.info`, in order. */
const infoCallers = (team: SlackTeam) =>
  team.slack.callers.filter((call) => call.method === "files.info").map((call) => call.userId);

/** The persons whose tokens asked Slack's file host for the bytes, in order. */
const hostCallers = (team: SlackTeam) =>
  team.slack.fileRequests.map((request) =>
    request.authorization === null
      ? null
      : (team.slack.ownerOf(request.authorization.replace(/^Bearer /, "")) ?? "unknown"),
  );

/** Every token went to `files.slack.com` only, and every hop asked for the bytes as they are. */
const assertTokensOnlyToSlack = (team: SlackTeam) => {
  for (const request of team.slack.fileRequests) {
    if (request.withToken) {
      assert.strictEqual(new URL(request.url).hostname, "files.slack.com");
      assert.strictEqual(request.acceptEncoding, "identity");
    }
  }
};

/** A 404 `FileNotFound`'s body, checked, to compare bodies. */
const notFoundBody = (response: Response) =>
  Effect.gen(function* () {
    assert.strictEqual(response.status, 404);
    const text = yield* Effect.promise(() => response.text());
    Schema.decodeUnknownSync(FileNotFound)(JSON.parse(text));
    return text;
  });

/** The `index`-th hop of a chain of redirects on Slack's file host. */
const hop = (index: number) => `https://files.slack.com/files-pri/hop/${index}`;

/** A reader of a source of the test's own that reads with its key for a token. */
const keyReader = (key: string, source: string): SlackFileReader => ({
  source,
  key,
  use: (call) => call(Redacted.make(key)),
});

/** A reader of a source of the test's own that fails without asking Slack. */
const failingReader = (key: string, failure: unknown): SlackFileReader => ({
  source: "test",
  key,
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fails as Slack's answer would
  use: (() => Effect.fail(failure)) as SlackFileReader["use"],
});

describe("downloading a Slack file left in Slack", () => {
  it.live(
    "a member with no Slack account downloads it, streamed with exact headers and stored nowhere",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const bytes = plainBytes(5000);
          const { messageId } = yield* shared(team, linked, {
            ts: live(1),
            file: {
              id: "F0000RES01",
              name: "Résumé – plan 2026.pdf",
              bytes,
              // Slack's word for the type is never repeated.
              contentType: "text/html; charset=utf-8",
            },
          });
          // The page says it may be downloaded.
          const page = yield* expectJson(
            yield* team.fetchSlack(channelMessagesPath(team.workspaceId, linked.channelId), {
              headers: bearer(team.grace.token),
            }),
            200,
            MessagePage,
          );
          const listed = page.messages.find((message) => message.id === messageId);
          assert.deepStrictEqual(
            listed?.slackFiles?.map((file) => [file.state, file.downloadable]),
            [["in-slack", true]],
          );
          const response = yield* download(team, linked, team.grace, messageId);
          assert.strictEqual(response.status, 200);
          assert.deepStrictEqual(Object.fromEntries(response.headers.entries()), {
            "accept-ranges": "none",
            "cache-control": "private, no-store, no-transform",
            "content-disposition": `attachment; filename="R_sum_ _ plan 2026.pdf"; filename*=UTF-8''R%C3%A9sum%C3%A9%20%E2%80%93%20plan%202026.pdf`,
            "content-length": "5000",
            "content-security-policy": "default-src 'none'; sandbox; frame-ancestors 'none'",
            "content-type": "application/octet-stream",
            "cross-origin-resource-policy": "same-origin",
            "x-content-type-options": "nosniff",
          });
          assert.isTrue(sameBytes(yield* bodyBytes(response), bytes));
          // Nothing was stored.
          assert.strictEqual(team.files.objects.size, 0);
          assertTokensOnlyToSlack(team);
        }),
      ),
    timeout,
  );

  it.live(
    "a channel the person cannot see is ChannelNotFound first; every file they may not download is one FileNotFound",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const { messageId } = yield* shared(team, linked, {
            ts: live(1),
            file: { id: "F0000ONE01", name: "one.bin", bytes: plainBytes(100) },
          });
          // Not signed in, not a member, not in the channel (a guest): before any file.
          assert.strictEqual((yield* download(team, linked, null, messageId)).status, 401);
          yield* expectJson(
            yield* download(team, linked, team.eve, messageId),
            404,
            WorkspaceNotFound,
          );
          yield* expectJson(
            yield* download(team, linked, team.mary, messageId),
            404,
            ChannelNotFound,
          );
          yield* expectJson(
            yield* download(team, linked, team.mary, "not-a-uuid", "x"),
            404,
            ChannelNotFound,
          );
          // Another page, of another site or another host of this one, is
          // refused before Slack is asked.
          const callsBefore = team.slack.calls.length;
          for (const site of ["cross-site", "same-site", " Same-Site "]) {
            yield* expectJson(
              yield* download(team, linked, team.grace, messageId, 0, { "sec-fetch-site": site }),
              403,
              WorkspaceActionNotAllowed,
            );
          }
          assert.strictEqual(team.slack.calls.length, callsBefore);
          // The person's own page, or no page at all, may download.
          for (const site of ["same-origin", "none"]) {
            const allowed = yield* download(team, linked, team.grace, messageId, 0, {
              "sec-fetch-site": site,
            });
            assert.strictEqual(allowed.status, 200);
            yield* bodyBytes(allowed);
          }
          // A new minute for the person's downloads (`slackDownloadStartLimit`).
          team.recordedRooms.slackDownloads.clear();
          const bodies = new Set<string>();
          for (const [id, position] of [
            [messageId, "1"],
            [messageId, "10"],
            [messageId, "01"],
            [messageId, "99999999999999999999"],
            [messageId, "-1"],
            [messageId, "a"],
            ["not-a-uuid", "0"],
            [crypto.randomUUID(), "0"],
          ] as const) {
            bodies.add(
              yield* notFoundBody(yield* download(team, linked, team.grace, id, position)),
            );
          }
          // On its way into Zeke, remote, or of a link that stopped: not here.
          for (const [state, reason] of [
            ["queued", null],
            ["in-slack", "not-hosted"],
            ["in-slack", "unlinked"],
          ] as const) {
            yield* onDatabase(
              team.database,
              setSlackFileStateForTests({ messageId, position: 0, state, reason }),
            );
            bodies.add(yield* notFoundBody(yield* download(team, linked, team.grace, messageId)));
          }
          // A copy that failed may still be downloaded.
          team.recordedRooms.slackDownloads.clear();
          yield* onDatabase(
            team.database,
            setSlackFileStateForTests({
              messageId,
              position: 0,
              state: "in-slack",
              reason: "unreadable",
            }),
          );
          assert.strictEqual((yield* download(team, linked, team.grace, messageId)).status, 200);
          // A private Slack channel never streams into a public Zeke channel.
          yield* onDatabase(
            team.database,
            markSlackChannelPrivateForTests({
              workspaceId: team.workspaceId,
              slackChannelId: general,
            }),
          );
          bodies.add(yield* notFoundBody(yield* download(team, linked, team.grace, messageId)));
          assert.strictEqual(bodies.size, 1);
          assert.strictEqual(team.slack.callers.length > 0, true);
        }),
      ),
    timeout,
  );

  it.live("a deleted message's file and an unlinked channel's are not found", () =>
    withSlackTeam((team) =>
      Effect.gen(function* () {
        const linked = yield* linkGeneral(team);
        const first = yield* shared(team, linked, {
          ts: live(1),
          file: { id: "F0000DEL01", name: "gone.bin", bytes: plainBytes(10) },
        });
        const second = yield* shared(team, linked, {
          ts: live(2),
          file: { id: "F0000UNL01", name: "kept.bin", bytes: plainBytes(10) },
        });
        yield* onDatabase(team.database, tombstoneAsBeforeFilesForTests(first.messageId));
        yield* expectJson(
          yield* download(team, linked, team.grace, first.messageId),
          404,
          FileNotFound,
        );
        // A message of this channel named under another channel's path.
        const made = yield* team.fetchSlack(
          workspaceChannelsPath(team.workspaceId),
          jsonRequest("POST", team.ada.token, { name: "elsewhere", visibility: "public" }),
        );
        assert.strictEqual(made.status, 200);
        const channels = yield* expectJson(
          yield* team.fetchSlack(workspaceChannelsPath(team.workspaceId), {
            headers: bearer(team.ada.token),
          }),
          200,
          ChannelList,
        );
        const other = channels.channels.find((channel) => channel.name === "elsewhere");
        assert.isDefined(other);
        yield* expectJson(
          yield* download(
            team,
            { channelId: other?.id ?? "", linkId: linked.linkId },
            team.ada,
            second.messageId,
          ),
          404,
          FileNotFound,
        );
        const unlinked = yield* team.fetchSlack(
          workspaceSlackLinkPath(team.workspaceId, linked.linkId),
          jsonRequest("DELETE", team.ada.token, {}),
        );
        assert.strictEqual(unlinked.status, 200);
        yield* expectJson(
          yield* download(team, linked, team.grace, second.messageId),
          404,
          FileNotFound,
        );
      }),
    ),
  );

  it.live(
    "the author's own token reads it first, then the channel's readers, each person once",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const linus = team.slack.people.linus.id;
          const ada = team.slack.people.ada.id;
          const { messageId } = yield* shared(team, linked, {
            ts: live(1),
            author: linus,
            file: { id: "F0000LIN01", name: "his.bin", bytes: plainBytes(64) },
          });
          const ok = yield* download(team, linked, team.grace, messageId);
          assert.strictEqual(ok.status, 200);
          yield* bodyBytes(ok);
          assert.deepStrictEqual(infoCallers(team), [linus]);
          assert.deepStrictEqual(hostCallers(team), [linus]);
          // His token dies at Slack: it is marked, and Ada's reads it.
          team.slack.revokePerson(linus);
          team.slack.callers.splice(0);
          team.slack.fileRequests.splice(0);
          const next = yield* download(team, linked, team.grace, messageId);
          assert.strictEqual(next.status, 200);
          yield* bodyBytes(next);
          assert.deepStrictEqual(infoCallers(team), [linus, ada]);
          assert.deepStrictEqual(hostCallers(team), [ada]);
          assert.isAtLeast(slackChangedFor(team).length, 1);
          // Marked disconnected: never asked again.
          team.slack.callers.splice(0);
          const third = yield* download(team, linked, team.grace, messageId);
          yield* bodyBytes(third);
          assert.deepStrictEqual(infoCallers(team), [ada]);
        }),
      ),
    timeout,
  );

  it.live(
    "every other refusal moves to the next reader, at most four are tried, and a source put first is used first",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* linkGeneral(team);
            const { messageId } = yield* shared(team, linked, {
              ts: live(1),
              file: { id: "F0000ORD01", name: "order.bin", bytes: plainBytes(32) },
            });
            const response = yield* download(team, linked, team.grace, messageId);
            assert.strictEqual(response.status, 200);
            yield* bodyBytes(response);
            // Three of the test's own failed; Ada, the fourth, read it.
            assert.deepStrictEqual(infoCallers(team), [team.slack.people.ada.id]);
          }),
        undefined,
        {
          fileReaderSources: (sources) => [
            {
              source: "test",
              readers: () =>
                Effect.succeed([
                  failingReader("a", new SlackNotInChannel()),
                  failingReader("b", new SlackRefused({ code: "file_not_found" })),
                  failingReader("c", new SlackRefused({ code: "missing_scope" })),
                ]),
            },
            ...sources,
          ],
        },
      ),
    timeout,
  );

  it.live("four readers that fail leave the rest untried: nobody can reach it", () =>
    withSlackTeam(
      (team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const { messageId } = yield* shared(team, linked, {
            ts: live(1),
            file: { id: "F0000CAP01", name: "cap.bin", bytes: plainBytes(32) },
          });
          const refused = yield* expectJson(
            yield* download(team, linked, team.grace, messageId),
            409,
            SlackFileUnreachable,
          );
          assert.strictEqual(refused.message, slackFileUnreachableSentence);
          assert.deepStrictEqual(infoCallers(team), []);
        }),
      undefined,
      {
        fileReaderSources: (sources) => [
          {
            source: "test",
            readers: () =>
              Effect.succeed(
                ["a", "b", "c", "d", "e"].map((key) => failingReader(key, new SlackNotInChannel())),
              ),
          },
          ...sources,
        ],
      },
    ),
  );

  it.live("a bot source put before the others reads it with its own token", () =>
    withSlackTeam(
      (team) =>
        Effect.gen(function* () {
          currentSlack = team.slack;
          const linked = yield* linkGeneral(team);
          const { messageId } = yield* shared(team, linked, {
            ts: live(1),
            author: team.slack.people.linus.id,
            file: { id: "F0000BOT01", name: "bot.bin", bytes: plainBytes(32) },
          });
          const response = yield* download(team, linked, team.grace, messageId);
          assert.strictEqual(response.status, 200);
          yield* bodyBytes(response);
          assert.deepStrictEqual(infoCallers(team), [bot]);
          assert.deepStrictEqual(hostCallers(team), [bot]);
        }),
      undefined,
      {
        fileReaderSources: (sources) => {
          let token: string | undefined;
          const source: SlackFileReaderSource = {
            source: "bot",
            readers: () =>
              Effect.succeed([
                {
                  source: "bot",
                  key: "bot",
                  use: (call) => call(Redacted.make(token ?? "")),
                },
              ]),
          };
          return [
            {
              ...source,
              readers: (target) =>
                Effect.suspend(() => {
                  // Minted on first use, once the stand-in exists.
                  token ??= currentSlack?.issueToken(bot, "files:read") ?? "";
                  return source.readers(target);
                }),
            },
            ...sources,
          ];
        },
      },
    ).pipe(Effect.ensuring(Effect.sync(() => (currentSlack = undefined)))),
  );

  it.live(
    "a file deleted in Slack, or one no connected account can read, is unreachable",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const first = yield* shared(team, linked, {
            ts: live(1),
            file: { id: "F0000GON01", name: "gone.bin", bytes: plainBytes(32) },
          });
          // Slack says deleted: nobody after the first is asked.
          team.slack.refuseCalls("files.info", "file_deleted");
          yield* expectJson(
            yield* download(team, linked, team.grace, first.messageId),
            409,
            SlackFileUnreachable,
          );
          assert.strictEqual(infoCallers(team).length, 1);
          team.slack.refuseCalls("files.info", null);
          // Not found for every reader.
          team.slack.removeFile(first.file.id);
          team.slack.callers.splice(0);
          yield* expectJson(
            yield* download(team, linked, team.grace, first.messageId),
            409,
            SlackFileUnreachable,
          );
          assert.strictEqual(infoCallers(team).length, 2);
          // No connected account left that works.
          const second = yield* shared(team, linked, {
            ts: live(2),
            file: { id: "F0000TOK01", name: "token.bin", bytes: plainBytes(32) },
          });
          team.slack.revokePerson(team.slack.people.ada.id);
          team.slack.revokePerson(team.slack.people.linus.id);
          yield* expectJson(
            yield* download(team, linked, team.grace, second.messageId),
            409,
            SlackFileUnreachable,
          );
          // Both marked: the workspace's last token went, and its links with
          // it, so the file is no longer one to download.
          team.slack.callers.splice(0);
          yield* expectJson(
            yield* download(team, linked, team.grace, second.messageId),
            404,
            FileNotFound,
          );
          assert.deepStrictEqual(infoCallers(team), []);
        }),
      ),
    timeout,
  );

  it.live("Slack's rate limits and outages answer try later, and a pause stops the next call", () =>
    withSlackTeam((team) =>
      Effect.gen(function* () {
        const linked = yield* linkGeneral(team);
        const { messageId } = yield* shared(team, linked, {
          ts: live(1),
          file: { id: "F0000LIM01", name: "limits.bin", bytes: plainBytes(32) },
        });
        team.slack.rateLimitNext("files.info", 30);
        const limited = yield* expectJson(
          yield* download(team, linked, team.grace, messageId),
          429,
          SlackFileTryLater,
        );
        assert.strictEqual(limited.message, slackFileTryLaterSentence);
        assert.strictEqual(limited.retryAfterSeconds, 30);
        // The pause holds for every download of the workspace: Slack is not asked.
        const calls = team.slack.calls.length;
        const paused = yield* expectJson(
          yield* download(team, linked, team.grace, messageId),
          429,
          SlackFileTryLater,
        );
        assert.isAtMost(paused.retryAfterSeconds, 30);
        assert.isAtLeast(paused.retryAfterSeconds, 1);
        assert.strictEqual(team.slack.calls.length, calls);
      }),
    ),
  );

  it.live(
    "the file host's 429 pauses downloads, and its 5xx and Slack's outage say try later",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const { messageId, file } = yield* shared(team, linked, {
            ts: live(1),
            file: { id: "F0000HST01", name: "host.bin", bytes: plainBytes(32) },
          });
          team.slack.failNext("files.info");
          const outage = yield* expectJson(
            yield* download(team, linked, team.grace, messageId),
            429,
            SlackFileTryLater,
          );
          assert.strictEqual(outage.retryAfterSeconds, 60);
          let answer: "500" | "429" = "500";
          team.slack.answerFileAt(fakeFileUrl(file), () =>
            answer === "500"
              ? new Response("", { status: 503 })
              : new Response("", { status: 429, headers: { "retry-after": "45" } }),
          );
          const failing = yield* expectJson(
            yield* download(team, linked, team.grace, messageId),
            429,
            SlackFileTryLater,
          );
          assert.strictEqual(failing.retryAfterSeconds, 60);
          answer = "429";
          const limited = yield* expectJson(
            yield* download(team, linked, team.grace, messageId),
            429,
            SlackFileTryLater,
          );
          assert.strictEqual(limited.retryAfterSeconds, 45);
          const asked = team.slack.fileRequests.length;
          const infos = infoCallers(team).length;
          yield* expectJson(
            yield* download(team, linked, team.grace, messageId),
            429,
            SlackFileTryLater,
          );
          assert.strictEqual(team.slack.fileRequests.length, asked);
          assert.strictEqual(infoCallers(team).length, infos);
        }),
      ),
  );

  it.live("everything before the stream has a budget: past it, try later", () =>
    withSlackTeam(
      (team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const { messageId, file } = yield* shared(team, linked, {
            ts: live(1),
            file: { id: "F0000SLO01", name: "slow.bin", bytes: plainBytes(32) },
          });
          // Headers that never come, until the request is given up.
          team.slack.answerFileAt(
            fakeFileUrl(file),
            (request) =>
              new Promise<Response>((_resolve, reject) => {
                request.signal.addEventListener("abort", () => reject(new Error("aborted")));
              }),
          );
          const started = Date.now();
          const later = yield* expectJson(
            yield* download(team, linked, team.grace, messageId),
            429,
            SlackFileTryLater,
          );
          assert.strictEqual(later.retryAfterSeconds, 60);
          assert.isBelow(Date.now() - started, 5000);
        }),
      undefined,
      { fileDownload: { budget: Duration.millis(300) } },
    ),
  );

  it.live(
    "a body the file host answers just as the budget runs out is cancelled, not left open",
    () =>
      withSlackTeam(
        (team) =>
          Effect.gen(function* () {
            const linked = yield* linkGeneral(team);
            const { messageId, file } = yield* shared(team, linked, {
              ts: live(1),
              file: { id: "F0000LAT01", name: "late.bin", bytes: plainBytes(32) },
            });
            // A host that answers after Zeke gave up, as if the answer was
            // already on its way when the budget ran out.
            const cancelled = Promise.withResolvers<void>();
            team.slack.answerFileAt(
              fakeFileUrl(file),
              (request) =>
                new Promise<Response>((resolve) => {
                  request.signal.addEventListener("abort", () => {
                    setTimeout(() => {
                      const body = new ReadableStream<Uint8Array>({
                        cancel: () => cancelled.resolve(),
                      });
                      resolve(new Response(body, { status: 200 }));
                    }, 10);
                  });
                }),
            );
            yield* expectJson(
              yield* download(team, linked, team.grace, messageId),
              429,
              SlackFileTryLater,
            );
            // Cancelled within moments; a body left open never is.
            yield* Effect.promise(() => cancelled.promise).pipe(
              Effect.timeout(Duration.seconds(2)),
            );
          }),
        undefined,
        { fileDownload: { budget: Duration.millis(300) } },
      ),
  );

  it.live(
    "a token goes only to files.slack.com over https, never through a redirect elsewhere or a fourth one",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const elsewhere = [
            "https://files.example.invalid/files-pri/x/download/a.bin",
            "https://files.slack.com:8443/files-pri/x/download/a.bin",
            "https://user:secret@files.slack.com/files-pri/x/download/a.bin",
            "https://files.slack.com.example.invalid/files-pri/x/download/a.bin",
            "http://files.slack.com/files-pri/x/download/a.bin",
          ];
          let n = 0;
          for (const address of elsewhere) {
            n += 1;
            const { messageId } = yield* shared(team, linked, {
              ts: live(n),
              file: {
                id: `F0000HOS0${n}`,
                name: "a.bin",
                bytes: plainBytes(16),
                downloadUrl: address,
              },
            });
            yield* expectJson(
              yield* download(team, linked, team.grace, messageId),
              409,
              SlackFileUnreachable,
            );
          }
          const asked = [
            ...team.slack.fileRequests.map((request) => request.url),
            ...team.slack.picturesAsked,
          ];
          for (const address of elsewhere) {
            assert.notInclude(asked, address);
            assert.notInclude(asked, new URL(address).href);
          }
          // A redirect off Slack's host is never followed.
          n += 1;
          const offHost = yield* shared(team, linked, {
            ts: live(n),
            file: { id: "F0000RED01", name: "red.bin", bytes: plainBytes(16) },
          });
          const steal = "https://files.example.invalid/steal";
          team.slack.answerFileAt(
            fakeFileUrl(offHost.file),
            () => new Response("", { status: 302, headers: { location: steal } }),
          );
          yield* expectJson(
            yield* download(team, linked, team.grace, offHost.messageId),
            409,
            SlackFileUnreachable,
          );
          assert.notInclude(
            team.slack.fileRequests.map((request) => request.url),
            steal,
          );
          // Three redirects on the host are followed; a fourth is not.
          n += 1;
          const chain = yield* shared(team, linked, {
            ts: live(n),
            file: { id: "F0000CHN01", name: "chain.bin", bytes: plainBytes(16) },
          });
          team.slack.answerFileAt(
            fakeFileUrl(chain.file),
            () => new Response("", { status: 302, headers: { location: hop(1) } }),
          );
          for (const index of [1, 2, 3]) {
            team.slack.answerFileAt(
              hop(index),
              () => new Response("", { status: 302, headers: { location: hop(index + 1) } }),
            );
          }
          team.slack.fileRequests.splice(0);
          yield* expectJson(
            yield* download(team, linked, team.grace, chain.messageId),
            409,
            SlackFileUnreachable,
          );
          const urls = team.slack.fileRequests.map((request) => request.url);
          assert.notInclude(urls, hop(4));
          // Each reader followed at most three: four requests each.
          assert.strictEqual(urls.filter((url) => url === hop(3)).length, 2);
          team.slack.answerFileAt(hop(3), () => new Response(new Blob([plainBytes(16).slice()])));
          const through = yield* download(team, linked, team.grace, chain.messageId);
          assert.strictEqual(through.status, 200);
          assert.isTrue(sameBytes(yield* bodyBytes(through), plainBytes(16)));
          assertTokensOnlyToSlack(team);
        }),
      ),
    timeout,
  );

  it.live(
    "the body is held to the size files.info said: more or fewer bytes break it, a larger length is refused",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const more = yield* shared(team, linked, {
            ts: live(1),
            file: { id: "F0000MOR01", name: "more.bin", bytes: plainBytes(100), extraBytes: 50 },
          });
          const tooLong = yield* download(team, linked, team.grace, more.messageId);
          assert.strictEqual(tooLong.status, 200);
          assert.strictEqual(tooLong.headers.get("content-length"), "100");
          assert.isTrue(yield* bodyFails(tooLong));
          const fewer = yield* shared(team, linked, {
            ts: live(2),
            file: { id: "F0000FEW01", name: "fewer.bin", bytes: plainBytes(100) },
          });
          team.slack.answerFileAt(
            fakeFileUrl(fewer.file),
            () => new Response(new Blob([plainBytes(60).slice()]), { status: 200 }),
          );
          const tooShort = yield* download(team, linked, team.grace, fewer.messageId);
          assert.strictEqual(tooShort.status, 200);
          assert.isTrue(yield* bodyFails(tooShort));
          const said = yield* shared(team, linked, {
            ts: live(3),
            file: {
              id: "F0000LEN01",
              name: "length.bin",
              bytes: plainBytes(100),
              contentLength: 101,
            },
          });
          yield* expectJson(
            yield* download(team, linked, team.grace, said.messageId),
            409,
            SlackFileUnreachable,
          );
        }),
      ),
    timeout,
  );

  it.live("a program's bytes never leave: its stream fails before them", () =>
    withSlackTeam((team) =>
      Effect.gen(function* () {
        const linked = yield* linkGeneral(team);
        const program = plainBytes(5000);
        program.set([0x7f, 0x45, 0x4c, 0x46]);
        const { messageId } = yield* shared(team, linked, {
          ts: live(1),
          file: { id: "F0000ELF01", name: "tool.bin", bytes: program },
        });
        const response = yield* download(team, linked, team.grace, messageId);
        assert.strictEqual(response.status, 200);
        assert.isTrue(yield* bodyFails(response));
        // A file that is no program streams whole.
        const plain = plainBytes(5000);
        const other = yield* shared(team, linked, {
          ts: live(2),
          file: { id: "F0000TXT09", name: "notes.bin", bytes: plain },
        });
        const fine = yield* download(team, linked, team.grace, other.messageId);
        assert.isTrue(sameBytes(yield* bodyBytes(fine), plain));
      }),
    ),
  );

  it.live("a file over 1 GB streams through as it is made, never held whole", () =>
    withSlackTeam((team) =>
      Effect.gen(function* () {
        const linked = yield* linkGeneral(team);
        const chunk = 1024 * 1024;
        // Past Zeke's copy limit, so it stays in Slack.
        const chunks = 1100;
        let made = 0;
        const { messageId } = yield* shared(team, linked, {
          ts: live(1),
          file: {
            id: "F0000HUG01",
            name: "huge.mov",
            bytes: new Uint8Array(0),
            size: chunk * chunks,
            body: () =>
              new ReadableStream<Uint8Array>({
                pull(controller) {
                  if (made === chunks) {
                    controller.close();
                    return;
                  }
                  made += 1;
                  controller.enqueue(new Uint8Array(chunk).fill(made % 256));
                },
              }),
          },
        });
        const response = yield* download(team, linked, team.grace, messageId);
        assert.strictEqual(response.status, 200);
        assert.strictEqual(response.headers.get("content-length"), String(chunk * chunks));
        const reader = response.body?.getReader();
        assert.isDefined(reader);
        let received = 0;
        while (received < 4 * chunk) {
          const read = yield* Effect.promise(() => reader.read());
          assert.isFalse(read.done);
          received += read.value?.byteLength ?? 0;
        }
        // The first bytes arrived long before the file was made.
        assert.isBelow(made, chunks / 2);
        yield* Effect.promise(() => reader.cancel());
      }),
    ),
  );

  it.live(
    "one download of a file at a time per person, released when its stream ends and when it is cancelled",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          // Each download's body stays open until the test ends it.
          const opened: Array<ReadableStreamDefaultController<Uint8Array>> = [];
          const { messageId } = yield* shared(team, linked, {
            ts: live(1),
            file: {
              id: "F0000ONE02",
              name: "held.bin",
              bytes: new Uint8Array(0),
              size: 4,
              body: () =>
                new ReadableStream<Uint8Array>({
                  start(controller) {
                    opened.push(controller);
                  },
                }),
            },
          });
          const first = yield* download(team, linked, team.grace, messageId);
          assert.strictEqual(first.status, 200);
          // On its way: the same file again is refused, before Slack is asked.
          const callsBefore = team.slack.calls.length;
          const refused = yield* expectJson(
            yield* download(team, linked, team.grace, messageId),
            429,
            DownloadingTooFast,
          );
          assert.strictEqual(
            refused.message,
            "You are downloading too fast. Try again in a moment.",
          );
          assert.strictEqual(team.slack.calls.length, callsBefore);
          // Someone else may download it meanwhile.
          const other = yield* download(team, linked, team.ada, messageId);
          assert.strictEqual(other.status, 200);
          yield* Effect.promise(() => other.body?.cancel() ?? Promise.resolve());

          // Its stream ends: the lease with it.
          opened[0]?.enqueue(new Uint8Array([1, 2, 3, 4]));
          opened[0]?.close();
          assert.deepStrictEqual([...(yield* bodyBytes(first))], [1, 2, 3, 4]);
          const second = yield* download(team, linked, team.grace, messageId);
          assert.strictEqual(second.status, 200);

          // The person stops it: the lease ends too.
          yield* Effect.promise(() => second.body?.cancel() ?? Promise.resolve());
          const third = yield* download(team, linked, team.grace, messageId);
          assert.strictEqual(third.status, 200);
          yield* Effect.promise(() => third.body?.cancel() ?? Promise.resolve());
        }),
      ),
  );

  it.live("at most slackDownloadStartLimit starts a minute per person, refused ones counted", () =>
    withSlackTeam((team) =>
      Effect.gen(function* () {
        const linked = yield* linkGeneral(team);
        const { messageId } = yield* shared(team, linked, {
          ts: live(1),
          file: { id: "F0000MNY01", name: "many.bin", bytes: plainBytes(8) },
        });
        for (let start = 0; start < slackDownloadStartLimit; start += 1) {
          const response = yield* download(team, linked, team.grace, messageId);
          assert.strictEqual(response.status, 200);
          yield* bodyBytes(response);
        }
        const callsBefore = team.slack.calls.length;
        yield* expectJson(
          yield* download(team, linked, team.grace, messageId),
          429,
          DownloadingTooFast,
        );
        // A file not found counts too, and is refused as well.
        yield* expectJson(
          yield* download(team, linked, team.grace, crypto.randomUUID()),
          429,
          DownloadingTooFast,
        );
        assert.strictEqual(team.slack.calls.length, callsBefore);
        // Another person keeps their own count.
        assert.strictEqual((yield* download(team, linked, team.ada, messageId)).status, 200);
      }),
    ),
  );

  it.live("a download that fails before its stream releases its lease", () =>
    withSlackTeam((team) =>
      Effect.gen(function* () {
        const linked = yield* linkGeneral(team);
        const { messageId, file } = yield* shared(team, linked, {
          ts: live(1),
          file: { id: "F0000FLD01", name: "fails.bin", bytes: plainBytes(8) },
        });
        team.slack.answerFileAt(fakeFileUrl(file), () => new Response("", { status: 503 }));
        for (let attempt = 0; attempt < 2; attempt += 1) {
          yield* expectJson(
            yield* download(team, linked, team.grace, messageId),
            429,
            SlackFileTryLater,
          );
        }
      }),
    ),
  );

  it.live("logs no token, name, id or address", () =>
    withSlackTeam((team) =>
      Effect.gen(function* () {
        const linked = yield* linkGeneral(team);
        const { messageId, file } = yield* shared(team, linked, {
          ts: live(1),
          file: { id: "F0000LOG01", name: "secret-plan.bin", bytes: plainBytes(32) },
        });
        yield* bodyBytes(yield* download(team, linked, team.grace, messageId));
        team.slack.rateLimitNext("files.info", 5);
        yield* download(team, linked, team.grace, messageId);
        team.slack.removeFile(file.id);
        const tokens = team.slack.issuedTokens();
        for (const line of team.logLines) {
          assert.notInclude(line, "secret-plan");
          assert.notInclude(line, file.id);
          assert.notInclude(line, messageId);
          assert.notInclude(line, "files.slack.com");
          for (const token of tokens) {
            assert.notInclude(line, token);
          }
        }
      }),
    ),
  );
});

describe("the file to download and its readers, as the database chooses them", () => {
  it.live("only an active link's file left in Slack for a reason that may be downloaded", () =>
    withSlackTeam((team) =>
      Effect.gen(function* () {
        const linked = yield* linkGeneral(team);
        const { messageId } = yield* shared(team, linked, {
          ts: live(1),
          author: team.slack.people.linus.id,
          file: { id: "F0000DBF01", name: "db.bin", bytes: plainBytes(8) },
        });
        const find = (position = 0) =>
          onDatabase(
            team.database,
            Effect.gen(function* () {
              const access = yield* accessOf(team, linked, team.grace);
              return yield* findSlackFileToDownload(access, { messageId, position }).pipe(
                Effect.map((found) => ({
                  kind: "found" as const,
                  name: found.name,
                  author: found.authorSlackUserId,
                  linkId: found.linked.linkId,
                })),
                Effect.catchTag("MessageFileNotFound", () =>
                  Effect.succeed({ kind: "missing" as const }),
                ),
              );
            }),
          );
        assert.deepStrictEqual(yield* find(), {
          kind: "found",
          name: "db.bin",
          author: team.slack.people.linus.id,
          linkId: linked.linkId,
        });
        assert.deepStrictEqual(yield* find(1), { kind: "missing" });
        assert.deepStrictEqual(yield* find(-1), { kind: "missing" });
        for (const [state, reason, kind] of [
          ["queued", null, "missing"],
          ["in-slack", "not-hosted", "missing"],
          ["in-slack", "unlinked", "missing"],
          ["in-slack", "unreadable", "found"],
          ["in-slack", "too-large", "found"],
        ] as const) {
          yield* onDatabase(
            team.database,
            setSlackFileStateForTests({ messageId, position: 0, state, reason }),
          );
          assert.strictEqual((yield* find()).kind, kind);
        }
        yield* onDatabase(team.database, tombstoneAsBeforeFilesForTests(messageId));
        assert.deepStrictEqual(yield* find(), { kind: "missing" });
      }),
    ),
  );

  it.live("the author's reader is their own connected account of the link's Slack team", () =>
    withSlackTeam((team) =>
      Effect.gen(function* () {
        yield* linkGeneral(team);
        const readerOf = (slackUserId: string) =>
          onDatabase(
            team.database,
            Effect.gen(function* () {
              const linkedChannel = yield* findLinkedChannel({
                teamId: team.slack.teams.test.id,
                slackChannelId: general,
              });
              assert.isDefined(linkedChannel);
              const reader = yield* findSlackAuthorReader(linkedChannel, slackUserId);
              return reader?.userId;
            }),
          );
        assert.strictEqual(yield* readerOf(team.slack.people.linus.id), team.linus.user.id);
        assert.strictEqual(yield* readerOf(team.slack.people.ada.id), team.ada.user.id);
        assert.isUndefined(yield* readerOf(dana));
      }),
    ),
  );

  it.effect("readers are tried in their sources' order, each key once, at most four", () =>
    Effect.gen(function* () {
      let asked = 0;
      const sources: ReadonlyArray<SlackFileReaderSource> = [
        {
          source: "first",
          readers: () => Effect.succeed([keyReader("x", "first"), keyReader("y", "first")]),
        },
        {
          source: "second",
          readers: () =>
            Effect.succeed([
              keyReader("y", "second"),
              keyReader("z", "second"),
              keyReader("w", "second"),
              keyReader("v", "second"),
            ]),
        },
        {
          source: "third",
          readers: () =>
            Effect.sync(() => {
              asked += 1;
              return [keyReader("u", "third")];
            }),
        },
      ];
      const chosen = yield* slackFileReadersFor(sources, {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- no source here reads it
        linked: undefined as never,
        authorSlackUserId: null,
      });
      assert.strictEqual(slackFileReadersAtMost, 4);
      assert.deepStrictEqual(
        chosen.map((entry) => [entry.key, entry.source]),
        [
          ["x", "first"],
          ["y", "first"],
          ["z", "second"],
          ["w", "second"],
        ],
      );
      // A source is not asked once four are chosen.
      assert.strictEqual(asked, 0);
    }),
  );
});

/** The stand-in of the test running, for a source of the test's own that mints its token. */
let currentSlack: SlackTeam["slack"] | undefined;
