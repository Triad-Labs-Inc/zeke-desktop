import { assert, describe, it } from "@effect/vitest";
import { emailInvitesPerUserWindow } from "@zeke/shared/inviteEmails";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { drizzleOf } from "../src/Database.ts";
import {
  acceptInvite,
  createWorkspace,
  createWorkspaceEmailInvites,
  createWorkspaceSlackInvites,
  Database,
  EmailInviteLimitReached,
  findWorkspaceMember,
  InvalidGuestAccessEnd,
  listLiveWorkspaceInvites,
  planWorkspaceSlackInvites,
  resendWorkspaceInvite,
  SlackPersonMissing,
  WorkspaceRoleNotAllowed,
} from "../src/index.ts";
import { slackPeople, users } from "../src/schema.ts";
import {
  addWorkspaceMemberForTests,
  countUserEmailInvitesForTests,
  endGuestAccessForTests,
} from "../src/testing.ts";
import { atLocalDatabase, insertUser, timeout } from "./testDatabase.ts";

const newCodeHash = () => `test-hash-${crypto.randomUUID()}`;
const inAnHour = () => new Date(Date.now() + 60 * 60_000);
const aMinuteAgo = () => new Date(Date.now() - 60_000);

const makeTeam = Effect.gen(function* () {
  const owner = yield* insertUser("Owner");
  const workspace = yield* createWorkspace({ name: "Team", userId: owner });
  const people: Record<string, string> = { owner };
  for (const role of ["admin", "member", "guest"] as const) {
    const userId = yield* insertUser(role);
    yield* addWorkspaceMemberForTests({ workspaceId: workspace.id, userId, role });
    people[role] = userId;
  }
  const memberOf = (userId: string) => findWorkspaceMember({ workspaceId: workspace.id, userId });
  return {
    workspaceId: workspace.id,
    owner,
    admin: people.admin ?? "",
    member: people.member ?? "",
    guest: people.guest ?? "",
    memberOf,
  };
});

const insertSlackPerson = (
  workspaceId: string,
  input: {
    readonly slackUserId: string;
    readonly name: string;
    readonly displayName?: string | null;
    readonly email?: string | null;
    readonly kind?: "person" | "app";
    readonly isExternal?: boolean;
    readonly deleted?: boolean;
    readonly fullMember?: boolean | null;
    readonly isGuest?: boolean | null;
    readonly matchedUserId?: string | null;
  },
) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const displayName = input.displayName ?? null;
    const sortKey = (displayName ?? input.name).toLowerCase();
    const [row] = yield* drizzle
      .insert(slackPeople)
      .values({
        workspaceId,
        slackUserId: input.slackUserId,
        name: input.name,
        displayName,
        sortKey,
        email: input.email ?? null,
        kind: input.kind ?? "person",
        isExternal: input.isExternal ?? false,
        deleted: input.deleted ?? false,
        fullMember: input.fullMember === undefined ? true : input.fullMember,
        isGuest: input.isGuest === undefined ? false : input.isGuest,
        matchedUserId: input.matchedUserId ?? null,
        match: input.matchedUserId ? "admin" : "none",
        adminUnmatched: false,
      })
      .returning({ id: slackPeople.id });
    assert.isDefined(row);
    return row.id;
  });

