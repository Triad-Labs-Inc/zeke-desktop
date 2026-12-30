import { assert, describe, it } from "@effect/vitest";
import {
  type ChannelMessage,
  findChannelAccess,
  findWorkspaceMember,
  listMessagesBefore,
  recordSkippedSlackMessage,
  findLinkedChannel,
  setWorkspaceMessageRetention,
  claimSlackFiles,
  claimSlackJobForUploads,
  finishSlackFileCopy,
  listStuckSlackFiles,
  startSlackFileCopy,
  claimSlackJobs,
  recordSlackUpload,
  settleSlackJob,
} from "@zeke/db";
import {
  deleteSkippedAsBeforeFilesForTests,
  makeSlackFilesDueAgoForTests,
  makeSlackFilesDueForTests,
  tombstoneAsBeforeFilesForTests,
  makeSlackJobsDueForTests,
  ageSlackJobsForTests,
  messageFilesOfWorkspaceForTests,
  setWorkspaceStorageForTests,
  skipAsBeforeFilesForTests,
  slackFilesForTests,
  slackJobsForTests,
  slackTsOfMessageForTests,
  workspaceStorageForTests,
} from "@zeke/db/testing";
import {
  ChannelList,
  channelFilesPath,
  channelMessagesPath,
  fileCompletePath,
  filePiecePath,
  FilePieceStored,
  FileUploadCompleted,
  FileUploadStarted,
  MessagePage,
  MessageSent,
  messagesByPositionPath,
  messageSlackRetryPath,
  SlackChannelLinked,
  SlackChannelsPage,
  slackEventsPath,
  workspaceChannelsPath,
  workspaceSlackChannelsPath,
  workspaceSlackLinksPath,
} from "@zeke/shared";
import { filePieceSize, maxFileSize } from "@zeke/shared/messageFileRules";
import { storagePoolLimit } from "@zeke/shared/storagePool";
import { Duration, Effect, Schema } from "effect";
import { sweepFiles } from "../src/files/fileRemoval.ts";
import { fileKeys } from "../src/FileStore.ts";
import { MessageFiles } from "../src/MessageFiles.ts";
import { Rooms } from "../src/Rooms.ts";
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
  type SlackTeam,
  withSlackTeam,
} from "./slackTestTeam.ts";
import type { TestSession } from "./testBetterAuth.ts";
import { bearer, expectJson, jsonHeaders, jsonRequest, onDatabase, timeout } from "./testRoutes.ts";

/**
 * The Slack bridge's seventh layer against the local Postgres, the local
 * stand-in for Slack and an in-memory file store: a Slack message's files
 * come into Zeke (live, in the history copy, and for messages of files
 * alone skipped before), files Zeke will not copy stay in Slack with
 * "Open in Slack", files deleted in Slack leave, and a Zeke message's
 * files go to Slack as its author. Files, people and texts are invented,
 * and every file's bytes are made here.
 */

const general = "C0000GEN01";
const elsewhere = "C0000OTH01";
const dana = "U0000DAN01";

/** Thirty days ago, in whole seconds. */
const base = Math.floor(Date.now() / 1000) - 30 * 86_400;
/** A Slack `ts` `n` seconds after {@link base}: history, before the boundary. */
const old = (n: number) => `${base + n}.000100`;
/** The channel's newest message when it is linked. */
const boundary = old(1000);
/** A live Slack `ts` `n` seconds after the boundary. */
const live = (n: number) => `${base + 2000 + n}.000200`;

/** A small PNG: its signature, then an IHDR saying 64 by 32. */
const pngOf = (extra = 0) =>
  new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    0,
    0,
    0,
    13,
    0x49,
    0x48,
    0x44,
    0x52,
    0,
    0,
    0,
    64,
    0,
    0,
    0,
    32,
    8,
    6,
    0,
    0,
    0,
    0x1f,
    0x15,
    0xc4,
    0x89,
    ...new Uint8Array(extra).fill(7),
  ]);

/** Plain bytes of `length`, from a seed, which no kind check takes for an image. */
const plainBytes = (length: number, seed = 3) => {
  const bytes = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) {
    bytes[index] = (index * 31 + seed) % 251;
  }
  // Text first, so the first bytes are no image's.
  bytes.set(new TextEncoder().encode("plain notes").subarray(0, length), 0);
  return bytes;
};

const sameBytes = (a: Uint8Array | undefined, b: Uint8Array) =>
  a !== undefined && a.length === b.length && a.every((byte, index) => byte === b[index]);

interface Linked {
  readonly channelId: string;
}

/**
 * Ada (owner) connects the workspace and Linus (member) his own Slack;
 * Dana is only in Slack. Slack's general (with `history` before the
 * boundary) is linked to Zeke's general; the history copy is left queued.
 */
const linkGeneral = (
  team: SlackTeam,
  history: ReadonlyArray<FakeSlackMessage> = [],
  /** Whether Ada is in Slack's general (she is unless a test says not). */
  adaInGeneral = true,
) =>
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
      members: adaInGeneral ? [ada.id, linus.id, dana] : [linus.id, dana],
    });
    team.slack.addChannel({ id: elsewhere, teamId, name: "elsewhere", members: [ada.id, dana] });
    for (const message of history) {
      team.slack.addMessage(general, message);
    }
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
    return { channelId: linked.channelId } satisfies Linked;
  });

/** Sends Slack's signed events to the events address, then hands what was queued to the consumer. */
const deliver = (team: SlackTeam, ...bodies: ReadonlyArray<unknown>) =>
  Effect.gen(function* () {
    for (const body of bodies) {
      const request = yield* signedEventRequest(body);
      const response = yield* team.fetchSlack(slackEventsPath, request);
      assert.strictEqual(response.status, 200);
    }
    return yield* team.takeQueued();
  });

const messageEvent = (team: SlackTeam, fields: FakeSlackMessage) =>
  slackEvents.message(team.slack.teams.test.id, general, { type: "message", ...fields });

/** A file shared in general by the message `ts`, added to the stand-in. */
const fileIn = (
  team: SlackTeam,
  ts: string,
  file: Omit<FakeSlackFile, "shares"> & { readonly shares?: FakeSlackFile["shares"] },
) => {
  const added: FakeSlackFile = { ...file, shares: file.shares ?? { [general]: ts } };
  team.slack.addFile(added);
  return added;
};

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

/** The message of the list Slack wrote at `ts`. */
const messageAt = (team: SlackTeam, messages: ReadonlyArray<ChannelMessage>, ts: string) =>
  Effect.gen(function* () {
    for (const message of messages) {
      const mapped = yield* onDatabase(team.database, slackTsOfMessageForTests(message.id));
      if (mapped?.slackTs === ts) {
        return message;
      }
    }
    return undefined;
  });

const slackFiles = (team: SlackTeam) =>
  onDatabase(team.database, slackFilesForTests(team.workspaceId));

/** The bytes the store holds for file `fileId` of the team's workspace. */
const storedBytes = (team: SlackTeam, fileId: string) =>
  team.files.objects.get(fileKeys(team.workspaceId, fileId).file);

/** No token went anywhere but Slack's file host. */
const assertTokensOnlyToSlack = (team: SlackTeam) => {
  for (const request of team.slack.fileRequests) {
    if (request.withToken) {
      assert.strictEqual(new URL(request.url).hostname, "files.slack.com");
    }
  }
};

