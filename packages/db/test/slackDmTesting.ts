import { assert } from "@effect/vitest";
import { slackDmReadScopes } from "@zeke/shared";
import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import { drizzleOf } from "../src/Database.ts";
import {
  createWorkspace,
  Database,
  findWorkspaceMember,
  finishSlackConnect,
  holdSlackConnectResult,
  matchSlackPerson,
  saveSlackPersonFromEvent,
  spendSlackConnectState,
  startSlackConnectAttempt,
} from "../src/index.ts";
import { slackPeople } from "../src/schema.ts";
import { addWorkspaceMemberForTests } from "../src/testing.ts";
import { insertUser } from "./testDatabase.ts";

/** Shared set-up of the Slack DM tests (`slackDmDiscovery.test.ts`, `slackDmMerge.test.ts`). */

export const timeout = 15_000;
export const channelOnlyScopes = "channels:read,groups:read,users:read,users:read.email";
export const dmScopes = [channelOnlyScopes, ...slackDmReadScopes].join(",");

export const tokenOf = (seed: number) => ({
  ciphertext: new Uint8Array([seed, 1, 2, 3]),
  iv: new Uint8Array([seed, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]),
  keyVersion: 1,
});

export const personRow = (input: {
  readonly slackUserId: string;
  readonly slackTeamId: string;
  readonly name: string;
  readonly isExternal?: boolean;
  readonly companyName?: string | null;
}) => ({
  slackUserId: input.slackUserId,
  slackTeamId: input.slackTeamId,
  name: input.name,
  displayName: null,
  botId: null,
  appId: null,
  kind: "person" as const,
  isExternal: input.isExternal ?? false,
  companyName: input.companyName ?? null,
  deleted: false,
  email: null,
  emailTold: false,
  fullMember: !(input.isExternal ?? false),
  isGuest: false,
  imageUrl: null,
});

export const connectSlack = (input: {
  readonly workspaceId: string;
  readonly userId: string;
  readonly teamId: string;
  readonly slackUserId: string;
  readonly purpose: "workspace" | "own";
  readonly scopes: string;
  readonly requestDms?: boolean;
  readonly tokenSeed: number;
}) =>
  Effect.gen(function* () {
    const member = yield* findWorkspaceMember({
      workspaceId: input.workspaceId,
      userId: input.userId,
    });
    const stateHash = crypto.randomUUID();
    const finishHash = crypto.randomUUID();
    yield* startSlackConnectAttempt(member, {
      purpose: input.purpose,
      desktopBuild: "development",
      stateHash,
      requestDms: input.requestDms ?? false,
    });
    const spent = yield* spendSlackConnectState(stateHash);
    assert.isDefined(spent);
    const held = yield* holdSlackConnectResult(spent.attemptId, {
      slackTeamId: input.teamId,
      slackTeamName: "Fernhill Slack",
      slackUserId: input.slackUserId,
      scopes: input.scopes,
      token: tokenOf(input.tokenSeed),
      finishCodeHash: finishHash,
    });
    assert.isTrue(held);
    return yield* finishSlackConnect(member, finishHash);
  });

export const setupTeamWithDmSync = (input: { readonly linusOptedIn?: boolean } = {}) =>
  Effect.gen(function* () {
    const adaId = yield* insertUser("Ada");
    const linusId = yield* insertUser("Linus");
    const workspace = yield* createWorkspace({ name: "Fernhill", userId: adaId });
    yield* addWorkspaceMemberForTests({
      workspaceId: workspace.id,
      userId: linusId,
      role: "member",
    });
    const ada = yield* findWorkspaceMember({ workspaceId: workspace.id, userId: adaId });
    const linus = yield* findWorkspaceMember({ workspaceId: workspace.id, userId: linusId });
    const teamId = `T${crypto.randomUUID().slice(0, 8).toUpperCase()}`;

    yield* connectSlack({
      workspaceId: workspace.id,
      userId: adaId,
      teamId,
      slackUserId: "UADA1",
      purpose: "workspace",
      scopes: channelOnlyScopes,
      tokenSeed: 1,
    });
    yield* connectSlack({
      workspaceId: workspace.id,
      userId: adaId,
      teamId,
      slackUserId: "UADA1",
      purpose: "own",
      scopes: dmScopes,
      requestDms: true,
      tokenSeed: 2,
    });
    if (input.linusOptedIn === true) {
      yield* connectSlack({
        workspaceId: workspace.id,
        userId: linusId,
        teamId,
        slackUserId: "ULIN1",
        purpose: "own",
        scopes: dmScopes,
        requestDms: true,
        tokenSeed: 3,
      });
    }
    yield* saveSlackPersonFromEvent({
      teamId,
      person: personRow({ slackUserId: "UADA1", slackTeamId: teamId, name: "Ada" }),
    });
    yield* saveSlackPersonFromEvent({
      teamId,
      person: personRow({ slackUserId: "ULIN1", slackTeamId: teamId, name: "Linus" }),
    });
    yield* saveSlackPersonFromEvent({
      teamId,
      person: personRow({
        slackUserId: "UEXT1",
        slackTeamId: "TEXT999",
        name: "Dana Okafor",
        isExternal: true,
        companyName: "Kestrel Freight",
      }),
    });
    return { workspace, adaId, linusId, ada, linus, teamId };
  });

/** Says that the person in Slack is the member `userId`. */
export const matchSlackUser = (
  actor: Parameters<typeof matchSlackPerson>[0],
  slackUserId: string,
  userId: string,
) =>
  Effect.gen(function* () {
    const drizzle = drizzleOf(yield* Database);
    const [person] = yield* drizzle
      .select({ id: slackPeople.id })
      .from(slackPeople)
      .where(
        and(
          eq(slackPeople.workspaceId, actor.workspaceId),
          eq(slackPeople.slackUserId, slackUserId),
        ),
      );
    assert.isDefined(person);
    yield* matchSlackPerson(actor, {
      personId: person.id,
      choice: { kind: "member", userId },
    });
  });