describe("Slack email invites", () => {
  it.live(
    "creates mixed-role Slack email invites, skips active/matched/no-email/duplicateEmail, and preserves slackPersonId on resend",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const drizzle = drizzleOf(yield* Database);
          const [memberUser] = yield* drizzle
            .select({ email: users.email })
            .from(users)
            .where(eq(users.id, team.member));
          const [guestUser] = yield* drizzle
            .select({ email: users.email })
            .from(users)
            .where(eq(users.id, team.guest));
          assert.isDefined(memberUser);
          assert.isDefined(guestUser);

          // Expire the guest so they are no longer an active member.
          yield* endGuestAccessForTests({
            workspaceId: team.workspaceId,
            userId: team.guest,
          });

          const fullPersonId = yield* insertSlackPerson(team.workspaceId, {
            slackUserId: "U0000SLK01",
            name: "Alice Full",
            displayName: "alice",
            email: "alice@example.com",
          });
          const slackGuestId = yield* insertSlackPerson(team.workspaceId, {
            slackUserId: "U0000SLK02",
            name: "Gus Slack Guest",
            email: "gus-guest@example.com",
            fullMember: false,
            isGuest: true,
          });
          const matchedActiveId = yield* insertSlackPerson(team.workspaceId, {
            slackUserId: "U0000SLK03",
            name: "Matched Owner",
            email: null,
            matchedUserId: team.owner,
          });
          const emailActiveId = yield* insertSlackPerson(team.workspaceId, {
            slackUserId: "U0000SLK04",
            name: "Email Member",
            email: memberUser.email.toLowerCase(),
          });
          const noEmailId = yield* insertSlackPerson(team.workspaceId, {
            slackUserId: "U0000SLK05",
            name: "No Mail Person",
            email: null,
          });
          const expiredGuestSlackId = yield* insertSlackPerson(team.workspaceId, {
            slackUserId: "U0000SLK06",
            name: "Expired Guest",
            email: guestUser.email.toLowerCase(),
          });
          const duplicateEmailId = yield* insertSlackPerson(team.workspaceId, {
            slackUserId: "U0000SLK07",
            name: "Alice Second Account",
            email: "alice@example.com",
          });

          const admin = yield* team.memberOf(team.admin);
          const owner = yield* team.memberOf(team.owner);
          const member = yield* team.memberOf(team.member);
          const endsAt = inAnHour();

          // Admin cannot invite anyone as admin; member cannot invite anyone; past/non-guest end dates refused.
          assert.instanceOf(
            yield* Effect.flip(
              createWorkspaceSlackInvites(admin, {
                people: [
                  {
                    slackPersonId: fullPersonId,
                    role: "admin",
                    guestAccessEndsAt: null,
                    codeHash: newCodeHash(),
                  },
                ],
              }),
            ),
            WorkspaceRoleNotAllowed,
          );
          assert.instanceOf(
            yield* Effect.flip(
              createWorkspaceSlackInvites(member, {
                people: [
                  {
                    slackPersonId: fullPersonId,
                    role: "member",
                    guestAccessEndsAt: null,
                    codeHash: newCodeHash(),
                  },
                ],
              }),
            ),
            WorkspaceRoleNotAllowed,
          );
          assert.instanceOf(
            yield* Effect.flip(
              createWorkspaceSlackInvites(owner, {
                people: [
                  {
                    slackPersonId: fullPersonId,
                    role: "member",
                    guestAccessEndsAt: endsAt,
                    codeHash: newCodeHash(),
                  },
                ],
              }),
            ),
            InvalidGuestAccessEnd,
          );
          assert.instanceOf(
            yield* Effect.flip(
              createWorkspaceSlackInvites(owner, {
                people: [
                  {
                    slackPersonId: slackGuestId,
                    role: "guest",
                    guestAccessEndsAt: aMinuteAgo(),
                    codeHash: newCodeHash(),
                  },
                ],
              }),
            ),
            InvalidGuestAccessEnd,
          );

          const fullCode = newCodeHash();
          const guestCode = newCodeHash();
          const expiredGuestCode = newCodeHash();
          // Preflight with uppercase + lowercase duplicate UUIDs counts toSendCount without inserting rows.
          const planned = yield* planWorkspaceSlackInvites(admin, {
            people: [
              {
                slackPersonId: fullPersonId.toUpperCase(),
                role: "member",
                guestAccessEndsAt: null,
              },
              {
                slackPersonId: fullPersonId,
                role: "guest",
                guestAccessEndsAt: endsAt,
              },
              {
                slackPersonId: slackGuestId.toUpperCase(),
                role: "guest",
                guestAccessEndsAt: endsAt,
              },
              {
                slackPersonId: matchedActiveId,
                role: "member",
                guestAccessEndsAt: null,
              },
              {
                slackPersonId: emailActiveId,
                role: "member",
                guestAccessEndsAt: null,
              },
              {
                slackPersonId: noEmailId,
                role: "member",
                guestAccessEndsAt: null,
              },
              {
                slackPersonId: expiredGuestSlackId,
                role: "member",
                guestAccessEndsAt: null,
              },
              {
                slackPersonId: duplicateEmailId,
                role: "member",
                guestAccessEndsAt: null,
              },
            ],
          });
          assert.deepStrictEqual(planned, {
            alreadyMembers: ["Matched Owner", "Email Member"],
            noEmail: ["No Mail Person"],
            duplicateEmail: ["Alice Second Account"],
            toSend: [
              {
                slackPersonId: fullPersonId,
                role: "member",
                guestAccessEndsAt: null,
              },
              {
                slackPersonId: slackGuestId,
                role: "guest",
                guestAccessEndsAt: endsAt,
              },
              {
                slackPersonId: expiredGuestSlackId,
                role: "member",
                guestAccessEndsAt: null,
              },
            ],
          });
          assert.strictEqual(yield* countUserEmailInvitesForTests(team.admin), 0);
          assert.deepStrictEqual(yield* listLiveWorkspaceInvites(admin), []);

          const result = yield* createWorkspaceSlackInvites(admin, {
            people: [
              {
                // Uppercase UUID normalizes and deduplicates with the lowercase duplicate below.
                slackPersonId: fullPersonId.toUpperCase(),
                role: "member",
                guestAccessEndsAt: null,
                codeHash: fullCode,
              },
              // Duplicate slackPersonId: first occurrence wins (stays member, not guest).
              {
                slackPersonId: fullPersonId,
                role: "guest",
                guestAccessEndsAt: endsAt,
                codeHash: newCodeHash(),
              },
              {
                slackPersonId: slackGuestId,
                role: "guest",
                guestAccessEndsAt: endsAt,
                codeHash: guestCode,
              },
              {
                slackPersonId: matchedActiveId,
                role: "member",
                guestAccessEndsAt: null,
                codeHash: newCodeHash(),
              },
              {
                slackPersonId: emailActiveId,
                role: "member",
                guestAccessEndsAt: null,
                codeHash: newCodeHash(),
              },
              {
                slackPersonId: noEmailId,
                role: "member",
                guestAccessEndsAt: null,
                codeHash: newCodeHash(),
              },
              {
                slackPersonId: expiredGuestSlackId,
                role: "member",
                guestAccessEndsAt: null,
                codeHash: expiredGuestCode,
              },
              // Different Slack person with the same email as Alice: reported in duplicateEmail.
              {
                slackPersonId: duplicateEmailId,
                role: "member",
                guestAccessEndsAt: null,
                codeHash: newCodeHash(),
              },
            ],
          });

          assert.strictEqual(result.workspaceName, "Team");
          assert.strictEqual(result.inviterName, "admin");
          assert.deepStrictEqual(result.alreadyMembers, ["Matched Owner", "Email Member"]);
          assert.deepStrictEqual(result.noEmail, ["No Mail Person"]);
          assert.deepStrictEqual(result.duplicateEmail, ["Alice Second Account"]);
          assert.deepStrictEqual(
            result.created.map((entry) => ({
              slackPersonId: entry.slackPersonId,
              name: entry.name,
              role: entry.invite.role,
              email: entry.invite.email,
              inviteSlackPersonId: entry.invite.slackPersonId,
              endsAt: entry.invite.guestAccessEndsAt?.getTime() ?? null,
            })),
            [
              {
                slackPersonId: fullPersonId,
                name: "alice",
                role: "member",
                email: "alice@example.com",
                inviteSlackPersonId: fullPersonId,
                endsAt: null,
              },
              {
                slackPersonId: slackGuestId,
                name: "Gus Slack Guest",
                role: "guest",
                email: "gus-guest@example.com",
                inviteSlackPersonId: slackGuestId,
                endsAt: endsAt.getTime(),
              },
              {
                slackPersonId: expiredGuestSlackId,
                name: "Expired Guest",
                role: "member",
                email: guestUser.email.toLowerCase(),
                inviteSlackPersonId: expiredGuestSlackId,
                endsAt: null,
              },
            ],
          );

          // Resending preserves both slackPersonId and email.
          const guestInvite = result.created[1]?.invite;
          assert.isDefined(guestInvite);
          const resent = yield* resendWorkspaceInvite(admin, {
            inviteId: guestInvite.id,
            codeHash: newCodeHash(),
          });
          assert.strictEqual(resent.invite.slackPersonId, slackGuestId);
          assert.strictEqual(resent.invite.email, "gus-guest@example.com");
          assert.strictEqual(resent.invite.role, "guest");

          // Accepting spends the single-use invite and returns slackPersonId.
          const joiner = yield* insertUser("SlackJoiner");
          const accepted = yield* acceptInvite({ codeHash: fullCode, userId: joiner });
          assert.isFalse(accepted.alreadyMember);
          assert.strictEqual(accepted.slackPersonId, fullPersonId);
        }),
      ),
    timeout,
  );

  it.live(
    "refuses other-workspace, unknown, bot, external, deactivated, invitee or unread Slack ids and enforces the hourly cap",
    () =>
      atLocalDatabase(
        Effect.gen(function* () {
          const team = yield* makeTeam;
          const other = yield* makeTeam;
          const owner = yield* team.memberOf(team.owner);

          const validId = yield* insertSlackPerson(team.workspaceId, {
            slackUserId: "U0000VAL01",
            name: "Valid Person",
            email: "valid@example.com",
          });
          const otherWorkspaceId = yield* insertSlackPerson(other.workspaceId, {
            slackUserId: "U0000OTH01",
            name: "Other Workspace",
            email: "other@example.com",
          });
          const botId = yield* insertSlackPerson(team.workspaceId, {
            slackUserId: "U0000BOT99",
            name: "Bot",
            kind: "app",
            fullMember: false,
            isGuest: false,
          });
          const externalId = yield* insertSlackPerson(team.workspaceId, {
            slackUserId: "U0000EXT99",
            name: "External",
            isExternal: true,
          });
          const deletedId = yield* insertSlackPerson(team.workspaceId, {
            slackUserId: "U0000DEL99",
            name: "Deleted",
            deleted: true,
            email: "deleted@example.com",
          });
          const inviteeId = yield* insertSlackPerson(team.workspaceId, {
            slackUserId: "U0000INV99",
            name: "Unjoined Invitee",
            fullMember: false,
            isGuest: false,
            email: "invitee@example.com",
          });
          const unreadId = yield* insertSlackPerson(team.workspaceId, {
            slackUserId: "U0000UNR99",
            name: "Unread Person",
            fullMember: null,
            isGuest: null,
            email: "unread@example.com",
          });

          for (const badId of [
            otherWorkspaceId,
            botId,
            externalId,
            deletedId,
            inviteeId,
            unreadId,
            crypto.randomUUID(),
            "not-a-uuid",
          ]) {
            const err = yield* Effect.flip(
              createWorkspaceSlackInvites(owner, {
                people: [
                  {
                    slackPersonId: validId,
                    role: "member",
                    guestAccessEndsAt: null,
                    codeHash: newCodeHash(),
                  },
                  {
                    slackPersonId: badId,
                    role: "member",
                    guestAccessEndsAt: null,
                    codeHash: newCodeHash(),
                  },
                ],
              }),
            );
            assert.instanceOf(err, SlackPersonMissing, badId);
          }
          // None of the refused batches wrote any invite row.
          assert.deepStrictEqual(yield* listLiveWorkspaceInvites(owner), []);

          // Fill the per-user hourly cap, then confirm both plan and create are blocked.
          const fill = Array.from({ length: emailInvitesPerUserWindow }, (_, i) => ({
            email: `cap-${i}@example.com`,
            codeHash: newCodeHash(),
          }));
          yield* createWorkspaceEmailInvites(owner, {
            role: "member",
            guestAccessEndsAt: null,
            recipients: fill,
          });
          const plannedCapped = yield* Effect.flip(
            planWorkspaceSlackInvites(owner, {
              people: [
                {
                  slackPersonId: validId,
                  role: "member",
                  guestAccessEndsAt: null,
                },
              ],
            }),
          );
          assert.instanceOf(plannedCapped, EmailInviteLimitReached);
          const capped = yield* Effect.flip(
            createWorkspaceSlackInvites(owner, {
              people: [
                {
                  slackPersonId: validId,
                  role: "member",
                  guestAccessEndsAt: null,
                  codeHash: newCodeHash(),
                },
              ],
            }),
          );
          assert.instanceOf(capped, EmailInviteLimitReached);
        }),
      ),
    timeout,
  );
});