describe("files from Slack", () => {
  it.live(
    "a live message's file is copied into Zeke after the message, kind and size from its bytes, the token only to Slack's file host",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          // Two pieces: 8 MiB, then the rest.
          const png = pngOf(filePieceSize + 1000);
          const file = fileIn(team, live(1), { id: "F0000PNG01", name: "diagram.png", bytes: png });
          yield* deliver(
            team,
            messageEvent(team, {
              subtype: "file_share",
              user: dana,
              text: "Here is the diagram",
              ts: live(1),
              files: [slackFileObject(file)],
            }),
          );
          // The message is there at once, its file on its way.
          let shown = yield* messageAt(team, yield* mainList(team, linked), live(1));
          assert.strictEqual(shown?.text, "Here is the diagram");
          assert.deepStrictEqual(shown?.files, []);
          assert.deepStrictEqual(
            shown?.slackFiles.map((entry) => [entry.position, entry.name, entry.state]),
            [[0, "diagram.png", "copying"]],
          );
          assert.strictEqual(team.filesQueued.length, 1);
          const steps = yield* team.takeFiles();
          assert.deepStrictEqual(
            steps.map((step) => step.kind),
            ["ended"],
          );
          shown = yield* messageAt(team, yield* mainList(team, linked), live(1));
          assert.deepStrictEqual(shown?.slackFiles, []);
          const [copied] = shown?.files ?? [];
          assert.strictEqual(copied?.name, "diagram.png");
          assert.strictEqual(copied?.size, png.length);
          assert.strictEqual(copied?.kind, "png");
          assert.strictEqual(copied?.width, 64);
          assert.strictEqual(copied?.height, 32);
          assert.isTrue(sameBytes(storedBytes(team, copied?.id ?? ""), png));
          // Nobody uploaded it in Zeke.
          const rows = yield* onDatabase(
            team.database,
            messageFilesOfWorkspaceForTests(team.workspaceId),
          );
          assert.deepStrictEqual(
            rows.map((row) => [row.status, row.uploaderUserId]),
            [["ready", null]],
          );
          // The room heard of the change, which notifies nobody.
          const changed = team.recordedRooms.told.filter(
            (entry) => entry.command.kind === "MessagesChanged",
          );
          assert.isAtLeast(changed.length, 1);
          assertTokensOnlyToSlack(team);
          assert.isTrue(
            team.slack.fileRequests.some((request) => request.url === fakeFileUrl(file)),
          );
          for (const line of team.logLines) {
            assert.notInclude(line, "diagram");
            assert.notInclude(line, "F0000PNG01");
          }
        }),
      ),
    timeout,
  );

  it.live(
    "a copy counts toward the workspace's storage, and a file the full storage cannot take stays in Slack, still downloadable",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const png = pngOf(1000);
          const first = fileIn(team, live(1), { id: "F0000POOL1", name: "a.png", bytes: png });
          yield* deliver(
            team,
            messageEvent(team, {
              subtype: "file_share",
              user: dana,
              text: "",
              ts: live(1),
              files: [slackFileObject(first)],
            }),
          );
          yield* team.takeFiles();
          const used = yield* onDatabase(team.database, workspaceStorageForTests(team.workspaceId));
          assert.strictEqual(used, png.length);

          // Full: the next file is not copied, and nothing of it is stored.
          const limit = storagePoolLimit(10_000);
          yield* onDatabase(team.database, setWorkspaceStorageForTests(team.workspaceId, limit));
          const second = fileIn(team, live(2), { id: "F0000POOL2", name: "b.png", bytes: png });
          yield* deliver(
            team,
            messageEvent(team, {
              subtype: "file_share",
              user: dana,
              text: "",
              ts: live(2),
              files: [slackFileObject(second)],
            }),
          );
          const objectsBefore = team.files.objects.size;
          yield* team.takeFiles();
          const shown = yield* messageAt(team, yield* mainList(team, linked), live(2));
          assert.deepStrictEqual(shown?.files, []);
          assert.deepStrictEqual(
            shown?.slackFiles.map((entry) => [entry.state, entry.reason, entry.downloadable]),
            [["in-slack", "pool-full", true]],
          );
          assert.strictEqual(team.files.objects.size, objectsBefore);
          assert.strictEqual(
            yield* onDatabase(team.database, workspaceStorageForTests(team.workspaceId)),
            limit,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "a file whose first bytes are a program stays in Slack, nothing of it stored, never offered to download",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const program = new Uint8Array(filePieceSize + 1000);
          // A Windows program: `MZ`, then `PE\0\0` where 0x3C points.
          program.set([0x4d, 0x5a, 0x90, 0x00]);
          new DataView(program.buffer).setUint32(0x3c, 0x80, true);
          program.set([0x50, 0x45, 0x00, 0x00], 0x80);
          const file = fileIn(team, live(1), {
            id: "F0000MZ001",
            name: "notes.bin",
            bytes: program,
          });
          yield* deliver(
            team,
            messageEvent(team, {
              subtype: "file_share",
              user: dana,
              text: "",
              ts: live(1),
              files: [slackFileObject(file)],
            }),
          );
          yield* team.takeFiles();
          const shown = yield* messageAt(team, yield* mainList(team, linked), live(1));
          assert.deepStrictEqual(shown?.files, []);
          assert.deepStrictEqual(
            shown?.slackFiles.map((entry) => [entry.state, entry.reason, entry.downloadable]),
            [["in-slack", "blocked", false]],
          );
          // No piece was kept, and the store's upload was given up.
          assert.strictEqual(team.files.objects.size, 0);
          assert.strictEqual(team.files.uploads.size, 0);
          assert.deepStrictEqual(
            (yield* slackFiles(team)).map((entry) => [entry.state, entry.reason]),
            [["in-slack", "blocked"]],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "a message of files alone is written with an empty text; a file too large or remote stays in Slack with its Slack address",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const notes = fileIn(team, live(1), {
            id: "F0000TXT01",
            name: "notes.txt",
            bytes: plainBytes(300),
          });
          const huge = fileIn(team, live(1), {
            id: "F0000BIG01",
            name: "recording.mov",
            bytes: plainBytes(10),
            size: maxFileSize + 1,
          });
          // A program stays in Slack by its name, never read.
          const program = fileIn(team, live(1), {
            id: "F0000EXE01",
            name: "setup.exe",
            bytes: plainBytes(10),
          });
          const remote = fileIn(team, live(1), {
            id: "F0000EXT01",
            name: "Plan",
            bytes: plainBytes(10),
            mode: "external",
            isExternal: true,
          });
          yield* deliver(
            team,
            messageEvent(team, {
              subtype: "file_share",
              user: dana,
              text: "",
              ts: live(1),
              files: [
                slackFileObject(notes),
                slackFileObject(huge),
                slackFileObject(remote),
                slackFileObject(program),
              ],
            }),
          );
          let shown = yield* messageAt(team, yield* mainList(team, linked), live(1));
          assert.strictEqual(shown?.text, "");
          assert.deepStrictEqual(
            shown?.slackFiles.map((entry) => [entry.position, entry.state]),
            [
              [0, "copying"],
              [1, "in-slack"],
              [2, "in-slack"],
              [3, "in-slack"],
            ],
          );
          // Only Slack's own addresses are kept for "Open in Slack".
          for (const entry of shown?.slackFiles ?? []) {
            assert.match(entry.link ?? "", /^https:\/\/example-team\.slack\.com\/files\//);
          }
          yield* team.takeFiles();
          shown = yield* messageAt(team, yield* mainList(team, linked), live(1));
          assert.deepStrictEqual(
            shown?.files.map((entry) => [entry.name, entry.kind]),
            [["notes.txt", null]],
          );
          assert.deepStrictEqual(
            shown?.slackFiles.map((entry) => [entry.name, entry.reason, entry.downloadable]),
            [
              ["recording.mov", "too-large", true],
              ["Plan", "not-hosted", false],
              ["setup.exe", "blocked", false],
            ],
          );
          // Only the copied file was read.
          assert.isFalse(team.slack.fileRequests.some((request) => request.url.includes("BIG01")));
          assert.isFalse(team.slack.fileRequests.some((request) => request.url.includes("EXE01")));
          // The route answers the files left in Slack with their address.
          const page = yield* expectJson(
            yield* team.fetchSlack(channelMessagesPath(team.workspaceId, linked.channelId), {
              headers: bearer(team.linus.token),
            }),
            200,
            MessagePage,
          );
          const read = page.messages.find((entry) => entry.id === shown?.id);
          assert.deepStrictEqual(
            read?.slackFiles?.map((entry) => [entry.name, entry.state, entry.link !== null]),
            [
              ["recording.mov", "in-slack", true],
              ["Plan", "in-slack", true],
              ["setup.exe", "in-slack", true],
            ],
          );
          // Why each stays in Slack is answered only by position.
          assert.isTrue(read?.slackFiles?.every((entry) => !("reason" in entry)));
          assert.strictEqual(read?.files?.length, 1);
          const byPosition = yield* expectJson(
            yield* team.fetchSlack(messagesByPositionPath(team.workspaceId, linked.channelId), {
              headers: bearer(team.linus.token),
            }),
            200,
            MessagePage,
          );
          assert.deepStrictEqual(
            byPosition.messages
              .find((entry) => entry.id === shown?.id)
              ?.slackFiles?.map((entry) => entry.reason),
            ["too-large", "not-hosted", "blocked"],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "a file whose bytes move to another host, or that brings more bytes than Slack said, stays in Slack and leaves nothing stored",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const moved = fileIn(team, live(1), {
            id: "F0000MOV01",
            name: "moved.bin",
            bytes: plainBytes(100),
            redirectTo: "https://files.example.invalid/steal",
          });
          const bomb = fileIn(team, live(2), {
            id: "F0000BOM01",
            name: "bomb.bin",
            bytes: plainBytes(100),
            extraBytes: 5000,
          });
          yield* deliver(
            team,
            messageEvent(team, {
              user: dana,
              text: "moved",
              ts: live(1),
              files: [slackFileObject(moved)],
            }),
            messageEvent(team, {
              user: dana,
              text: "bomb",
              ts: live(2),
              files: [slackFileObject(bomb)],
            }),
          );
          yield* team.takeFiles();
          const files = yield* slackFiles(team);
          assert.deepStrictEqual(
            files.map((entry) => [entry.state, entry.reason]),
            [
              ["in-slack", "unreadable"],
              ["in-slack", "unreadable"],
            ],
          );
          // The other host was never asked, with a token or without.
          assert.isFalse(
            team.slack.fileRequests.some((request) =>
              request.url.includes("files.example.invalid"),
            ),
          );
          assertTokensOnlyToSlack(team);
          // What the bomb's copy stored is marked for removal, then deleted.
          const rows = yield* onDatabase(
            team.database,
            messageFilesOfWorkspaceForTests(team.workspaceId),
          );
          assert.isTrue(rows.every((row) => row.status === "removing" && row.messageId === null));
          for (const row of rows) {
            assert.isUndefined(storedBytes(team, row.id));
          }
          const shown = yield* mainList(team, linked);
          for (const message of shown) {
            assert.deepStrictEqual(message.files, []);
          }
        }),
      ),
    timeout,
  );

  it.live(
    "a file's kind comes from its bytes, never its name; a file Slack does not share in the channel is not copied",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const html = new TextEncoder().encode("<!DOCTYPE html><script>alert(1)</script>");
          const posing = fileIn(team, live(1), {
            id: "F0000HTM01",
            name: "photo.png",
            bytes: html,
          });
          // A file of another channel, named in this channel's message.
          const foreign = fileIn(team, live(1), {
            id: "F0000FOR01",
            name: "private.txt",
            bytes: plainBytes(50),
            shares: { [elsewhere]: live(1) },
          });
          yield* deliver(
            team,
            messageEvent(team, {
              user: dana,
              text: "look",
              ts: live(1),
              files: [slackFileObject(posing), slackFileObject(foreign)],
            }),
          );
          yield* team.takeFiles();
          const shown = yield* messageAt(team, yield* mainList(team, linked), live(1));
          assert.deepStrictEqual(
            shown?.files.map((entry) => [entry.name, entry.kind, entry.width]),
            [["photo.png", null, null]],
          );
          assert.deepStrictEqual(
            shown?.slackFiles.map((entry) => [entry.name, entry.state]),
            [["private.txt", "in-slack"]],
          );
          assert.isFalse(team.slack.fileRequests.some((request) => request.url.includes("FOR01")));
        }),
      ),
    timeout,
  );

  it.live(
    "a file deleted in Slack leaves the Zeke message, and a message deleted before its copy takes nothing",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const first = fileIn(team, live(1), {
            id: "F0000ONE01",
            name: "one.txt",
            bytes: plainBytes(40),
          });
          const second = fileIn(team, live(1), {
            id: "F0000TWO01",
            name: "two.txt",
            bytes: plainBytes(41),
          });
          const original = {
            user: dana,
            text: "two files",
            ts: live(1),
            files: [slackFileObject(first), slackFileObject(second)],
          };
          yield* deliver(team, messageEvent(team, original));
          yield* team.takeFiles();
          let shown = yield* messageAt(team, yield* mainList(team, linked), live(1));
          assert.strictEqual(shown?.files.length, 2);
          const firstId = shown?.files[0]?.id ?? "";
          // A change that does not show the files (a text edit) drops none.
          yield* deliver(
            team,
            slackEvents.messageChanged(
              team.slack.teams.test.id,
              general,
              { type: "message", user: dana, text: "two files, edited", ts: live(1) },
              live(4),
              { type: "message", ...original },
            ),
          );
          shown = yield* messageAt(team, yield* mainList(team, linked), live(1));
          assert.strictEqual(shown?.text, "two files, edited");
          assert.strictEqual(shown?.files.length, 2);
          // Slack sends the deleted file as a tombstone in the message.
          yield* deliver(
            team,
            slackEvents.messageChanged(
              team.slack.teams.test.id,
              general,
              {
                type: "message",
                user: dana,
                text: "two files",
                ts: live(1),
                files: [{ id: first.id, mode: "tombstone" }, slackFileObject(second)],
              },
              live(5),
              { type: "message", ...original },
            ),
          );
          shown = yield* messageAt(team, yield* mainList(team, linked), live(1));
          assert.deepStrictEqual(
            shown?.files.map((entry) => entry.name),
            ["two.txt"],
          );
          assert.isUndefined(storedBytes(team, firstId));
          // A message deleted while its file waits: the copy writes nothing.
          const late = fileIn(team, live(6), {
            id: "F0000LAT01",
            name: "late.txt",
            bytes: plainBytes(30),
          });
          yield* deliver(
            team,
            messageEvent(team, {
              user: dana,
              text: "soon gone",
              ts: live(6),
              files: [slackFileObject(late)],
            }),
            slackEvents.messageDeleted(team.slack.teams.test.id, general, live(6), live(7)),
          );
          yield* team.takeFiles();
          const rows = yield* onDatabase(
            team.database,
            messageFilesOfWorkspaceForTests(team.workspaceId),
          );
          assert.strictEqual(rows.filter((row) => row.status === "ready").length, 1);
          assert.isFalse(team.slack.fileRequests.some((request) => request.url.includes("LAT01")));
        }),
      ),
    timeout,
  );

  it.live(
    "the history copy brings messages of files alone and their files, after the text, notifying nobody",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const sheet = {
            id: "F0000SHT01",
            name: "budget.csv",
            bytes: plainBytes(500),
            shares: { [general]: old(1) },
          } satisfies FakeSlackFile;
          team.slack.addFile(sheet);
          const linked = yield* linkGeneral(team, [
            {
              type: "message",
              subtype: "file_share",
              user: dana,
              text: "",
              ts: old(1),
              files: [slackFileObject(sheet)],
            },
            { type: "message", user: dana, text: "Plain words", ts: old(2) },
          ]);
          yield* team.takeHistory();
          const shown = yield* mainList(team, linked);
          const filesAlone = yield* messageAt(team, shown, old(1));
          assert.isDefined(filesAlone);
          assert.strictEqual(filesAlone?.text, "");
          assert.isTrue(filesAlone?.slackHistory);
          assert.deepStrictEqual(
            filesAlone?.slackFiles.map((entry) => entry.state),
            ["copying"],
          );
          team.recordedRooms.told.splice(0);
          yield* team.takeFiles();
          const after = yield* messageAt(team, yield* mainList(team, linked), old(1));
          assert.deepStrictEqual(
            after?.files.map((entry) => entry.name),
            ["budget.csv"],
          );
          // A copy's file tells a change and nothing that notifies.
          for (const entry of team.recordedRooms.told) {
            assert.notStrictEqual(entry.command.kind, "ChannelMessage");
          }
        }),
      ),
    timeout,
  );

  it.live(
    "the pickup writes a message of files alone a Worker from before files skipped, with the replies Zeke settled, notifying nobody",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const scan = fileIn(team, live(1), {
            id: "F0000SCN01",
            name: "scan.png",
            bytes: pngOf(20),
          });
          const parent = {
            type: "message",
            subtype: "file_share",
            user: dana,
            text: "",
            ts: live(1),
            files: [slackFileObject(scan)],
            reply_count: 1,
            latest_reply: live(2),
          };
          team.slack.addMessage(general, parent);
          team.slack.addMessage(general, {
            type: "message",
            user: dana,
            text: "About the scan",
            ts: live(2),
            thread_ts: live(1),
          });
          // As layer 4 left it: the parent skipped, its reply settled.
          const found = yield* onDatabase(
            team.database,
            findLinkedChannel({ teamId: team.slack.teams.test.id, slackChannelId: general }),
          );
          assert.isDefined(found);
          if (found === undefined) {
            return;
          }
          yield* onDatabase(team.database, recordSkippedSlackMessage(found, { slackTs: live(1) }));
          yield* onDatabase(team.database, skipAsBeforeFilesForTests(team.workspaceId));
          team.recordedRooms.told.splice(0);
          yield* team.slackService.sweepHistory;
          const shown = yield* mainList(team, linked);
          const written = yield* messageAt(team, shown, live(1));
          assert.isDefined(written);
          assert.strictEqual(written?.thread?.replyCount, 1);
          assert.deepStrictEqual(
            written?.slackFiles.map((entry) => entry.name),
            ["scan.png"],
          );
          // Written as copied history is: no notice with facts that notify.
          for (const entry of team.recordedRooms.told) {
            if (entry.command.kind === "ChannelMessage") {
              assert.isNull(entry.command.sent);
            }
          }
          yield* team.takeFiles();
          const after = yield* messageAt(team, yield* mainList(team, linked), live(1));
          assert.deepStrictEqual(
            after?.files.map((entry) => entry.kind),
            ["png"],
          );
          // Picked up once: the next sweep has nothing to read.
          const calls = team.slack.calls.length;
          yield* team.slackService.sweepHistory;
          assert.strictEqual(
            team.slack.calls.slice(calls).filter((call) => call.startsWith("conversations."))
              .length,
            0,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "the pickup writes a young reply of a thread older than Keep messages under a tombstone with no body, and never reads it again",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          // A reply an hour old; its parent is live but a month old.
          const young = `${Math.floor(Date.now() / 1000) - 3_600}.000300`;
          const note = fileIn(team, young, {
            id: "F0000NOT01",
            name: "note.txt",
            bytes: plainBytes(40),
          });
          team.slack.addMessage(general, {
            type: "message",
            user: dana,
            text: "Old thread",
            ts: live(1),
            reply_count: 1,
            latest_reply: young,
          });
          team.slack.addMessage(general, {
            type: "message",
            subtype: "file_share",
            user: dana,
            text: "",
            ts: young,
            thread_ts: live(1),
            files: [slackFileObject(note)],
          });
          const found = yield* onDatabase(
            team.database,
            findLinkedChannel({ teamId: team.slack.teams.test.id, slackChannelId: general }),
          );
          assert.isDefined(found);
          if (found === undefined) {
            return;
          }
          // As a Worker from before files left the reply: skipped.
          yield* onDatabase(team.database, recordSkippedSlackMessage(found, { slackTs: young }));
          yield* onDatabase(team.database, skipAsBeforeFilesForTests(team.workspaceId));
          yield* onDatabase(
            team.database,
            Effect.gen(function* () {
              const member = yield* findWorkspaceMember({
                workspaceId: team.workspaceId,
                userId: team.ada.user.id,
              });
              yield* setWorkspaceMessageRetention(member, "7d");
            }),
          );
          yield* team.slackService.sweepHistory;
          const shown = yield* mainList(team, linked);
          const parent = yield* messageAt(team, shown, live(1));
          assert.isDefined(parent);
          assert.strictEqual(parent?.text, "");
          assert.isNull(parent?.author);
          assert.strictEqual(parent?.thread?.replyCount, 1);
          // Picked up once: the next sweep has nothing to read.
          const calls = team.slack.calls.length;
          yield* team.slackService.sweepHistory;
          assert.strictEqual(
            team.slack.calls.slice(calls).filter((call) => call.startsWith("conversations."))
              .length,
            0,
          );
        }),
      ),
    timeout,
  );

  it.live(
    "across a rollback: a Slack delete by the Worker before files leaves no copied bytes, and its skipped rows still save",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const kept = fileIn(team, live(1), {
            id: "F0000RBK01",
            name: "kept.txt",
            bytes: plainBytes(70),
          });
          yield* deliver(
            team,
            messageEvent(team, {
              user: dana,
              text: "rolled back",
              ts: live(1),
              files: [slackFileObject(kept)],
            }),
            // Nothing to show: a skipped row with its reason.
            messageEvent(team, { user: dana, text: "", ts: live(2) }),
          );
          yield* team.takeFiles();
          const shown = yield* messageAt(team, yield* mainList(team, linked), live(1));
          const fileId = shown?.files[0]?.id ?? "";
          assert.isDefined(storedBytes(team, fileId));
          // The Worker before files deletes it from Slack: count 0, files left ready.
          yield* onDatabase(team.database, tombstoneAsBeforeFilesForTests(shown?.id ?? ""));
          // And it marks a skipped message deleted, clearing `skipped_at` alone.
          yield* onDatabase(team.database, deleteSkippedAsBeforeFilesForTests(team.workspaceId));
          const counts = yield* sweepFiles(
            team.files.store,
            MessageFiles.fromDatabase(team.database),
            { workspaceId: team.workspaceId },
          ).pipe(Effect.provideService(Rooms, team.rooms));
          assert.strictEqual(counts.ofDeletedRemoved, 1);
          assert.isUndefined(storedBytes(team, fileId));
          const rows = yield* onDatabase(
            team.database,
            messageFilesOfWorkspaceForTests(team.workspaceId),
          );
          assert.isTrue(rows.every((row) => row.status === "removing"));
        }),
      ),
    timeout,
  );

  it.live("a copy that Slack's file host fails is tried again, then stays in Slack", () =>
    withSlackTeam((team) =>
      Effect.gen(function* () {
        const linked = yield* linkGeneral(team);
        const flaky = fileIn(team, live(1), {
          id: "F0000FLK01",
          name: "flaky.bin",
          bytes: plainBytes(60),
        });
        yield* deliver(
          team,
          messageEvent(team, {
            user: dana,
            text: "flaky",
            ts: live(1),
            files: [slackFileObject(flaky)],
          }),
        );
        team.slack.failNext("files.info");
        const [first] = yield* team.takeFiles(1);
        assert.strictEqual(first?.kind, "retry");
        team.filesQueued.splice(0);
        let files = yield* slackFiles(team);
        assert.deepStrictEqual(
          files.map((entry) => [entry.state, entry.attempts]),
          [["queued", 1]],
        );
        // Due again, it lands.
        const due = yield* onDatabase(team.database, makeSlackFilesDueForTests(team.workspaceId));
        team.filesQueued.push(...due);
        yield* team.takeFiles();
        files = yield* slackFiles(team);
        assert.deepStrictEqual(
          files.map((entry) => entry.state),
          ["copied"],
        );
        const shown = yield* messageAt(team, yield* mainList(team, linked), live(1));
        assert.strictEqual(shown?.files.length, 1);
      }),
    ),
  );
  it.live(
    "content-length only refuses an answer that says too much: a compressed or missing one copies by its bytes, asked as they are",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const zipped = fileIn(team, live(1), {
            id: "F0000ZIP01",
            name: "zipped.txt",
            bytes: plainBytes(300),
            contentLength: 120,
          });
          const bare = fileIn(team, live(1), {
            id: "F0000BAR01",
            name: "bare.txt",
            bytes: plainBytes(200, 5),
          });
          const boasting = fileIn(team, live(2), {
            id: "F0000BIG01",
            name: "boasting.txt",
            bytes: plainBytes(100),
            contentLength: 900,
          });
          yield* deliver(
            team,
            messageEvent(team, {
              user: dana,
              text: "two",
              ts: live(1),
              files: [slackFileObject(zipped), slackFileObject(bare)],
            }),
            messageEvent(team, {
              user: dana,
              text: "one",
              ts: live(2),
              files: [slackFileObject(boasting)],
            }),
          );
          yield* team.takeFiles();
          const files = yield* slackFiles(team);
          assert.deepStrictEqual(
            files.map((entry) => [entry.state, entry.reason]),
            [
              ["copied", null],
              ["copied", null],
              ["in-slack", "unreadable"],
            ],
          );
          const shown = yield* messageAt(team, yield* mainList(team, linked), live(1));
          const zippedId = shown?.files.find((file) => file.name === "zipped.txt")?.id ?? "";
          assert.isTrue(sameBytes(storedBytes(team, zippedId), zipped.bytes));
          // Every read of Slack's file host asks for the bytes as they are.
          const downloads = team.slack.fileRequests.filter((request) => request.withToken);
          assert.isAbove(downloads.length, 0);
          assert.isTrue(downloads.every((request) => request.acceptEncoding === "identity"));
        }),
      ),
    timeout,
  );

  it.live(
    "a host that goes silent, or a copy past its deadline, gives the try back for later and leaves nothing stored",
    () =>
      Effect.gen(function* () {
        for (const fileCopy of [
          { readStall: Duration.millis(150), deadline: Duration.seconds(30) },
          { readStall: Duration.seconds(30), deadline: Duration.millis(150) },
        ]) {
          yield* withSlackTeam(
            (team) =>
              Effect.gen(function* () {
                yield* linkGeneral(team);
                const silent = fileIn(team, live(1), {
                  id: "F0000SIL01",
                  name: "silent.bin",
                  bytes: plainBytes(500),
                  stallAfter: 100,
                });
                yield* deliver(
                  team,
                  messageEvent(team, {
                    user: dana,
                    text: "silent",
                    ts: live(1),
                    files: [slackFileObject(silent)],
                  }),
                );
                const [step] = yield* team.takeFiles(1);
                assert.strictEqual(step?.kind, "retry");
                const files = yield* slackFiles(team);
                assert.deepStrictEqual(
                  files.map((entry) => [entry.state, entry.attempts]),
                  [["queued", 1]],
                );
                const rows = yield* onDatabase(
                  team.database,
                  messageFilesOfWorkspaceForTests(team.workspaceId),
                );
                assert.strictEqual(rows.length, 1);
                assert.isTrue(rows.every((row) => row.status === "removing"));
                assert.isUndefined(storedBytes(team, rows[0]?.id ?? ""));
              }),
            undefined,
            { fileCopy },
          );
        }
      }),
    timeout,
  );

  it.live(
    "a step never ends while a file of its message backs off: next while one is due, then back once the other is",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          yield* linkGeneral(team);
          const first = fileIn(team, live(1), {
            id: "F0000BCK01",
            name: "first.txt",
            bytes: plainBytes(40),
          });
          const second = fileIn(team, live(1), {
            id: "F0000BCK02",
            name: "second.txt",
            bytes: plainBytes(41),
          });
          yield* deliver(
            team,
            messageEvent(team, {
              user: dana,
              text: "two",
              ts: live(1),
              files: [slackFileObject(first), slackFileObject(second)],
            }),
          );
          team.slack.failNext("files.info");
          const steps = yield* team.takeFiles(2);
          assert.deepStrictEqual(
            steps.map((step) => step.kind),
            ["next", "retry"],
          );
          const back = steps[1];
          assert.isTrue(back?.kind === "retry" && back.seconds > 0);
          assert.deepStrictEqual(
            (yield* slackFiles(team)).map((entry) => entry.state),
            ["queued", "copied"],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "a file of a Slack channel that turned private under a public Zeke channel stays in Slack, unread",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          yield* linkGeneral(team);
          const notes = fileIn(team, live(1), {
            id: "F0000PRV01",
            name: "notes.txt",
            bytes: plainBytes(40),
          });
          yield* deliver(
            team,
            messageEvent(team, {
              user: dana,
              text: "notes",
              ts: live(1),
              files: [slackFileObject(notes)],
            }),
          );
          // The channel becomes private in Slack before the copy runs.
          team.slack.changeChannel(general, { isPrivate: true });
          yield* deliver(
            team,
            slackEvents.channel(team.slack.teams.test.id, {
              type: "group_rename",
              channel: { id: general, name: "general", created: 1_360_782_804 },
            }),
          );
          yield* team.takeFiles();
          assert.deepStrictEqual(
            (yield* slackFiles(team)).map((entry) => [entry.state, entry.reason]),
            [["in-slack", "unlinked"]],
          );
          assert.isFalse(team.slack.fileRequests.some((request) => request.url.includes("PRV01")));
        }),
      ),
    timeout,
  );

  it.live(
    "file_deleted takes the file out of every message that shows it; file_unshared only where Slack stopped sharing it",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const kept = fileIn(team, live(1), {
            id: "F0000KEP01",
            name: "kept.txt",
            bytes: plainBytes(40),
          });
          const doomed = fileIn(team, live(1), {
            id: "F0000DOM01",
            name: "doomed.txt",
            bytes: plainBytes(41),
          });
          const shared = fileIn(team, live(2), {
            id: "F0000SHR01",
            name: "shared.txt",
            bytes: plainBytes(42),
          });
          yield* deliver(
            team,
            messageEvent(team, {
              user: dana,
              text: "two",
              ts: live(1),
              files: [slackFileObject(kept), slackFileObject(doomed)],
            }),
            messageEvent(team, {
              user: dana,
              text: "one",
              ts: live(2),
              files: [slackFileObject(shared)],
            }),
          );
          yield* team.takeFiles();
          let shown = yield* mainList(team, linked);
          const doomedId =
            (yield* messageAt(team, shown, live(1)))?.files.find(
              (file) => file.name === "doomed.txt",
            )?.id ?? "";
          team.recordedRooms.told.splice(0);
          // Deleted in Slack: it leaves the message, its bytes too.
          team.slack.removeFile(doomed.id);
          yield* deliver(team, slackEvents.fileDeleted(team.slack.teams.test.id, doomed.id));
          shown = yield* mainList(team, linked);
          assert.deepStrictEqual(
            (yield* messageAt(team, shown, live(1)))?.files.map((file) => file.name),
            ["kept.txt"],
          );
          assert.isUndefined(storedBytes(team, doomedId));
          assert.isTrue(
            team.recordedRooms.told.some((entry) => entry.command.kind === "MessagesChanged"),
          );
          // Unshared elsewhere, still shared in general: it stays.
          team.slack.addFile({
            ...shared,
            shares: { [general]: live(2) },
          });
          yield* deliver(team, slackEvents.fileUnshared(team.slack.teams.test.id, shared.id));
          shown = yield* mainList(team, linked);
          assert.strictEqual((yield* messageAt(team, shown, live(2)))?.files.length, 1);
          // No longer shared in general: it leaves.
          team.slack.addFile({ ...shared, shares: { [elsewhere]: live(9) } });
          yield* deliver(team, slackEvents.fileUnshared(team.slack.teams.test.id, shared.id));
          shown = yield* mainList(team, linked);
          assert.deepStrictEqual((yield* messageAt(team, shown, live(2)))?.files, []);
          // Another team's event for the same file id finds nothing.
          yield* deliver(team, slackEvents.fileDeleted("T0000OTHR1", kept.id));
          shown = yield* mainList(team, linked);
          assert.strictEqual((yield* messageAt(team, shown, live(1)))?.files.length, 1);
          assertTokensOnlyToSlack(team);
        }),
      ),
    timeout,
  );

  it.live(
    "a copy that ran past its lease writes nothing once another step claimed the file; the sweep's list is the longest waiting first, bounded",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          yield* linkGeneral(team);
          const one = fileIn(team, live(1), {
            id: "F0000LSE01",
            name: "one.txt",
            bytes: plainBytes(30),
          });
          const two = fileIn(team, live(2), {
            id: "F0000LSE02",
            name: "two.txt",
            bytes: plainBytes(31),
          });
          yield* deliver(
            team,
            messageEvent(team, {
              user: dana,
              text: "one",
              ts: live(1),
              files: [slackFileObject(one)],
            }),
            messageEvent(team, {
              user: dana,
              text: "two",
              ts: live(2),
              files: [slackFileObject(two)],
            }),
          );
          team.filesQueued.splice(0);
          const [first = "", second = ""] = (yield* slackFiles(team)).map(
            (entry) => entry.messageId,
          );
          const late = yield* onDatabase(
            team.database,
            Effect.gen(function* () {
              const [copy] = yield* claimSlackFiles(first, 1);
              assert.isDefined(copy);
              const started = yield* startSlackFileCopy(copy, { size: 30, name: null });
              assert.strictEqual(started.kind, "started");
              return { copy, fileId: started.kind === "started" ? started.fileId : "" };
            }),
          );
          // Its lease ends and another step claims the file.
          yield* onDatabase(team.database, makeSlackFilesDueForTests(team.workspaceId));
          const [taken] = yield* onDatabase(team.database, claimSlackFiles(first, 1));
          assert.isDefined(taken);
          assert.isAbove(taken?.claimSeq ?? 0, late.copy.claimSeq);
          // The first step's writes are refused, its lease held or not.
          const finished = yield* onDatabase(
            team.database,
            finishSlackFileCopy(late.copy, {
              fileId: late.fileId,
              kind: null,
              width: null,
              height: null,
              preview: null,
            }),
          );
          assert.notStrictEqual(finished.kind, "copied");
          assert.deepStrictEqual(
            yield* onDatabase(
              team.database,
              startSlackFileCopy(late.copy, { size: 30, name: null }),
            ),
            { kind: "lost" },
          );
          assert.deepStrictEqual(
            (yield* slackFiles(team)).map((entry) => entry.state),
            ["queued", "queued"],
          );
          // The sweep's list: the longest waiting first, at most `limit`,
          // and nothing for a scope of no workspace.
          yield* onDatabase(team.database, makeSlackFilesDueAgoForTests(first, 20));
          yield* onDatabase(team.database, makeSlackFilesDueAgoForTests(second, 60));
          const stuck = (limit: number, onlyWorkspaceIds = [team.workspaceId]) =>
            onDatabase(team.database, listStuckSlackFiles({ limit, onlyWorkspaceIds }));
          assert.deepStrictEqual(yield* stuck(1), [second]);
          assert.deepStrictEqual(yield* stuck(5), [second, first]);
          assert.deepStrictEqual(yield* stuck(5, []), []);
        }),
      ),
    timeout,
  );
  it.live(
    "file_unshared asks each link's own reader, so a private channel the other reader is not in keeps its copy; no answer drops nothing",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          // Readers that differ: general's is Linus (Ada is not in it), and a
          // private Slack channel's is Ada (Linus is not in it).
          const secret = "C0000SEC01";
          team.slack.addChannel({
            id: secret,
            teamId: team.slack.teams.test.id,
            name: "secret",
            isPrivate: true,
            members: [team.slack.people.ada.id, dana],
          });
          yield* linkGeneral(team, [], false);
          const page = yield* expectJson(
            yield* team.fetchSlack(workspaceSlackChannelsPath(team.workspaceId), {
              headers: bearer(team.ada.token),
            }),
            200,
            SlackChannelsPage,
          );
          const row = page.channels.find((channel) => channel.name === "secret");
          yield* expectJson(
            yield* team.fetchSlack(
              workspaceSlackLinksPath(team.workspaceId),
              jsonRequest("POST", team.ada.token, {
                slackChannelId: row?.id ?? "",
                target: { kind: "new" },
              }),
            ),
            200,
            SlackChannelLinked,
          );
          const both = fileIn(team, live(1), {
            id: "F0000BTH01",
            name: "both.txt",
            bytes: plainBytes(40),
            shares: { [general]: live(1), [secret]: live(2) },
          });
          yield* deliver(
            team,
            messageEvent(team, {
              user: dana,
              text: "in general",
              ts: live(1),
              files: [slackFileObject(both)],
            }),
            slackEvents.message(team.slack.teams.test.id, secret, {
              type: "message",
              user: dana,
              text: "in secret",
              ts: live(2),
              files: [slackFileObject(both)],
            }),
          );
          yield* team.takeFiles();
          const [inGeneral, inSecret] = (yield* slackFiles(team)).map((entry) => entry.messageId);
          assert.deepStrictEqual(
            (yield* slackFiles(team)).map((entry) => entry.state),
            ["copied", "copied"],
          );
          // Unshared from general only: general's copy goes, the private
          // channel's stays, though Linus's answer would not show it.
          team.slack.addFile({ ...both, shares: { [secret]: live(2) } });
          yield* deliver(team, slackEvents.fileUnshared(team.slack.teams.test.id, both.id));
          assert.deepStrictEqual(
            (yield* slackFiles(team)).map((entry) => entry.messageId),
            [inSecret],
          );
          assert.isDefined(inGeneral);
          // Unshared there too, but Slack does not answer: nothing goes.
          team.slack.addFile({ ...both, shares: {} });
          team.slack.failNext("files.info");
          yield* deliver(team, slackEvents.fileUnshared(team.slack.teams.test.id, both.id));
          assert.deepStrictEqual(
            (yield* slackFiles(team)).map((entry) => entry.messageId),
            [inSecret],
          );
          // Its event again, answered: it goes.
          yield* deliver(team, slackEvents.fileUnshared(team.slack.teams.test.id, both.id));
          assert.deepStrictEqual(yield* slackFiles(team), []);
        }),
      ),
    timeout,
  );
});

