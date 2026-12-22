import { assert, describe, it } from "@effect/vitest";
import {
  createDoc,
  createWorkspace,
  Database,
  findWorkspaceAuthPolicyForUser,
  findWorkspaceMember,
  makeAuthDatabase,
  setWorkspaceAuthPolicy,
  takeDocIdsForSessions,
} from "@zeke/db";
import { refuseDevelopmentDatabase, testDatabaseUrl } from "@zeke/db/testing";
import { localServerOrigin } from "@zeke/shared";
import { Effect, Redacted } from "effect";
import { authFromBetterAuth, makeBetterAuth } from "../src/betterAuth.ts";
import { docRoomsAtOnce } from "../src/DocRooms.ts";
import { buildServedAuthPaths } from "../src/enterpriseSso.ts";
import {
  createSignedInUser,
  deleteUser,
  makeSignInServer,
  makeTestHandler,
  testSecrets,
  withAuthContext,
} from "./testBetterAuth.ts";
import { makeRecordingDocRooms } from "./testDocRooms.ts";
import { fakeRoomStatus } from "./testRooms.ts";

const timeout = 30_000;

const readJson = (response: Response): Effect.Effect<unknown> =>
  Effect.promise((): Promise<unknown> => response.json());

const expectRecord = (value: unknown): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    assert.fail("Expected a plain object");
  }
  return Object.fromEntries(Object.entries(value));
};

const expectString = (record: Record<string, unknown>, key: string): string => {
  const val = record[key];
  if (typeof val !== "string") {
    assert.fail(`Expected ${key} to be a string`);
  }
  return val;
};

const expectStringArray = (record: Record<string, unknown>, key: string): Array<string> => {
  const val = record[key];
  assert.isTrue(Array.isArray(val));
  if (!Array.isArray(val)) {
    assert.fail(`Expected ${key} to be an array`);
  }
  const out: Array<string> = [];
  for (const item of val) {
    if (typeof item !== "string") {
      assert.fail(`Expected ${key} element to be a string`);
    }
    out.push(item);
  }
  return out;
};

const originHeaders = (extra: Record<string, string> = {}) => ({
  origin: localServerOrigin,
  "content-type": "application/json",
  ...extra,
});

