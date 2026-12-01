import { Effect, Redacted } from "effect";
import { slackApiBase } from "../src/slack/slackApi.ts";
import { slackSignatureOf } from "../src/slack/slackSignature.ts";
import type { SlackSetUp } from "../src/Slack.ts";

/**
 * A local stand-in for Slack, for the server's tests: the Web API methods
 * Zeke calls, answered from memory with the shapes of Slack's documented
 * examples (invented teams, people and tokens), and Slack's signed event
 * callbacks. It is handed to the server as its `fetch`, so the real
 * `slackApi.ts` runs against it. Later layers add methods and events here.
 *
 * - `oauth.v2.access`: needs the app's client id and secret (HTTP Basic),
 *   a code from {@link FakeSlack.approve} not used yet, and the same
 *   `redirect_uri`. Answers like the docs' user-token example
 *   (https://docs.slack.dev/reference/methods/oauth.v2.access).
 * - `auth.test`, `auth.revoke`: by the bearer token; a revoked token is
 *   `token_revoked`.
 * - Approving again as a person whose token still works answers that same
 *   token, as Slack hands the same grant back with the scopes added
 *   (https://docs.slack.dev/authentication/installing-with-oauth#appending_scopes).
 * - Any method can be made to answer `429` with `Retry-After`
 *   ({@link FakeSlack.rateLimitNext}) or fail with a 500
 *   ({@link FakeSlack.failNext}).
 */

/** Invented values only: no real Slack team, person or secret. */
export const fakeSlackApp = {
  clientId: "0000000000.0000000000001",
  clientSecret: "test-only-slack-client-secret",
  signingSecret: "test-only-slack-signing-secret",
  // 32 bytes of 0x2a, in base64.
  tokenKey: "KioqKioqKioqKioqKioqKioqKioqKioqKioqKioqKio=",
} as const;

/** The setting the server takes for the stand-in's app. */
export const fakeSlackSetUp: SlackSetUp = {
  clientId: Redacted.make(fakeSlackApp.clientId),
  clientSecret: Redacted.make(fakeSlackApp.clientSecret),
  signingSecret: Redacted.make(fakeSlackApp.signingSecret),
  tokenKeyBytes: new Uint8Array(32).fill(0x2a),
  askReadMarks: true,
};

/** The scopes the stand-in grants unless told otherwise: everything Zeke asks for. */
export const fakeGrantedScopes =
  "channels:read,groups:read,channels:history,groups:history,chat:write,reactions:read,reactions:write,files:read,files:write,users:read,users:read.email,team:read,channels:write,groups:write";

export const fakeTeams = {
  test: { id: "T0000TEST1", name: "Example Team" },
  other: { id: "T0000TEST2", name: "Other Example" },
} as const;

export const fakePeople = {
  ada: { id: "U0000ADA01", teamId: fakeTeams.test.id },
  linus: { id: "U0000LIN01", teamId: fakeTeams.test.id },
  grace: { id: "U0000GRA01", teamId: fakeTeams.other.id },
} as const;

interface PendingCode {
  readonly teamId: string;
  readonly userId: string;
  readonly redirectUri: string;
  used: boolean;
}

interface IssuedToken {
  readonly teamId: string;
  readonly userId: string;
  revoked: boolean;
}

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json; charset=utf-8" },
  });

const bearerToken = (request: Request) => {
  const header = request.headers.get("authorization") ?? "";
  return header.startsWith("Bearer ") ? header.slice("Bearer ".length) : undefined;
};

const teamName = (teamId: string) =>
  Object.values(fakeTeams).find((team) => team.id === teamId)?.name ?? "Unnamed";

