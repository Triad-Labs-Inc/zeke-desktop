import { assert, describe, it } from "@effect/vitest";
import { channelToken, hereToken, personToken } from "@zeke/shared/mentionTokens";
import { mobileBundleId } from "@zeke/shared/desktopSignIn";
import type { ChannelNotify, NotificationSettingsValues } from "@zeke/shared/notifySettings";
import type { PushEnvironment } from "@zeke/shared/PushDevices";
import { asc, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { Database, drizzleOf } from "../src/Database.ts";
import {
  addChannelMember,
  createChannel,
  createWorkspace,
  deletePushDeviceByToken,
  findChannelAccess,
  hasPushDevice,
  findWorkspaceMember,
  listChannelsOf,
  listPushRecipientsForMessage,
  listPushRecipientsForReaction,
  markChannelRead,
  maxPushDevicesPerUser,
  readPushBadge,
  recordSentBadges,
  registerPushDevice,
  removeWorkspaceMember,
  saveNotificationSettings,
  sendMessage,
  setChannelNotify,
  setReaction,
  startConversation,
  unregisterPushDevice,
} from "../src/index.ts";
import { pushDevices, sessions, type WorkspaceRole } from "../src/schema.ts";
import { addWorkspaceMemberForTests } from "../src/testing.ts";
import { atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

/**
 * Push devices against the real local Postgres: registering (the upsert
 * that moves a token between accounts, the cap per person), removing, and
 * who a message or a reaction notifies on a phone, by the shared rules and
 * every person's settings read again from our rows.
 */

/** A synthetic APNs token: 64 random hex characters, unique per call. */
const newToken = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

const insertSession = (userId: string, expiresAt = new Date(Date.now() + 24 * 60 * 60_000)) =>
  Effect.gen(function* () {
    const id = `sess_${crypto.randomUUID()}`;
    const drizzle = drizzleOf(yield* Database);
    yield* drizzle.insert(sessions).values({
      id,
      userId,
      token: `tok_${crypto.randomUUID()}`,
      expiresAt,
    });
    return id;
  });

const register = (
  userId: string,
  token = newToken(),
  environment: PushEnvironment = "production",
  sessionId?: string,
) =>
  Effect.gen(function* () {
    const activeSessionId = sessionId ?? (yield* insertSession(userId));
    yield* registerPushDevice(userId, {
      sessionId: activeSessionId,
      platform: "ios",
      token,
      environment,
      bundleId: mobileBundleId,
      docKinds: ["doc"],
    });
    return token;
  });

/** The rows of `push_devices` holding one of `tokens`, oldest seen first. */
const rowsOf = (tokens: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const rows = yield* drizzle
      .select({
        userId: pushDevices.userId,
        token: pushDevices.token,
        environment: pushDevices.environment,
      })
      .from(pushDevices)
      .orderBy(asc(pushDevices.lastSeenAt));
    return rows.filter((row) => tokens.includes(row.token));
  });

const devicesOfUser = (userId: string) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    return yield* drizzle
      .select({ token: pushDevices.token })
      .from(pushDevices)
      .where(eq(pushDevices.userId, userId))
      .orderBy(asc(pushDevices.lastSeenAt));
  });