/** Generates a standard RFC 6238 TOTP code from a base32 secret using Web Crypto. */
const generateTotpCode = async (base32Secret: string, nowMs = Date.now()): Promise<string> => {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const cleaned = base32Secret.replace(/=+$/g, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const out: Array<number> = [];
  for (const ch of cleaned) {
    const idx = alphabet.indexOf(ch);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  const key = await crypto.subtle.importKey(
    "raw",
    new Uint8Array(out),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const counter = Math.floor(nowMs / 1000 / 30);
  const msg = new Uint8Array(8);
  const view = new DataView(msg.buffer);
  view.setUint32(4, counter, false);
  const hmac = new Uint8Array(await crypto.subtle.sign("HMAC", key, msg));
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const code =
    (((hmac[offset]! & 0x7f) << 24) |
      ((hmac[offset + 1]! & 0xff) << 16) |
      ((hmac[offset + 2]! & 0xff) << 8) |
      (hmac[offset + 3]! & 0xff)) %
    1_000_000;
  return String(code).padStart(6, "0");
};

const bytesToBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
};

const toSpkiPem = (spki: ArrayBuffer): string => {
  const b64 = bytesToBase64(new Uint8Array(spki));
  const lines = b64.match(/.{1,64}/g)?.join("\n") ?? b64;
  return `-----BEGIN PUBLIC KEY-----\n${lines}\n-----END PUBLIC KEY-----`;
};

const buildSignedSamlResponse = async (input: {
  readonly privateKey: CryptoKey;
  readonly idpIssuer: string;
  readonly email: string;
  readonly name: string;
}): Promise<string> => {
  const now = new Date();
  const notBefore = new Date(now.getTime() - 60_000).toISOString();
  const notOnOrAfter = new Date(now.getTime() + 5 * 60_000).toISOString();
  const signedInfo = `<ds:SignedInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#"><ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#rsa-sha256"/></ds:SignedInfo>`;
  const sigBuf = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    input.privateKey,
    new TextEncoder().encode(signedInfo),
  );
  const sigB64 = bytesToBase64(new Uint8Array(sigBuf));
  const xml = [
    `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion">`,
    `<saml:Issuer>${input.idpIssuer}</saml:Issuer>`,
    `<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>`,
    `<saml:Assertion>`,
    `<saml:Subject><saml:NameID>${input.email}</saml:NameID></saml:Subject>`,
    `<saml:Conditions NotBefore="${notBefore}" NotOnOrAfter="${notOnOrAfter}"/>`,
    `<saml:AttributeStatement><saml:Attribute Name="displayName"><saml:AttributeValue>${input.name}</saml:AttributeValue></saml:Attribute></saml:AttributeStatement>`,
    `<ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#">${signedInfo}<ds:SignatureValue>${sigB64}</ds:SignatureValue></ds:Signature>`,
    `</saml:Assertion>`,
    `</samlp:Response>`,
  ].join("");
  return bytesToBase64(new TextEncoder().encode(xml));
};

const extractCookieHeader = (response: Response, cookieName: string): string | null => {
  const setCookies = response.headers.getSetCookie();
  for (const header of setCookies) {
    const pair = header.split(";")[0]?.trim();
    if (pair?.startsWith(`${cookieName}=`)) {
      return pair;
    }
  }
  return null;
};

describe("Auth hardening (SOC 2 CC6.1, CC6.2, CC6.3)", () => {
  it.live(
    "keeps unused Better Auth routes returning 404 while exposing session management and MFA routes",
    () =>
      Effect.gen(function* () {
        const server = yield* makeSignInServer;
        const unusedPaths = [
          "/api/auth/sign-up/email",
          "/api/auth/sign-in/email",
          "/api/auth/two-factor/send-otp",
          "/api/auth/two-factor/verify-otp",
          "/api/auth/sign-in/oauth2",
          "/api/auth/oauth2/callback/unconfigured",
          "/api/auth/sso/saml2/sign-in",
          "/api/auth/sso/saml2/callback",
        ];
        for (const path of unusedPaths) {
          const response = yield* server.fetch(path, {
            method: "POST",
            headers: originHeaders(),
            body: JSON.stringify({}),
          });
          assert.strictEqual(response.status, 404, `Expected 404 for ${path}`);
        }

        // Configured OIDC & SAML providers add only their exact routes.
        const allowed = buildServedAuthPaths({
          oidcProviders: [
            {
              providerId: "okta-acme",
              discoveryUrl: "https://acme.okta.com/.well-known/openid-configuration",
              clientId: Redacted.make("cid"),
              clientSecret: Redacted.make("csec"),
            },
          ],
          samlProviders: [
            {
              providerId: "saml-acme",
              entryPoint: "https://idp.acme.example/sso",
              issuer: "https://zeke.example",
              idpIssuer: "https://idp.acme.example",
              idpCertificatePem: "PEM",
            },
          ],
        });
        assert.isTrue(allowed.has("/api/auth/list-sessions"));
        assert.isTrue(allowed.has("/api/auth/revoke-session"));
        assert.isTrue(allowed.has("/api/auth/revoke-sessions"));
        assert.isTrue(allowed.has("/api/auth/revoke-other-sessions"));
        assert.isTrue(allowed.has("/api/auth/two-factor/enable"));
        assert.isTrue(allowed.has("/api/auth/two-factor/verify-totp"));
        assert.isTrue(allowed.has("/api/auth/two-factor/verify-backup-code"));
        assert.isTrue(allowed.has("/api/auth/sign-in/oauth2"));
        assert.isTrue(allowed.has("/api/auth/oauth2/callback/okta-acme"));
        assert.isFalse(allowed.has("/api/auth/oauth2/callback/other-provider"));
        assert.isTrue(allowed.has("/api/auth/sso/saml2/sign-in"));
        assert.isTrue(allowed.has("/api/auth/sso/saml2/callback"));
      }),
    timeout,
  );

  it.live(
    "lists sessions, revokes single/other/all sessions, and notifies DocRooms on sign-out, revoke, and expiry",
    () =>
      Effect.gen(function* () {
        const server = yield* makeSignInServer;
        const userSession1 = yield* createSignedInUser(server.betterAuth, "RevokeTester");
        try {
          // Create a workspace and a doc for this user.
          const ws = yield* createWorkspace({
            userId: userSession1.user.id,
            name: "DocRoom Disconnect WS",
          }).pipe(Effect.provideService(Database, server.database));
          const member = yield* findWorkspaceMember({
            userId: userSession1.user.id,
            workspaceId: ws.id,
          }).pipe(Effect.provideService(Database, server.database));
          const doc = yield* createDoc(member, { title: "Live Doc" }).pipe(
            Effect.provideService(Database, server.database),
          );

          // Create two additional sessions for the same user.
          const extra = yield* withAuthContext(server.betterAuth, async (ctx) => {
            const s2 = await ctx.internalAdapter.createSession(userSession1.user.id);
            const s3 = await ctx.internalAdapter.createSession(userSession1.user.id);
            return { s2, s3 };
          });

          // Open live doc connections for all three sessions so they are tracked.
          for (const token of [userSession1.token, extra.s2.token, extra.s3.token]) {
            const upgradeRes = yield* server.fetch(`/api/workspaces/${ws.id}/docs/${doc.id}/live`, {
              method: "GET",
              headers: {
                authorization: `Bearer ${token}`,
                upgrade: "websocket",
              },
            });
            assert.strictEqual(upgradeRes.status, fakeRoomStatus);
          }

          // 1. GET /api/auth/list-sessions returns all 3 sessions.
          const listRes = yield* server.fetch("/api/auth/list-sessions", {
            method: "GET",
            headers: { authorization: `Bearer ${userSession1.token}` },
          });
          assert.strictEqual(listRes.status, 200);
          const listed = yield* readJson(listRes);
          if (!Array.isArray(listed)) {
            assert.fail("Expected listed sessions to be an array");
          }
          assert.strictEqual(listed.length, 3);

          // 2. POST /api/auth/revoke-session revokes session 2 and notifies its DocRoom.
          server.recordedDocRooms.endedSessions.length = 0;
          const revokeOneRes = yield* server.fetch("/api/auth/revoke-session", {
            method: "POST",
            headers: originHeaders({ authorization: `Bearer ${userSession1.token}` }),
            body: JSON.stringify({ token: extra.s2.token }),
          });
          assert.strictEqual(revokeOneRes.status, 200);
          assert.deepStrictEqual(server.recordedDocRooms.endedSessions, [
            { docId: doc.id, sessionId: extra.s2.id },
          ]);

          // 3. POST /api/auth/revoke-other-sessions revokes session 3 and notifies its DocRoom (not session 1).
          server.recordedDocRooms.endedSessions.length = 0;
          const revokeOtherRes = yield* server.fetch("/api/auth/revoke-other-sessions", {
            method: "POST",
            headers: originHeaders({ authorization: `Bearer ${userSession1.token}` }),
            body: JSON.stringify({}),
          });
          assert.strictEqual(revokeOtherRes.status, 200);
          assert.deepStrictEqual(server.recordedDocRooms.endedSessions, [
            { docId: doc.id, sessionId: extra.s3.id },
          ]);

          // 4. POST /api/auth/sign-out notifies DocRoom for session 1.
          server.recordedDocRooms.endedSessions.length = 0;
          const signOutRes = yield* server.fetch("/api/auth/sign-out", {
            method: "POST",
            headers: originHeaders({ authorization: `Bearer ${userSession1.token}` }),
            body: JSON.stringify({}),
          });
          assert.strictEqual(signOutRes.status, 200);
          assert.deepStrictEqual(server.recordedDocRooms.endedSessions, [
            { docId: doc.id, sessionId: userSession1.sessionId },
          ]);

          // 5. Expired session detection notifies DocRoom non-blockingly.
          const expiring = yield* withAuthContext(server.betterAuth, async (ctx) =>
            ctx.internalAdapter.createSession(userSession1.user.id),
          );
          const upExp = yield* server.fetch(`/api/workspaces/${ws.id}/docs/${doc.id}/live`, {
            method: "GET",
            headers: {
              authorization: `Bearer ${expiring.token}`,
              upgrade: "websocket",
            },
          });
          assert.strictEqual(upExp.status, fakeRoomStatus);

          // Force session to be expired in Postgres.
          yield* withAuthContext(server.betterAuth, async (ctx) => {
            await ctx.internalAdapter.updateSession(expiring.token, {
              expiresAt: new Date(Date.now() - 60_000),
            });
          });
          server.recordedDocRooms.endedSessions.length = 0;
          const meAfterExpiry = yield* server.fetch("/api/me", {
            method: "GET",
            headers: { authorization: `Bearer ${expiring.token}` },
          });
          assert.strictEqual(meAfterExpiry.status, 401);
          assert.deepStrictEqual(server.recordedDocRooms.endedSessions, [
            { docId: doc.id, sessionId: expiring.id },
          ]);
        } finally {
          yield* deleteUser(server.betterAuth, userSession1.user.id);
        }
      }),
    timeout,
  );

  it.live(
    "supports passwordless TOTP + backup codes enrollment and enforces enterprise SAML SSO & MFA policies",
    () =>
      Effect.gen(function* () {
        const server = yield* makeSignInServer;
        const keyPair = yield* Effect.promise(() =>
          crypto.subtle.generateKey(
            {
              name: "RSASSA-PKCS1-v1_5",
              modulusLength: 2048,
              publicExponent: new Uint8Array([1, 0, 1]),
              hash: "SHA-256",
            },
            true,
            ["sign", "verify"],
          ),
        );
        const spkiPem = toSpkiPem(
          yield* Effect.promise(() => crypto.subtle.exportKey("spki", keyPair.publicKey)),
        );

        const enterpriseConfig = {
          samlProviders: [
            {
              providerId: "acme-saml",
              entryPoint: "https://idp.acme.example/saml/sso",
              issuer: "https://zeke.local",
              idpIssuer: "https://idp.acme.example",
              idpCertificatePem: spkiPem,
            },
          ],
          resolveWorkspacePolicy: ({
            userId,
            email,
          }: {
            readonly userId: string | null;
            readonly email: string | null;
          }) =>
            Effect.runPromise(
              findWorkspaceAuthPolicyForUser(userId, email).pipe(
                Effect.provideService(Database, server.database),
              ),
            ),
        };

        const enterpriseBetterAuth = yield* makeBetterAuth(
          makeAuthDatabase(
            Effect.succeed(Redacted.make(refuseDevelopmentDatabase(testDatabaseUrl))),
          ),
          testSecrets,
          localServerOrigin,
          enterpriseConfig,
        );
        const recordedDocRooms = makeRecordingDocRooms();
        const enterpriseAuth = authFromBetterAuth(enterpriseBetterAuth, {
          database: server.database,
          secret: testSecrets.betterAuthSecret,
          publicOrigin: localServerOrigin,
          enterpriseConfig,
          onSessionExpired: (sessionId) =>
            recordedDocRooms.docRooms.inBackground(
              takeDocIdsForSessions([sessionId]).pipe(
                Effect.provideService(Database, server.database),
                Effect.flatMap((rows) =>
                  Effect.forEach(
                    rows,
                    ({ docId, sessionId: endedId }) =>
                      recordedDocRooms.docRooms.sessionEnded(docId, endedId),
                    { concurrency: docRoomsAtOnce, discard: true },
                  ),
                ),
                Effect.catchCause(() => Effect.void),
              ),
            ),
        });
        const enterpriseHandler = makeTestHandler(enterpriseAuth, {
          docRooms: recordedDocRooms.docRooms,
        });
        const enterpriseFetch = (path: string, init?: RequestInit) =>
          Effect.promise(() => enterpriseHandler(path, init));

        const uniqueDomain = `acme-${crypto.randomUUID().slice(0, 8)}.example`;
        const samlEmail = `alice@${uniqueDomain}`;
        let createdUserId: string | null = null;
        let adminUserId: string | null = null;

        try {
          // 1. SAML SP-initiated sign-in returns AuthnRequest redirect URL and relayState.
          const initRes = yield* enterpriseFetch("/api/auth/sso/saml2/sign-in", {
            method: "POST",
            headers: originHeaders(),
            body: JSON.stringify({ providerId: "acme-saml" }),
          });
          assert.strictEqual(initRes.status, 200);
          const initJson = expectRecord(yield* readJson(initRes));
          const initUrl = expectString(initJson, "url");
          const initRelayState = expectString(initJson, "relayState");
          assert.include(initUrl, "https://idp.acme.example/saml/sso");
          assert.include(initUrl, "SAMLRequest=");

          // 2. Tampered SAML response fails signature verification with 401.
          const badRes = yield* enterpriseFetch("/api/auth/sso/saml2/callback", {
            method: "POST",
            headers: originHeaders(),
            body: JSON.stringify({
              RelayState: initRelayState,
              SAMLResponse: bytesToBase64(
                new TextEncoder().encode(
                  `<samlp:Response><saml:Issuer>https://idp.acme.example</saml:Issuer><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status></samlp:Response>`,
                ),
              ),
            }),
          });
          assert.strictEqual(badRes.status, 401);

          // 3. Valid signed SAML response creates user & issues session for a non-MFA workspace.
          const initRes2 = yield* enterpriseFetch("/api/auth/sso/saml2/sign-in", {
            method: "POST",
            headers: originHeaders(),
            body: JSON.stringify({ providerId: "acme-saml" }),
          });
          const relay2 = expectString(expectRecord(yield* readJson(initRes2)), "relayState");
          const signedSaml = yield* Effect.promise(() =>
            buildSignedSamlResponse({
              privateKey: keyPair.privateKey,
              idpIssuer: "https://idp.acme.example",
              email: samlEmail,
              name: "Alice Enterprise",
            }),
          );
          const cbRes = yield* enterpriseFetch("/api/auth/sso/saml2/callback", {
            method: "POST",
            headers: originHeaders(),
            body: JSON.stringify({ RelayState: relay2, SAMLResponse: signedSaml }),
          });
          assert.strictEqual(cbRes.status, 200);
          const cbJson = expectRecord(yield* readJson(cbRes));
          const cbToken = expectString(cbJson, "token");
          const cbUser = expectRecord(cbJson["user"]);
          createdUserId = expectString(cbUser, "id");
          assert.strictEqual(expectString(cbUser, "email"), samlEmail);

          // 4. Enroll TOTP + backup codes (passwordless) for this user.
          const enableRes = yield* enterpriseFetch("/api/auth/two-factor/enable", {
            method: "POST",
            headers: originHeaders({ authorization: `Bearer ${cbToken}` }),
            body: JSON.stringify({}),
          });
          assert.strictEqual(enableRes.status, 200);
          const enableJson = expectRecord(yield* readJson(enableRes));
          const totpURI = expectString(enableJson, "totpURI");
          const backupCodes = expectStringArray(enableJson, "backupCodes");
          assert.include(totpURI, "otpauth://totp/");
          assert.isAbove(backupCodes.length, 0);

          const secretMatch = /[?&]secret=([A-Z2-7]+)/i.exec(totpURI);
          assert.isNotNull(secretMatch);
          const totpCode = yield* Effect.promise(() => generateTotpCode(secretMatch[1]!));

          // Verify TOTP to activate twoFactorEnabled = true on the user.
          const verifyEnrollRes = yield* enterpriseFetch("/api/auth/two-factor/verify-totp", {
            method: "POST",
            headers: originHeaders({ authorization: `Bearer ${cbToken}` }),
            body: JSON.stringify({ code: totpCode }),
          });
          assert.strictEqual(verifyEnrollRes.status, 200);

          // 5. Configure enterprise workspace policy: requireSso + requireMfa for uniqueDomain.
          const adminSession = yield* createSignedInUser(server.betterAuth, "EnterpriseAdmin");
          adminUserId = adminSession.user.id;
          const ws = yield* createWorkspace({
            userId: adminSession.user.id,
            name: "Acme Enterprise",
          }).pipe(Effect.provideService(Database, server.database));
          yield* setWorkspaceAuthPolicy(ws.id, {
            requireSso: true,
            requireMfa: true,
            ssoProviderId: "acme-saml",
            ssoAllowedDomains: [uniqueDomain],
          }).pipe(Effect.provideService(Database, server.database));

          // 6. Google-only login for this enterprise domain is blocked with 403!
          const blockedGoogle = yield* enterpriseFetch("/api/auth/sign-in/social", {
            method: "POST",
            headers: originHeaders(),
            body: JSON.stringify({ provider: "google", loginHint: samlEmail }),
          });
          assert.strictEqual(blockedGoogle.status, 403);

          // 7. SAML sign-in for MFA-enabled user in MFA-required workspace does NOT issue a session
          //    until second-factor verification completes!
          const initRes3 = yield* enterpriseFetch("/api/auth/sso/saml2/sign-in", {
            method: "POST",
            headers: originHeaders(),
            body: JSON.stringify({ providerId: "acme-saml" }),
          });
          const relay3 = expectString(expectRecord(yield* readJson(initRes3)), "relayState");
          const cbMfaRes = yield* enterpriseFetch("/api/auth/sso/saml2/callback", {
            method: "POST",
            headers: originHeaders(),
            body: JSON.stringify({ RelayState: relay3, SAMLResponse: signedSaml }),
          });
          assert.strictEqual(cbMfaRes.status, 200);
          const cbMfaJson = expectRecord(yield* readJson(cbMfaRes));
          assert.strictEqual(cbMfaJson["twoFactorRedirect"], true);
          assert.isUndefined(cbMfaJson["token"]);
          const twoFactorCookie = extractCookieHeader(cbMfaRes, "better-auth.two_factor");
          assert.isNotNull(twoFactorCookie);

          // Completing backup code verification exchanges the pending 2FA cookie for a real session!
          const verifyBackupRes = yield* enterpriseFetch(
            "/api/auth/two-factor/verify-backup-code",
            {
              method: "POST",
              headers: originHeaders({ cookie: twoFactorCookie }),
              body: JSON.stringify({ code: backupCodes[0]! }),
            },
          );
          assert.strictEqual(verifyBackupRes.status, 200);
          const sessionCookie = extractCookieHeader(verifyBackupRes, "better-auth.session_token");
          assert.isNotNull(sessionCookie);

          // And the newly issued session works on /api/me!
          const meRes = yield* enterpriseFetch("/api/me", {
            method: "GET",
            headers: { cookie: sessionCookie },
          });
          assert.strictEqual(meRes.status, 200);
        } finally {
          if (createdUserId !== null) {
            yield* deleteUser(server.betterAuth, createdUserId);
          }
          if (adminUserId !== null) {
            yield* deleteUser(server.betterAuth, adminUserId);
          }
        }
      }),
    timeout,
  );
});