export const makeFakeSlack = () => {
  const codes = new Map<string, PendingCode>();
  const tokens = new Map<string, IssuedToken>();
  const calls: Array<string> = [];
  const rateLimited = new Map<string, number>();
  const failing = new Set<string>();
  let omitTeamName = false;
  let enterpriseInstall = false;
  let grantedScopes: string = fakeGrantedScopes;
  let issued = 0;
  const heldUntilNext = new Set<string>();
  const releases: Array<() => void> = [];

  const answer = async (method: string, request: Request): Promise<Response> => {
    const form = new URLSearchParams(await request.text());
    switch (method) {
      case "oauth.v2.access": {
        const expected = `Basic ${btoa(`${fakeSlackApp.clientId}:${fakeSlackApp.clientSecret}`)}`;
        if (request.headers.get("authorization") !== expected) {
          return json({ ok: false, error: "invalid_client_id" });
        }
        const pending = codes.get(form.get("code") ?? "");
        if (pending === undefined || pending.used) {
          return json({ ok: false, error: "invalid_code" });
        }
        if (form.get("redirect_uri") !== pending.redirectUri) {
          return json({ ok: false, error: "bad_redirect_uri" });
        }
        pending.used = true;
        // The same grant again while it works; an Enterprise install is a grant of its own.
        const sameGrant = enterpriseInstall
          ? undefined
          : [...tokens.entries()].find(
              ([, known]) =>
                !known.revoked &&
                known.teamId === pending.teamId &&
                known.userId === pending.userId,
            )?.[0];
        issued += sameGrant === undefined ? 1 : 0;
        const token = sameGrant ?? `fake-user-token-${issued}-${crypto.randomUUID()}`;
        tokens.set(token, { teamId: pending.teamId, userId: pending.userId, revoked: false });
        return json({
          ok: true,
          app_id: "A0000TEST1",
          authed_user: {
            id: pending.userId,
            scope: grantedScopes,
            access_token: token,
            token_type: "user",
          },
          ...(enterpriseInstall
            ? {
                team: null,
                enterprise: { id: "E0000TEST1", name: "Example Organisation" },
                is_enterprise_install: true,
              }
            : {
                team: omitTeamName
                  ? { id: pending.teamId }
                  : { id: pending.teamId, name: teamName(pending.teamId) },
                enterprise: null,
                is_enterprise_install: false,
              }),
        });
      }
      case "auth.test":
      case "auth.revoke": {
        const token = bearerToken(request);
        if (token === undefined) {
          return json({ ok: false, error: "not_authed" });
        }
        const known = tokens.get(token);
        if (known === undefined) {
          return json({ ok: false, error: "invalid_auth" });
        }
        if (known.revoked) {
          return json({ ok: false, error: "token_revoked" });
        }
        if (method === "auth.revoke") {
          known.revoked = true;
          return json({ ok: true, revoked: true });
        }
        return json({
          ok: true,
          url: "https://example-team.slack.com/",
          team: teamName(known.teamId),
          user: "ada",
          team_id: known.teamId,
          user_id: known.userId,
        });
      }
      default:
        return json({ ok: false, error: "unknown_method" });
    }
  };

  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (!request.url.startsWith(slackApiBase)) {
      throw new TypeError("The stand-in for Slack answers only Slack's Web API.");
    }
    const method = request.url.slice(slackApiBase.length);
    calls.push(method);
    // A call held until the next call of the same method arrives.
    for (const release of releases.splice(0)) {
      release();
    }
    if (heldUntilNext.delete(method)) {
      await new Promise<void>((resolve) => releases.push(resolve));
    }
    const retryAfter = rateLimited.get(method);
    if (retryAfter !== undefined) {
      rateLimited.delete(method);
      return new Response("", { status: 429, headers: { "retry-after": String(retryAfter) } });
    }
    if (failing.delete(method)) {
      return new Response("upstream failure", { status: 500 });
    }
    return answer(method, request);
  };

  return {
    fetch,
    /** Every method called, in order: names only. */
    calls,
    /**
     * The person approves the app at Slack: answers the code Slack sends
     * the browser back with, for `redirectUri`.
     */
    approve: (person: { readonly id: string; readonly teamId: string }, redirectUri: string) => {
      const code = `0000.${crypto.randomUUID()}`;
      codes.set(code, { teamId: person.teamId, userId: person.id, redirectUri, used: false });
      return code;
    },
    /** The tokens issued so far that Slack still accepts. */
    liveTokens: () =>
      [...tokens.entries()].filter(([, token]) => !token.revoked).map(([value]) => value),
    /** Every token issued so far, revoked or not. */
    issuedTokens: () => [...tokens.keys()],
    /** The next call of `method` answers 429 with `Retry-After: seconds`. */
    rateLimitNext: (method: string, seconds: number) => void rateLimited.set(method, seconds),
    /** The next call of `method` answers 500. */
    failNext: (method: string) => void failing.add(method),
    /**
     * The next call of `method` is not answered until another call to
     * Slack arrives: one slow call that only a call made beside it ends.
     */
    holdNextUntilAnother: (method: string) => void heldUntilNext.add(method),
    /** Slack ends `token`, as when the person removes the app's access there. */
    revokeToken: (token: string) => {
      const known = tokens.get(token);
      if (known !== undefined) {
        known.revoked = true;
      }
    },
    /** The scopes `oauth.v2.access` says the person granted, from now on. */
    grantScopes: (scopes: string) => {
      grantedScopes = scopes;
    },
    /** `oauth.v2.access` answers with no team name from now on, as Sign in with Slack's example. */
    omitTeamNameInAccess: () => {
      omitTeamName = true;
    },
    /**
     * `oauth.v2.access` answers as for an install on a whole Enterprise
     * organisation from now on: `team` is `null`.
     */
    answerAsEnterpriseInstall: () => {
      enterpriseInstall = true;
    },
  };
};