describe("registering a push device", () => {
  it.live(
    "upserts by platform, environment and token, and moves a token to the account that registers it",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const bram = yield* insertUser("Bram");
          const token = yield* register(ada);
          yield* register(ada, token);
          assert.deepStrictEqual(yield* rowsOf([token]), [
            { userId: ada, token, environment: "production" },
          ]);
          // The same token on the other gateway is another device.
          yield* register(ada, token, "sandbox");
          assert.strictEqual((yield* rowsOf([token])).length, 2);

          // Bram signs in on Ada's phone: the production row is his now.
          yield* register(bram, token);
          const rows = yield* rowsOf([token]);
          assert.deepStrictEqual(
            rows
              .map((row) => `${row.userId} ${row.environment}`)
              .toSorted((a, b) => a.localeCompare(b)),
            [`${ada} sandbox`, `${bram} production`].toSorted((a, b) => a.localeCompare(b)),
          );
        }),
      ),
    timeout,
  );

  it.live(
    `keeps each person's ${String(maxPushDevicesPerUser)} devices seen most recently`,
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const grace = yield* insertUser("Grace");
          const graceToken = yield* register(grace);
          const tokens: Array<string> = [];
          for (let index = 0; index < maxPushDevicesPerUser; index += 1) {
            tokens.push(yield* register(ada));
          }
          assert.strictEqual((yield* devicesOfUser(ada)).length, maxPushDevicesPerUser);
          // Seen again, the first is the newest; the next new one prunes the second.
          yield* register(ada, tokens[0]);
          const extra = yield* register(ada);
          const kept = (yield* devicesOfUser(ada)).map((row) => row.token);
          assert.strictEqual(kept.length, maxPushDevicesPerUser);
          assert.notInclude(kept, tokens[1]);
          assert.include(kept, tokens[0]);
          assert.strictEqual(kept.at(-1), extra);
          // Nobody else's devices are pruned.
          assert.deepStrictEqual(
            (yield* devicesOfUser(grace)).map((row) => row.token),
            [graceToken],
          );
        }),
      ),
    timeout,
  );
});

describe("removing a push device", () => {
  it.live("removes only the person's own, and a dead token whoever's it is", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const ada = yield* insertUser("Ada");
        const bram = yield* insertUser("Bram");
        const token = yield* register(ada);
        const input = { platform: "ios", token, environment: "production" } as const;
        assert.isFalse(yield* unregisterPushDevice(bram, input));
        assert.strictEqual((yield* rowsOf([token])).length, 1);
        assert.isFalse(yield* unregisterPushDevice(ada, { ...input, environment: "sandbox" }));
        assert.isTrue(yield* unregisterPushDevice(ada, input));
        assert.strictEqual((yield* rowsOf([token])).length, 0);

        const dead = yield* register(bram);
        const deadInput = { platform: "ios", token: dead, environment: "production" } as const;
        assert.isTrue(yield* deletePushDeviceByToken(deadInput));
        assert.isFalse(yield* deletePushDeviceByToken(deadInput));
      }),
    ),
  );

  it.live(
    "cascades when a session ends, skips expired sessions, and ignores ended sessions on register",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const drizzle = drizzleOf(yield* Database);

          // Two sessions for Ada: deleting one cascades only its device.
          const firstSession = yield* insertSession(team.ada);
          const secondSession = yield* insertSession(team.ada);
          const firstToken = yield* register(team.ada, newToken(), "production", firstSession);
          const secondToken = yield* register(team.ada, newToken(), "production", secondSession);
          yield* drizzle.delete(sessions).where(eq(sessions.id, firstSession));
          assert.deepStrictEqual(
            (yield* rowsOf([firstToken, secondToken])).map((row) => row.token),
            [secondToken],
          );

          // Registering with a deleted or expired session inserts nothing and does not throw.
          const ghostToken = newToken();
          yield* register(team.ada, ghostToken, "production", firstSession);
          const expiredSession = yield* insertSession(team.ada, new Date(Date.now() - 60_000));
          const expiredRegisterToken = newToken();
          yield* register(team.ada, expiredRegisterToken, "production", expiredSession);
          assert.strictEqual((yield* rowsOf([ghostToken, expiredRegisterToken])).length, 0);

          // A device whose session expires later stops receiving pushes immediately.
          const expiringSession = yield* insertSession(team.bram);
          const expiringToken = yield* register(
            team.bram,
            newToken(),
            "production",
            expiringSession,
          );
          const messageId = yield* team.send(
            team.linus,
            team.generalId,
            `${personToken(team.bram)} hello`,
          );
          const before = yield* listPushRecipientsForMessage({
            workspaceId: team.workspaceId,
            channelId: team.generalId,
            messageId,
          });
          assert.include(
            before?.recipients.flatMap((r) => r.devices.map((d) => d.token)) ?? [],
            expiringToken,
          );
          yield* drizzle.execute(
            sql`update sessions set expires_at = now() - interval '1 minute' where id = ${expiringSession}`,
          );
          const after = yield* listPushRecipientsForMessage({
            workspaceId: team.workspaceId,
            channelId: team.generalId,
            messageId,
          });
          assert.notInclude(
            after?.recipients.flatMap((r) => r.devices.map((d) => d.token)) ?? [],
            expiringToken,
          );
        }),
      ),
  );
});