/** Uploads `bytes` as one file in the linked channel as `session`: answers its id. */
const uploadFile = (
  team: SlackTeam,
  linked: Linked,
  session: TestSession,
  bytes: Uint8Array<ArrayBuffer>,
  name: string,
) =>
  Effect.gen(function* () {
    const started = yield* expectJson(
      yield* team.fetchSlack(
        channelFilesPath(team.workspaceId, linked.channelId),
        jsonRequest("POST", session.token, { name, size: bytes.length }),
      ),
      200,
      FileUploadStarted,
    );
    yield* expectJson(
      yield* team.fetchSlack(filePiecePath(team.workspaceId, linked.channelId, started.fileId, 1), {
        method: "PUT",
        headers: { ...bearer(session.token), "content-type": "application/octet-stream" },
        body: bytes,
      }),
      200,
      FilePieceStored,
    );
    yield* expectJson(
      yield* team.fetchSlack(fileCompletePath(team.workspaceId, linked.channelId, started.fileId), {
        method: "POST",
        headers: jsonHeaders(session.token),
      }),
      200,
      FileUploadCompleted,
    );
    return started.fileId;
  });

const sendWithFiles = (
  team: SlackTeam,
  linked: Linked,
  session: TestSession,
  text: string,
  fileIds: ReadonlyArray<string>,
  sentByAgent?: string,
) =>
  Effect.gen(function* () {
    const response = yield* team.fetchSlack(
      channelMessagesPath(team.workspaceId, linked.channelId),
      jsonRequest("POST", session.token, {
        clientMessageId: crypto.randomUUID(),
        text,
        fileIds,
        sentByAgent,
      }),
    );
    return (yield* expectJson(response, 200, MessageSent)).message;
  });

