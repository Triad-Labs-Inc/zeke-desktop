import { assert, describe, it } from "@effect/vitest";
import { defaultNotificationSettings } from "@zeke/shared/notifySettings";
import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { Database, drizzleOf } from "../src/Database.ts";
import {
  addChannelMember,
  createChannel,
  createWorkspace,
  findChannelAccess,
  findNotificationSettings,
  findWorkspaceMember,
  listChannelSequences,
  listChannelsOf,
  removeWorkspaceMember,
  saveNotificationSettings,
  setChannelNotify,
  startConversation,
  WorkspaceRoleNotAllowed,
} from "../src/index.ts";
import type { WorkspaceRole } from "../src/schema.ts";
import { addWorkspaceMemberForTests } from "../src/testing.ts";
import { atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

/**
 * Notification settings against the real local Postgres: the account's
 * (defaults, the upsert, one person's row only) and a channel's own
 * (who may set it, and `listChannelSequences` carrying it).
 */

const makeTeam = Effect.gen(function* () {
  const owner = yield* insertUser("Owner");
  const workspace = yield* createWorkspace({ name: "Team", userId: owner });
  const add = (name: string, role: WorkspaceRole = "member") =>
    Effect.gen(function* () {
      const userId = yield* insertUser(name);
      yield* addWorkspaceMemberForTests({ workspaceId: workspace.id, userId, role });
      return userId;
    });
  const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
  const accessOf = (userId: string, channelId: string) =>
    Effect.flatMap(memberOf(userId), (member) => findChannelAccess(member, channelId));
  const settingIn = (userId: string, channelId: string) =>
    Effect.gen(function* () {
      const list = yield* listChannelSequences(yield* memberOf(userId));
      return list.find((entry) => entry.channelId === channelId)?.notifySetting;
    });
  const generalId = (yield* listChannelsOf(yield* memberOf(owner)))[0]?.id ?? "";
  return { owner, add, memberOf, accessOf, settingIn, generalId };
});

describe("the account's notification settings", () => {
  it.live(
    "are the defaults with no row, saved by an upsert, and never another person's",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const grace = yield* insertUser("Grace");
          assert.deepStrictEqual(yield* findNotificationSettings(ada), defaultNotificationSettings);

          const first = {
            notifyAbout: "all",
            showMessage: false,
            playSound: true,
            notifyReactions: true,
            pausedUntil: null,
          } as const;
          assert.deepStrictEqual(yield* saveNotificationSettings(ada, first), first);
          assert.deepStrictEqual(yield* findNotificationSettings(ada), first);

          const second = {
            notifyAbout: "nothing",
            showMessage: true,
            playSound: false,
            notifyReactions: false,
            pausedUntil: "2026-12-08T09:00:00.000Z",
          } as const;
          assert.deepStrictEqual(yield* saveNotificationSettings(ada, second), second);
          assert.deepStrictEqual(yield* findNotificationSettings(ada), second);

          // Grace's are still the defaults, and saving hers leaves Ada's alone.
          assert.deepStrictEqual(
            yield* findNotificationSettings(grace),
            defaultNotificationSettings,
          );
          yield* saveNotificationSettings(grace, first);
          assert.deepStrictEqual(yield* findNotificationSettings(ada), second);
        }),
      ),
    timeout,
  );
});

describe("reactions to my messages", () => {
  it.live(
    "start on, and a save without them (an older app or Worker) keeps what is stored",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const older = { notifyAbout: "all", showMessage: false, playSound: true } as const;
          // A first save without the field: the default, on.
          assert.deepStrictEqual(yield* saveNotificationSettings(ada, older), {
            ...older,
            notifyReactions: true,
            pausedUntil: null,
          });
          // Turned off, then an older app saves the three others: still off.
          yield* saveNotificationSettings(ada, { ...older, notifyReactions: false });
          const later = { notifyAbout: "nothing", showMessage: true, playSound: false } as const;
          assert.deepStrictEqual(yield* saveNotificationSettings(ada, later), {
            ...later,
            notifyReactions: false,
            pausedUntil: null,
          });
          // The Worker from before the column, after a rollback: its upsert
          // names the three others alone, as it was written.
          const drizzle = drizzleOf(yield* Database);
          yield* drizzle.execute(
            sql`insert into notification_settings (user_id, notify_about, show_message, play_sound)
                values (${ada}, 'all', true, true)
                on conflict (user_id) do update set notify_about = excluded.notify_about,
                  show_message = excluded.show_message, play_sound = excluded.play_sound,
                  updated_at = now()`,
          );
          assert.deepStrictEqual(yield* findNotificationSettings(ada), {
            notifyAbout: "all",
            showMessage: true,
            playSound: true,
            notifyReactions: false,
            pausedUntil: null,
          });
        }),
      ),
    timeout,
  );
});