/** Saves `userId`'s account settings: the defaults but `values`. */
const saveSettings = (userId: string, values: Partial<NotificationSettingsValues>) =>
  saveNotificationSettings(userId, {
    notifyAbout: "direct-and-mentions",
    showMessage: true,
    playSound: true,
    notifyReactions: true,
    pausedUntil: null,
    ...values,
  });

/** Recipients as `recipientsOf` answers them, sorted by user id. */
const sortedRecipients = (...entries: ReadonlyArray<readonly [string, boolean]>) =>
  entries.toSorted(([a], [b]) => a.localeCompare(b));

/**
 * A workspace owned by Ada, with Bram, Grace and Linus as members, each
 * with a phone, Noah a member without one, and helpers.
 */
const makeTeam = Effect.gen(function* () {
  const ada = yield* insertUser("Ada");
  const workspace = yield* createWorkspace({ name: "Acme", userId: ada });
  const add = (name: string, role: WorkspaceRole = "member", accessEndsAt?: Date) =>
    Effect.gen(function* () {
      const userId = yield* insertUser(name);
      yield* addWorkspaceMemberForTests({
        workspaceId: workspace.id,
        userId,
        role,
        ...(accessEndsAt === undefined ? {} : { accessEndsAt }),
      });
      return userId;
    });
  const bram = yield* add("Bram");
  const grace = yield* add("Grace");
  const linus = yield* add("Linus");
  const noah = yield* add("Noah");
  for (const userId of [ada, bram, grace, linus]) {
    yield* register(userId);
  }
  const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
  const accessOf = (userId: string, channelId: string) =>
    Effect.flatMap(memberOf(userId), (member) => findChannelAccess(member, channelId));
  const generalId = (yield* listChannelsOf(yield* memberOf(ada)))[0]?.id ?? "";
  const send = (
    userId: string,
    channelId: string,
    text: string,
    options: {
      readonly reply?: { readonly parentMessageId: string; readonly alsoInChannel: boolean };
      readonly onlineUserIds?: ReadonlyArray<string>;
    } = {},
  ) =>
    Effect.gen(function* () {
      const sent = yield* sendMessage(yield* accessOf(userId, channelId), {
        clientMessageId: crypto.randomUUID(),
        text,
        reply: options.reply ?? null,
        ...(options.onlineUserIds === undefined ? {} : { onlineUserIds: options.onlineUserIds }),
      });
      return sent.message.id;
    });
  /** Who a message notifies, with whether it mentions them, sorted. */
  const recipientsOf = (channelId: string, messageId: string, workspaceId = workspace.id) =>
    Effect.gen(function* () {
      const found = yield* listPushRecipientsForMessage({ workspaceId, channelId, messageId });
      return found?.recipients
        .map((recipient) => [recipient.userId, recipient.mentionsRecipient] as const)
        .toSorted(([a], [b]) => a.localeCompare(b));
    });
  const channelNotify = (userId: string, channelId: string, setting: ChannelNotify) =>
    Effect.flatMap(accessOf(userId, channelId), (access) => setChannelNotify(access, setting));
  return {
    workspaceId: workspace.id,
    ada,
    bram,
    grace,
    linus,
    noah,
    generalId,
    add,
    memberOf,
    accessOf,
    send,
    recipientsOf,
    settings: saveSettings,
    channelNotify,
    sorted: sortedRecipients,
  };
});

const pastIso = () => new Date(Date.now() - 60_000).toISOString();
const futureIso = () => new Date(Date.now() + 60 * 60_000).toISOString();