/**
 * Runs the queued jobs to Slack `rounds` times, each made due first, and
 * after each the uploads they handed to the history queue: a post of
 * files goes to the uploads, then comes back for its share.
 */
const runJobs = (team: SlackTeam, rounds: number) =>
  Effect.gen(function* () {
    for (let round = 0; round < rounds; round += 1) {
      const due = yield* onDatabase(team.database, makeSlackJobsDueForTests(team.workspaceId));
      team.outbound.splice(0, team.outbound.length, ...due);
      if (due.length === 0) {
        return;
      }
      yield* team.takeOutbound(1);
      yield* team.takeUploads();
    }
  });

const writesOf = (team: SlackTeam, method: string) =>
  team.slack.written.filter((entry) => entry.method === method);

const FilesForm = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String })),
);

describe("files from Zeke to Slack", () => {
  it.live(
    "a message's files go to Slack as its author, one upload a step, then shared with its text; Slack's event of it adds nothing",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const bytesA = plainBytes(700, 1);
          const bytesB = pngOf(30);
          const a = yield* uploadFile(team, linked, team.linus, bytesA, "minutes.txt");
          const b = yield* uploadFile(team, linked, team.linus, bytesB, "chart.png");
          const saved = yield* sendWithFiles(team, linked, team.linus, "Notes & chart", [a, b]);
          assert.strictEqual(team.outbound.length, 1);
          // Two uploads, then the share, each a run of the job.
          yield* runJobs(team, 5);
          const uploads = writesOf(team, "files.getUploadURLExternal");
          assert.deepStrictEqual(
            uploads.map((entry) => [entry.userId, entry.form["filename"], entry.form["length"]]),
            [
              [team.slack.people.linus.id, "minutes.txt", String(bytesA.length)],
              [team.slack.people.linus.id, "chart.png", String(bytesB.length)],
            ],
          );
          assert.isTrue(sameBytes(team.slack.uploadedBytes("F0UP000001"), bytesA));
          assert.isTrue(sameBytes(team.slack.uploadedBytes("F0UP000002"), bytesB));
          const [share] = writesOf(team, "files.completeUploadExternal");
          assert.strictEqual(share?.userId, team.slack.people.linus.id);
          assert.strictEqual(share?.form["channel_id"], general);
          assert.strictEqual(share?.form["initial_comment"], "Notes &amp; chart");
          assert.deepStrictEqual(
            Schema.decodeUnknownSync(FilesForm)(share?.form["files"] ?? "[]").map(
              (entry) => entry.id,
            ),
            ["F0UP000001", "F0UP000002"],
          );
          // No token went with the bytes.
          for (const request of team.slack.fileRequests) {
            if (request.url.includes("/upload/")) {
              assert.isFalse(request.withToken);
            }
          }
          // `files.info` named the message that shares them: mapped.
          const mapped = yield* onDatabase(team.database, slackTsOfMessageForTests(saved.id));
          const [posted] = team.slack.messagesIn(general).filter((entry) => entry["upload"]);
          assert.strictEqual(mapped?.slackTs, posted?.ts);
          const jobs = yield* onDatabase(team.database, slackJobsForTests(team.workspaceId));
          assert.deepStrictEqual(
            jobs.map((job) => job.state),
            ["done"],
          );
          // Slack's event of it writes nothing more.
          const before = (yield* mainList(team, linked)).length;
          yield* deliver(team, messageEvent(team, { ...posted, ts: posted?.ts ?? "" }));
          assert.strictEqual((yield* mainList(team, linked)).length, before);
        }),
      ),
    timeout,
  );

  it.live(
    "an agent's name in a share's comment notifies nobody, as it takes no parse=none",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const fileId = yield* uploadFile(team, linked, team.linus, plainBytes(90), "notes.txt");
          yield* sendWithFiles(team, linked, team.linus, "Notes", [fileId], "Bot @channel");
          yield* runJobs(team, 4);
          const [share] = writesOf(team, "files.completeUploadExternal");
          assert.strictEqual(
            share?.form["initial_comment"],
            "Notes\nSent by Bot \uff20channel, from Zeke",
          );
        }),
      ),
    timeout,
  );

  it.live(
    "a share whose message Slack does not name yet is mapped by Slack's event of it, known by its files",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const fileId = yield* uploadFile(team, linked, team.linus, plainBytes(90), "alone.txt");
          const saved = yield* sendWithFiles(team, linked, team.linus, "", [fileId]);
          yield* runJobs(team, 1);
          // `files.info` fails after the share: the job is done, unmapped.
          team.slack.failNext("files.info");
          yield* runJobs(team, 3);
          assert.isNull(yield* onDatabase(team.database, slackTsOfMessageForTests(saved.id)));
          const [posted] = team.slack.messagesIn(general).filter((entry) => entry["upload"]);
          const before = (yield* mainList(team, linked)).length;
          yield* deliver(team, messageEvent(team, { ...posted, ts: posted?.ts ?? "" }));
          assert.strictEqual((yield* mainList(team, linked)).length, before);
          const mapped = yield* onDatabase(team.database, slackTsOfMessageForTests(saved.id));
          assert.strictEqual(mapped?.slackTs, posted?.ts);
        }),
      ),
    timeout,
  );

  it.live('a file Slack refuses says "Not sent to Slack" with its reason to the author', () =>
    withSlackTeam((team) =>
      Effect.gen(function* () {
        const linked = yield* linkGeneral(team);
        const fileId = yield* uploadFile(team, linked, team.linus, plainBytes(80), "tool.dat");
        team.slack.refuseCalls("files.completeUploadExternal", "file_type_not_allowed");
        const saved = yield* sendWithFiles(team, linked, team.linus, "the tool", [fileId]);
        yield* runJobs(team, 5);
        const jobs = yield* onDatabase(team.database, slackJobsForTests(team.workspaceId));
        assert.deepStrictEqual(
          jobs.map((job) => [job.state, job.failure]),
          [["failed", "file-refused"]],
        );
        const page = yield* expectJson(
          yield* team.fetchSlack(channelMessagesPath(team.workspaceId, linked.channelId), {
            headers: bearer(team.linus.token),
          }),
          200,
          MessagePage,
        );
        const read = page.messages.find((entry) => entry.id === saved.id);
        assert.isTrue(read?.slackNotSent);
        assert.strictEqual(read?.slackNotSentReason, "file-refused");
        // Someone else reads no line.
        const others = yield* expectJson(
          yield* team.fetchSlack(channelMessagesPath(team.workspaceId, linked.channelId), {
            headers: bearer(team.ada.token),
          }),
          200,
          MessagePage,
        );
        assert.isUndefined(others.messages.find((entry) => entry.id === saved.id)?.slackNotSent);
      }),
    ),
  );

  it.live("Try again after a refused share uploads the files afresh", () =>
    withSlackTeam((team) =>
      Effect.gen(function* () {
        const linked = yield* linkGeneral(team);
        const fileId = yield* uploadFile(team, linked, team.linus, plainBytes(80), "tool.dat");
        team.slack.refuseCalls("files.completeUploadExternal", "file_type_not_allowed");
        const saved = yield* sendWithFiles(team, linked, team.linus, "", [fileId]);
        yield* runJobs(team, 5);
        assert.strictEqual(writesOf(team, "files.getUploadURLExternal").length, 1);
        // The workspace takes the file now; the author tries again.
        team.slack.refuseCalls("files.completeUploadExternal", null);
        const retried = yield* team.fetchSlack(
          messageSlackRetryPath(team.workspaceId, linked.channelId, saved.id),
          jsonRequest("POST", team.linus.token, {}),
        );
        assert.strictEqual(retried.status, 200);
        yield* runJobs(team, 5);
        // Slack answered the refused share: its uploads were never shared,
        // so they are uploaded afresh, never reused.
        const uploads = writesOf(team, "files.getUploadURLExternal");
        assert.strictEqual(uploads.length, 2);
        const shares = writesOf(team, "files.completeUploadExternal");
        assert.strictEqual(shares.length, 1);
        assert.notInclude(shares[0]?.form["files"] ?? "", "F0UP000001");
        const jobs = yield* onDatabase(team.database, slackJobsForTests(team.workspaceId));
        assert.deepStrictEqual(
          jobs.map((job) => job.state),
          ["done"],
        );
      }),
    ),
  );

  it.live(
    "a share with no answer is looked for, never shared again by itself, and shared on Try again",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const fileId = yield* uploadFile(team, linked, team.linus, plainBytes(80), "a.txt");
          const saved = yield* sendWithFiles(team, linked, team.linus, "", [fileId]);
          yield* runJobs(team, 1);
          // The share's call gets no answer, and Slack did not share them.
          team.slack.failNext("files.completeUploadExternal");
          yield* runJobs(team, 4);
          let jobs = yield* onDatabase(team.database, slackJobsForTests(team.workspaceId));
          assert.deepStrictEqual(
            jobs.map((job) => job.state),
            ["unknown"],
          );
          // Five minutes on, still not found: it fails and waits for its author.
          yield* onDatabase(team.database, ageSlackJobsForTests(team.workspaceId, 400));
          yield* runJobs(team, 2);
          jobs = yield* onDatabase(team.database, slackJobsForTests(team.workspaceId));
          assert.deepStrictEqual(
            jobs.map((job) => [job.state, job.failure]),
            [["failed", "unavailable"]],
          );
          // Shared only once by itself: the call that got no answer.
          assert.strictEqual(
            team.slack.calls.filter((call) => call === "files.completeUploadExternal").length,
            1,
          );
          assert.strictEqual(writesOf(team, "files.completeUploadExternal").length, 0);
          const retried = yield* team.fetchSlack(
            messageSlackRetryPath(team.workspaceId, linked.channelId, saved.id),
            jsonRequest("POST", team.linus.token, {}),
          );
          assert.strictEqual(retried.status, 200);
          yield* runJobs(team, 3);
          // Try again looks once more, then shares the same uploads.
          assert.strictEqual(writesOf(team, "files.getUploadURLExternal").length, 1);
          assert.strictEqual(writesOf(team, "files.completeUploadExternal").length, 1);
          jobs = yield* onDatabase(team.database, slackJobsForTests(team.workspaceId));
          assert.deepStrictEqual(
            jobs.map((job) => job.state),
            ["done"],
          );
        }),
      ),
    timeout,
  );

  it.live("a share Slack only rate-limits is shared once it may, never failed for it", () =>
    withSlackTeam((team) =>
      Effect.gen(function* () {
        const linked = yield* linkGeneral(team);
        const fileId = yield* uploadFile(team, linked, team.linus, plainBytes(80), "c.txt");
        yield* sendWithFiles(team, linked, team.linus, "", [fileId]);
        yield* runJobs(team, 1);
        team.slack.rateLimitNext("files.completeUploadExternal", 30);
        yield* runJobs(team, 1);
        let jobs = yield* onDatabase(team.database, slackJobsForTests(team.workspaceId));
        assert.deepStrictEqual(
          jobs.map((job) => job.state),
          ["queued"],
        );
        // Long after, with the pause over: shared, not given up as lost.
        yield* onDatabase(team.database, ageSlackJobsForTests(team.workspaceId, 400));
        yield* runJobs(team, 2);
        jobs = yield* onDatabase(team.database, slackJobsForTests(team.workspaceId));
        assert.deepStrictEqual(
          jobs.map((job) => [job.state, job.failure]),
          [["done", null]],
        );
        assert.strictEqual(writesOf(team, "files.completeUploadExternal").length, 1);
      }),
    ),
  );

  it.live(
    "a consumer that ran past its claim writes nothing after a give-back and a new claim",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const fileId = yield* uploadFile(team, linked, team.linus, plainBytes(80), "b.txt");
          yield* sendWithFiles(team, linked, team.linus, "", [fileId]);
          const [jobId] = team.outbound.splice(0);
          const [stale] = yield* onDatabase(team.database, claimSlackJobs([jobId ?? ""]));
          assert.isDefined(stale);
          if (stale === undefined) {
            return;
          }
          // Its wait gives the try back: `attempts` goes back down.
          yield* onDatabase(
            team.database,
            settleSlackJob(stale, {
              kind: "retry",
              delaySeconds: 1,
              counted: false,
              nothingWent: true,
            }),
          );
          yield* onDatabase(team.database, makeSlackJobsDueForTests(team.workspaceId));
          const [fresh] = yield* onDatabase(team.database, claimSlackJobs([jobId ?? ""]));
          assert.strictEqual(fresh?.attempts, stale.attempts);
          // The stale consumer's step and settle find the claim not theirs.
          assert.isFalse(yield* onDatabase(team.database, recordSlackUpload(stale, "F0STALE001")));
          yield* onDatabase(
            team.database,
            settleSlackJob(stale, { kind: "failed", reason: "refused" }),
          );
          const jobs = yield* onDatabase(team.database, slackJobsForTests(team.workspaceId));
          assert.deepStrictEqual(
            jobs.map((job) => [job.state, job.failure]),
            [["queued", null]],
          );
          // The fresh claim's step goes.
          if (fresh !== undefined) {
            assert.isTrue(yield* onDatabase(team.database, recordSlackUpload(fresh, "F0FRESH001")));
          }
        }),
      ),
  );

  it.live("bytes Slack's upload address refuses fail the job as a refused file", () =>
    withSlackTeam((team) =>
      Effect.gen(function* () {
        const linked = yield* linkGeneral(team);
        const fileId = yield* uploadFile(team, linked, team.linus, plainBytes(80), "big.bin");
        team.slack.refuseNextUpload();
        yield* sendWithFiles(team, linked, team.linus, "", [fileId]);
        yield* runJobs(team, 3);
        const jobs = yield* onDatabase(team.database, slackJobsForTests(team.workspaceId));
        assert.deepStrictEqual(
          jobs.map((job) => [job.state, job.failure]),
          [["failed", "file-refused"]],
        );
        assert.strictEqual(writesOf(team, "files.completeUploadExternal").length, 0);
      }),
    ),
  );

  it.live(
    "the live queue hands a post's uploads to the history queue and never uploads itself; the share comes back to it",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const a = yield* uploadFile(team, linked, team.linus, plainBytes(70, 1), "a.txt");
          const b = yield* uploadFile(team, linked, team.linus, plainBytes(71, 2), "b.txt");
          yield* sendWithFiles(team, linked, team.linus, "two", [a, b]);
          const [jobId] = team.outbound;
          const [handedOver] = yield* team.takeOutbound(1);
          // Put off for ten minutes: the uploads' chain brings it back.
          assert.strictEqual(handedOver?.retryInSeconds, 600);
          assert.deepStrictEqual(team.outbound.splice(0), [jobId]);
          assert.deepStrictEqual(team.uploadsQueued, [jobId]);
          assert.strictEqual(writesOf(team, "files.getUploadURLExternal").length, 0);
          // One upload a step, each sending the next, the last the share.
          const [first] = yield* team.takeUploads(1);
          assert.strictEqual(first?.kind, "ended");
          assert.deepStrictEqual(team.uploadsQueued, [jobId]);
          assert.strictEqual(writesOf(team, "files.getUploadURLExternal").length, 1);
          assert.deepStrictEqual(team.outbound, []);
          yield* team.takeUploads(1);
          assert.deepStrictEqual(team.uploadsQueued, []);
          assert.deepStrictEqual(team.outbound, [jobId]);
          assert.strictEqual(writesOf(team, "files.completeUploadExternal").length, 0);
          // Due a second later (a settle's shortest wait): the live queue shares them.
          yield* runJobs(team, 1);
          assert.strictEqual(writesOf(team, "files.completeUploadExternal").length, 1);
          const jobs = yield* onDatabase(team.database, slackJobsForTests(team.workspaceId));
          assert.deepStrictEqual(
            jobs.map((job) => job.state),
            ["done"],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "a consumer that stops in the middle of the uploads leaves the post to the live queue, which hands them over again",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const a = yield* uploadFile(team, linked, team.linus, plainBytes(70, 1), "a.txt");
          const b = yield* uploadFile(team, linked, team.linus, plainBytes(71, 2), "b.txt");
          yield* sendWithFiles(team, linked, team.linus, "two", [a, b]);
          yield* team.takeOutbound(1);
          yield* team.takeUploads(1);
          // The next step's consumer claims the post, then stops: its
          // queue message is lost with it.
          const jobId = team.uploadsQueued.splice(0)[0] ?? "";
          const held = yield* onDatabase(team.database, claimSlackJobForUploads(jobId));
          assert.isDefined(held);
          // Its lease ends and the post comes due: the live queue hands the
          // uploads over again, and the post goes once.
          yield* runJobs(team, 4);
          assert.strictEqual(writesOf(team, "files.getUploadURLExternal").length, 2);
          const shares = writesOf(team, "files.completeUploadExternal");
          assert.strictEqual(shares.length, 1);
          assert.deepStrictEqual(
            Schema.decodeUnknownSync(FilesForm)(shares[0]?.form["files"] ?? "[]").map(
              (entry) => entry.title,
            ),
            ["a.txt", "b.txt"],
          );
          const jobs = yield* onDatabase(team.database, slackJobsForTests(team.workspaceId));
          assert.deepStrictEqual(
            jobs.map((job) => job.state),
            ["done"],
          );
        }),
      ),
    timeout,
  );

  it.live(
    "an upload address off Slack's hosts, or one that redirects, is Slack out of reach: nothing is sent there",
    () =>
      Effect.gen(function* () {
        for (const kind of ["off-host", "redirect"] as const) {
          yield* withSlackTeam((team) =>
            Effect.gen(function* () {
              const linked = yield* linkGeneral(team);
              const fileId = yield* uploadFile(team, linked, team.linus, plainBytes(80), "x.bin");
              team.slack.answerNextUploadAddress(kind);
              yield* sendWithFiles(team, linked, team.linus, "", [fileId]);
              yield* runJobs(team, 3);
              const jobs = yield* onDatabase(team.database, slackJobsForTests(team.workspaceId));
              assert.deepStrictEqual(
                jobs.map((job) => [job.state, job.failure]),
                [["failed", "unavailable"]],
              );
              assert.isFalse(
                team.slack.fileRequests.some((request) =>
                  request.url.startsWith("https://files.example.invalid/upload/"),
                ),
              );
              // A redirect is never followed to where it points.
              assert.isFalse(
                team.slack.fileRequests.some((request) => request.url.endsWith("/fake1")),
              );
              assert.strictEqual(writesOf(team, "files.completeUploadExternal").length, 0);
            }),
          );
        }
      }),
    timeout,
  );

  it.live(
    "a reply with files goes to its thread only, even one also sent to the channel",
    () =>
      withSlackTeam((team) =>
        Effect.gen(function* () {
          const linked = yield* linkGeneral(team);
          const parent = yield* sendWithFiles(team, linked, team.linus, "Agenda", []);
          yield* runJobs(team, 2);
          const parentTs = (yield* onDatabase(team.database, slackTsOfMessageForTests(parent.id)))
            ?.slackTs;
          assert.isDefined(parentTs);
          const fileId = yield* uploadFile(team, linked, team.linus, plainBytes(60), "notes.txt");
          yield* expectJson(
            yield* team.fetchSlack(
              channelMessagesPath(team.workspaceId, linked.channelId),
              jsonRequest("POST", team.linus.token, {
                clientMessageId: crypto.randomUUID(),
                text: "Notes",
                fileIds: [fileId],
                parentMessageId: parent.id,
                alsoInChannel: true,
              }),
            ),
            200,
            MessageSent,
          );
          yield* runJobs(team, 4);
          const [share] = writesOf(team, "files.completeUploadExternal");
          assert.strictEqual(share?.form["thread_ts"], parentTs);
          assert.isUndefined(share?.form["reply_broadcast"]);
          assert.strictEqual(writesOf(team, "chat.postMessage").length, 1);
        }),
      ),
    timeout,
  );
});