describe("pausing notifications", () => {
  it.live(
    "stores a pause's end, keeps it through a save without it, and clears it with null",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const ada = yield* insertUser("Ada");
          const grace = yield* insertUser("Grace");
          const base = {
            notifyAbout: "all",
            showMessage: true,
            playSound: true,
            notifyReactions: true,
          } as const;
          // Answered in ISO 8601 UTC, whatever form of it was sent.
          const paused = yield* saveNotificationSettings(ada, {
            ...base,
            pausedUntil: "2026-12-08T09:00:00Z",
          });
          assert.strictEqual(paused.pausedUntil, "2026-12-08T09:00:00.000Z");
          assert.strictEqual(
            (yield* findNotificationSettings(ada)).pausedUntil,
            "2026-12-08T09:00:00.000Z",
          );
          // An older app's save, without the field, keeps the pause.
          const kept = yield* saveNotificationSettings(ada, { ...base, playSound: false });
          assert.strictEqual(kept.pausedUntil, "2026-12-08T09:00:00.000Z");
          assert.isFalse(kept.playSound);
          // Another person's pause is their own.
          assert.isNull((yield* findNotificationSettings(grace)).pausedUntil);
          // An explicit null ends it.
          const ended = yield* saveNotificationSettings(ada, { ...base, pausedUntil: null });
          assert.isNull(ended.pausedUntil);
          assert.isNull((yield* findNotificationSettings(ada)).pausedUntil);
          // A first save with no row and no pause: none.
          const fresh = yield* saveNotificationSettings(grace, base);
          assert.isNull(fresh.pausedUntil);
        }),
      ),
    timeout,
  );
});

describe("a channel's own notification setting", () => {
  it.live(
    "starts at usual, is set by someone in the channel, and comes with the sequences",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const member = yield* team.add("Member");
          assert.strictEqual(yield* team.settingIn(member, team.generalId), "usual");
          const stored = yield* setChannelNotify(
            yield* team.accessOf(member, team.generalId),
            "nothing",
          );
          assert.strictEqual(stored, "nothing");
          assert.strictEqual(yield* team.settingIn(member, team.generalId), "nothing");
          // Only the person's own row.
          assert.strictEqual(yield* team.settingIn(team.owner, team.generalId), "usual");

          // A conversation has one too.
          const pair = (yield* startConversation(yield* team.memberOf(team.owner), [member]))
            .conversation.id;
          yield* setChannelNotify(yield* team.accessOf(member, pair), "all");
          // Listed once it has an entry; the access shows it was stored.
          assert.strictEqual(
            yield* setChannelNotify(yield* team.accessOf(member, pair), "all"),
            "all",
          );
        }),
      ),
    timeout,
  );

  it.live(
    "is refused to someone only viewing a public channel and to someone removed, and allowed to a guest in it",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const member = yield* team.add("Member");
          const news = (yield* createChannel(yield* team.memberOf(team.owner), {
            name: "news",
            visibility: "public",
          })).id;
          const viewing = yield* setChannelNotify(yield* team.accessOf(member, news), "all").pipe(
            Effect.flip,
          );
          assert.instanceOf(viewing, WorkspaceRoleNotAllowed);

          const guest = yield* team.add("Guest", "guest");
          yield* addChannelMember(yield* team.accessOf(team.owner, news), guest);
          assert.strictEqual(
            yield* setChannelNotify(yield* team.accessOf(guest, news), "mentions"),
            "mentions",
          );
          assert.strictEqual(yield* team.settingIn(guest, news), "mentions");

          // Access read before the removal; the statement checks again.
          const before = yield* team.accessOf(member, team.generalId);
          yield* removeWorkspaceMember(yield* team.memberOf(team.owner), member);
          const removed = yield* setChannelNotify(before, "nothing").pipe(Effect.flip);
          assert.instanceOf(removed, WorkspaceRoleNotAllowed);
        }),
      ),
    timeout,
  );
});