describe("who a message pushes to", () => {
  it.live(
    "follows the account's setting, mentions, the author and the channel's people",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          // Defaults: a channel message without a mention pushes to nobody.
          const plain = yield* team.send(team.ada, team.generalId, "hello");
          assert.deepStrictEqual(yield* team.recipientsOf(team.generalId, plain), []);

          // "All new messages" takes it; the author never hears their own.
          yield* team.settings(team.grace, { notifyAbout: "all" });
          yield* team.settings(team.ada, { notifyAbout: "all" });
          const second = yield* team.send(
            team.ada,
            team.generalId,
            `hi ${personToken(team.bram)} and ${personToken(team.noah)}`,
          );
          // Noah is mentioned but has no phone.
          assert.deepStrictEqual(
            yield* team.recipientsOf(team.generalId, second),
            team.sorted([team.bram, true], [team.grace, false]),
          );

          const found = yield* listPushRecipientsForMessage({
            workspaceId: team.workspaceId,
            channelId: team.generalId,
            messageId: second,
          });
          assert.isDefined(found);
          assert.deepStrictEqual(
            {
              workspaceName: found?.message.workspaceName,
              channelName: found?.message.channelName,
              isConversation: found?.message.isConversation,
              authorUserId: found?.message.authorUserId,
              authorName: found?.message.authorName,
              inMainList: found?.message.inMainList,
              parentMessageId: found?.message.parentMessageId,
              mentions: found?.message.mentions,
            },
            {
              workspaceName: "Acme",
              channelName: "general",
              isConversation: false,
              authorUserId: team.ada,
              authorName: "Ada",
              inMainList: true,
              parentMessageId: null,
              mentions: {
                people: [
                  { userId: team.bram, name: "Bram" },
                  { userId: team.noah, name: "Noah" },
                ],
                channel: false,
                here: false,
              },
            },
          );
          const bram = found?.recipients.find((recipient) => recipient.userId === team.bram);
          assert.strictEqual(bram?.devices.length, 1);
          assert.strictEqual(bram?.devices[0]?.bundleId, mobileBundleId);
          assert.isTrue(bram?.showMessage);

          // Workspace isolation: the same ids under another workspace find nothing.
          const eve = yield* insertUser("Eve");
          const elsewhere = yield* createWorkspace({ name: "Elsewhere", userId: eve });
          assert.isUndefined(yield* team.recipientsOf(team.generalId, second, elsewhere.id));
          assert.isUndefined(yield* team.recipientsOf(team.generalId, crypto.randomUUID()));
          assert.isUndefined(yield* team.recipientsOf(team.generalId, "not-a-uuid"));
        }),
      ),
    timeout,
  );

  it.live("leaves out people not in the channel and guests whose access ended", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const mary = yield* team.add("Mary", "guest", new Date(Date.now() + 60 * 60_000));
        yield* register(mary);
        const design = (yield* createChannel(yield* team.memberOf(team.ada), {
          name: "design",
          visibility: "private",
        })).id;
        yield* addChannelMember(yield* team.accessOf(team.ada, design), team.bram);
        yield* addChannelMember(yield* team.accessOf(team.ada, design), mary);
        // Linus takes every message, but is not in "design".
        yield* team.settings(team.linus, { notifyAbout: "all" });
        const before = yield* team.send(team.ada, design, `${channelToken} look`);
        assert.deepStrictEqual(
          yield* team.recipientsOf(design, before),
          team.sorted([team.bram, true], [mary, true]),
        );
        // Mary's end date passes: her rows stay, her pushes stop.
        const drizzle = drizzleOf(yield* Database);
        yield* drizzle.execute(
          sql`update workspace_members set access_ends_at = now() - interval '1 minute'
            where workspace_id = ${team.workspaceId}::uuid and user_id = ${mary}`,
        );
        assert.deepStrictEqual(
          yield* team.recipientsOf(design, before),
          team.sorted([team.bram, true]),
        );
      }),
    ),
  );

  it.live("never pushes a deleted message or one copied from Slack's history", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const drizzle = drizzleOf(yield* Database);
        const copied = yield* team.send(team.ada, team.generalId, personToken(team.bram));
        assert.deepStrictEqual(
          yield* team.recipientsOf(team.generalId, copied),
          team.sorted([team.bram, true]),
        );
        yield* drizzle.execute(
          sql`update messages set copied_from_slack = true where id = ${copied}::uuid`,
        );
        assert.isUndefined(yield* team.recipientsOf(team.generalId, copied));

        const deleted = yield* team.send(team.ada, team.generalId, personToken(team.bram));
        yield* drizzle.execute(
          sql`update messages set deleted_at = now() where id = ${deleted}::uuid`,
        );
        assert.isUndefined(yield* team.recipientsOf(team.generalId, deleted));
      }),
    ),
  );

  it.live("lets the channel's own setting win in both directions, and a pause silence all", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const { generalId } = team;
        // Grace: account Nothing, channel All. Bram: account All, channel Mentions only.
        // Linus: account All, channel muted.
        yield* team.settings(team.grace, { notifyAbout: "nothing" });
        yield* team.channelNotify(team.grace, generalId, "all");
        yield* team.settings(team.bram, { notifyAbout: "all" });
        yield* team.channelNotify(team.bram, generalId, "mentions");
        yield* team.settings(team.linus, { notifyAbout: "all" });
        yield* team.channelNotify(team.linus, generalId, "nothing");

        const plain = yield* team.send(team.ada, generalId, "news");
        assert.deepStrictEqual(
          yield* team.recipientsOf(generalId, plain),
          team.sorted([team.grace, false]),
        );
        const everyone = yield* team.send(team.ada, generalId, `${channelToken} news`);
        assert.deepStrictEqual(
          yield* team.recipientsOf(generalId, everyone),
          team.sorted([team.bram, true], [team.grace, true]),
        );

        // A pause still ahead silences Grace; one that ended does not.
        yield* team.settings(team.grace, { notifyAbout: "nothing", pausedUntil: futureIso() });
        assert.deepStrictEqual(
          yield* team.recipientsOf(generalId, everyone),
          team.sorted([team.bram, true]),
        );
        yield* team.settings(team.grace, { notifyAbout: "nothing", pausedUntil: pastIso() });
        assert.deepStrictEqual(
          yield* team.recipientsOf(generalId, everyone),
          team.sorted([team.bram, true], [team.grace, true]),
        );

        // Account Nothing with the channel on "usual": nothing, even a mention.
        yield* team.channelNotify(team.grace, generalId, "usual");
        const named = yield* team.send(team.ada, generalId, personToken(team.grace));
        assert.deepStrictEqual(yield* team.recipientsOf(generalId, named), []);
      }),
    ),
  );

  it.live("counts @here for the people online, and a plain reply only as a mention", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const { generalId } = team;
        const here = yield* team.send(team.ada, generalId, `${hereToken} standup`, {
          onlineUserIds: [team.bram],
        });
        assert.deepStrictEqual(
          yield* team.recipientsOf(generalId, here),
          team.sorted([team.bram, true]),
        );

        yield* team.settings(team.grace, { notifyAbout: "all" });
        const parent = yield* team.send(team.ada, generalId, "thread");
        const plainReply = yield* team.send(team.linus, generalId, "a reply", {
          reply: { parentMessageId: parent, alsoInChannel: false },
        });
        assert.deepStrictEqual(yield* team.recipientsOf(generalId, plainReply), []);
        const broadcast = yield* team.send(team.linus, generalId, "also in channel", {
          reply: { parentMessageId: parent, alsoInChannel: true },
        });
        assert.deepStrictEqual(
          yield* team.recipientsOf(generalId, broadcast),
          team.sorted([team.grace, false]),
        );
        const mentionReply = yield* team.send(
          team.linus,
          generalId,
          `${personToken(team.bram)} see`,
          { reply: { parentMessageId: parent, alsoInChannel: false } },
        );
        assert.deepStrictEqual(
          yield* team.recipientsOf(generalId, mentionReply),
          team.sorted([team.bram, true]),
        );
        const found = yield* listPushRecipientsForMessage({
          workspaceId: team.workspaceId,
          channelId: generalId,
          messageId: mentionReply,
        });
        assert.strictEqual(found?.message.parentMessageId, parent);
        assert.isFalse(found?.message.inMainList);
      }),
    ),
  );

  it.live("pushes a direct message under the defaults, and never the person's notes", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const pair = (yield* startConversation(yield* team.memberOf(team.ada), [team.bram]))
          .conversation.id;
        const direct = yield* team.send(team.ada, pair, "hi Bram");
        assert.deepStrictEqual(
          yield* team.recipientsOf(pair, direct),
          team.sorted([team.bram, false]),
        );
        const found = yield* listPushRecipientsForMessage({
          workspaceId: team.workspaceId,
          channelId: pair,
          messageId: direct,
        });
        assert.isTrue(found?.message.isConversation);
        assert.isNull(found?.message.channelName);

        yield* team.settings(team.ada, { notifyAbout: "all" });
        const notes = (yield* startConversation(yield* team.memberOf(team.ada), [])).conversation
          .id;
        const note = yield* team.send(team.ada, notes, "remember");
        assert.deepStrictEqual(yield* team.recipientsOf(notes, note), []);
        const read = yield* listPushRecipientsForMessage({
          workspaceId: team.workspaceId,
          channelId: notes,
          messageId: note,
        });
        assert.isTrue(read?.message.isConversation);
        assert.deepStrictEqual(read?.recipients, []);
      }),
    ),
  );
});