export type FakeSlack = ReturnType<typeof makeFakeSlack>;

/**
 * A request Slack would send to the events address with `body`, signed
 * with the stand-in's signing secret at `timestamp` (now, unless given).
 */
export const signedEventRequest = (
  body: unknown,
  options: { readonly timestamp?: number; readonly signingSecret?: string } = {},
) =>
  Effect.gen(function* () {
    const text = typeof body === "string" ? body : JSON.stringify(body);
    const timestamp = String(options.timestamp ?? Math.floor(Date.now() / 1000));
    const signature = yield* slackSignatureOf(
      options.signingSecret ?? fakeSlackApp.signingSecret,
      timestamp,
      new TextEncoder().encode(text),
    );
    return {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-slack-request-timestamp": timestamp,
        "x-slack-signature": signature,
      },
      body: text,
    } satisfies RequestInit;
  });

/** Event bodies in the shapes of Slack's documented examples, with invented ids. */
export const slackEvents = {
  urlVerification: (challenge: string) => ({
    token: "Jhj5dZrVaK7ZwHHjRyZWjbDl",
    challenge,
    type: "url_verification",
  }),
  tokensRevoked: (teamId: string, userIds: ReadonlyArray<string>) => ({
    token: "XXYYZZ",
    team_id: teamId,
    api_app_id: "A0000TEST1",
    event: { type: "tokens_revoked", tokens: { oauth: [...userIds], bot: [] } },
    type: "event_callback",
    event_id: `Ev${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
    event_time: 1_700_000_000,
  }),
  appUninstalled: (teamId: string) => ({
    token: "XXYYZZ",
    team_id: teamId,
    api_app_id: "A0000TEST1",
    event: { type: "app_uninstalled" },
    type: "event_callback",
    authorizations: [
      { team_id: teamId, user_id: fakePeople.ada.id, is_bot: false, is_enterprise_install: false },
    ],
    event_id: `Ev${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
    event_time: 1_700_000_000,
  }),
  reactionAdded: (teamId: string) => ({
    token: "XXYYZZ",
    team_id: teamId,
    api_app_id: "A0000TEST1",
    event: {
      type: "reaction_added",
      user: fakePeople.linus.id,
      reaction: "thumbsup",
      item_user: fakePeople.ada.id,
      item: { type: "message", channel: "C0000GEN01", ts: "1360782400.498405" },
      event_ts: "1360782804.083113",
    },
    type: "event_callback",
    event_id: `Ev${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
    event_time: 1_700_000_000,
  }),
};