describe("who a reaction pushes to", () => {
  it.live("the author alone, by their reaction setting, their channel and their pause", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const { generalId } = team;
        const messageId = yield* team.send(team.ada, generalId, "ship it");
        const react = (userId: string, on: boolean, emoji = "🎉") =>
          Effect.flatMap(team.accessOf(userId, generalId), (access) =>
            setReaction(access, { messageId, emoji, on }),
          );
        const pushFor = (reactorUserId: string, emoji = "🎉") =>
          listPushRecipientsForReaction({
            workspaceId: team.workspaceId,
            channelId: generalId,
            messageId,
            reactorUserId,
            emoji,
          });

        yield* react(team.bram, true);
        const found = yield* pushFor(team.bram);
        assert.strictEqual(found?.recipient.userId, team.ada);
        assert.strictEqual(found?.reactorName, "Bram");
        assert.strictEqual(found?.emoji, "🎉");
        assert.strictEqual(found?.message.text, "ship it");
        // Not the emoji Bram used, nor someone who did not react.
        assert.isUndefined(yield* pushFor(team.bram, "👍"));
        assert.isUndefined(yield* pushFor(team.grace));

        yield* team.settings(team.ada, { notifyReactions: false });
        assert.isUndefined(yield* pushFor(team.bram));
        yield* team.settings(team.ada, { notifyAbout: "nothing" });
        assert.isUndefined(yield* pushFor(team.bram));
        // Account Nothing silences reactions even in a channel set to notify.
        yield* team.channelNotify(team.ada, generalId, "all");
        assert.isUndefined(yield* pushFor(team.bram));
        yield* team.settings(team.ada, {});
        assert.isDefined(yield* pushFor(team.bram));
        yield* team.channelNotify(team.ada, generalId, "nothing");
        assert.isUndefined(yield* pushFor(team.bram));
        yield* team.channelNotify(team.ada, generalId, "mentions");
        assert.isDefined(yield* pushFor(team.bram));
        yield* team.settings(team.ada, { pausedUntil: futureIso() });
        assert.isUndefined(yield* pushFor(team.bram));
        yield* team.settings(team.ada, { pausedUntil: pastIso() });
        assert.isDefined(yield* pushFor(team.bram));

        // Ada's own reaction never pushes; one taken back neither.
        yield* react(team.ada, true);
        assert.isUndefined(yield* pushFor(team.ada));
        yield* react(team.bram, false);
        assert.isUndefined(yield* pushFor(team.bram));
      }),
    ),
  );

  it.live("never to an author who left, whose guest access ended, or who has no phone", () =>
    atLocalDatabase(
      Effect.gen(function* () {
        const team = yield* makeTeam;
        const { generalId } = team;
        const mary = yield* team.add("Mary", "guest", new Date(Date.now() + 60 * 60_000));
        yield* register(mary);
        const design = (yield* createChannel(yield* team.memberOf(team.ada), {
          name: "design",
          visibility: "private",
        })).id;
        yield* addChannelMember(yield* team.accessOf(team.ada, design), mary);
        const reactedBy = (authorId: string, channelId: string, reactorId: string) =>
          Effect.gen(function* () {
            const messageId = yield* team.send(authorId, channelId, "mine");
            yield* setReaction(yield* team.accessOf(reactorId, channelId), {
              messageId,
              emoji: "👍",
              on: true,
            });
            return () =>
              listPushRecipientsForReaction({
                workspaceId: team.workspaceId,
                channelId,
                messageId,
                reactorUserId: reactorId,
                emoji: "👍",
              });
          });

        const toMary = yield* reactedBy(mary, design, team.ada);
        assert.strictEqual((yield* toMary())?.recipient.userId, mary);
        const drizzle = drizzleOf(yield* Database);
        yield* drizzle.execute(
          sql`update workspace_members set access_ends_at = now() - interval '1 minute'
            where workspace_id = ${team.workspaceId}::uuid and user_id = ${mary}`,
        );
        assert.isUndefined(yield* toMary());

        const toNoah = yield* reactedBy(team.noah, generalId, team.bram);
        assert.isUndefined(yield* toNoah());

        const toLinus = yield* reactedBy(team.linus, generalId, team.bram);
        assert.isDefined(yield* toLinus());
        yield* removeWorkspaceMember(yield* team.memberOf(team.ada), team.linus);
        assert.isUndefined(yield* toLinus());
      }),
    ),
  );
});

describe("the badge a read elsewhere sends", () => {
  it.live(
    "reads the person's badge and devices, notes what each was sent, and costs nothing without one",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          yield* team.send(team.ada, team.generalId, personToken(team.bram));
          const first = yield* readPushBadge(team.bram);
          assert.strictEqual(first?.badgeCount, 1);
          assert.deepStrictEqual(
            first?.devices.map((device) => device.sentBadge),
            [null],
          );
          const deviceId = first?.devices[0]?.id ?? "";
          yield* recordSentBadges([{ deviceId, badge: 1 }]);
          yield* recordSentBadges([]);
          assert.deepStrictEqual(
            (yield* readPushBadge(team.bram))?.devices.map((device) => device.sentBadge),
            [1],
          );

          // Reading says it moved once (cut down to the latest); reading again moves nothing.
          const access = yield* team.accessOf(team.bram, team.generalId);
          assert.isTrue((yield* markChannelRead(access, 1_000_000)).moved);
          assert.isFalse((yield* markChannelRead(access, 1_000_000)).moved);
          assert.strictEqual((yield* readPushBadge(team.bram))?.badgeCount, 0);

          // Noah has no phone.
          assert.isUndefined(yield* readPushBadge(team.noah));
          assert.isFalse(yield* hasPushDevice(team.noah));
          assert.isTrue(yield* hasPushDevice(team.bram));

          // Several devices in one statement; one deleted meanwhile is skipped.
          const second = yield* register(team.bram);
          const devices = (yield* readPushBadge(team.bram))?.devices ?? [];
          yield* recordSentBadges([
            ...devices.map((device) => ({ deviceId: device.id, badge: 4 })),
            { deviceId: crypto.randomUUID(), badge: 9 },
          ]);
          assert.deepStrictEqual(
            (yield* readPushBadge(team.bram))?.devices.map((device) => device.sentBadge),
            [4, 4],
          );

          // The phone signs into Grace: Bram's badge says nothing of hers.
          yield* register(team.grace, second);
          const graces = (yield* readPushBadge(team.grace))?.devices ?? [];
          assert.deepStrictEqual(
            graces.filter((device) => device.token === second).map((device) => device.sentBadge),
            [null],
          );
        }),
      ),
    timeout,
  );
});
