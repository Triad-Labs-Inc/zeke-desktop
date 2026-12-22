import type { SessionBounds, WorkspaceAuthPolicy } from "@zeke/db";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint, createAuthMiddleware } from "better-auth/api";
import { Config, Effect, Option, Redacted } from "effect";
import { authBasePath } from "./Auth.ts";

/**
 * Enterprise OIDC & SAML 2.0 SSO configuration and per-workspace
 * authentication policy enforcement (SSO-only and MFA requirements).
 *
 * Security invariants:
 * - Never logs raw SAML assertions, OIDC tokens, MFA secrets, or user PII.
 * - Uses Web Crypto exclusively (Cloudflare Workers compatible).
 * - Keeps the `/api/auth/*` allowlist explicit: unconfigured SSO routes
 *   remain 404.
 */

const safeProviderIdPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

export interface EnterpriseOidcProviderConfig {
  readonly providerId: string;
  readonly discoveryUrl?: string;
  readonly authorizationUrl?: string;
  readonly tokenUrl?: string;
  readonly userInfoUrl?: string;
  readonly clientId: Redacted.Redacted;
  readonly clientSecret: Redacted.Redacted;
  readonly scopes?: ReadonlyArray<string>;
}

export interface EnterpriseSamlProviderConfig {
  readonly providerId: string;
  readonly entryPoint: string;
  readonly issuer: string;
  readonly idpIssuer: string;
  readonly idpCertificatePem: string;
  readonly callbackUrl?: string;
}

export interface EnterpriseSsoConfig {
  readonly oidcProviders?: ReadonlyArray<EnterpriseOidcProviderConfig>;
  readonly samlProviders?: ReadonlyArray<EnterpriseSamlProviderConfig>;
  readonly sessionBounds?: SessionBounds;
  readonly resolveWorkspacePolicy?: (input: {
    readonly userId: string | null;
    readonly email: string | null;
  }) => Promise<WorkspaceAuthPolicy>;
}

const defaultPolicy: WorkspaceAuthPolicy = {
  requireMfa: false,
  requireSso: false,
  ssoProviderIds: [],
};

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : null;

const readStringField = (
  record: Record<string, unknown> | null,
  key: string,
): string | undefined => {
  const val = record?.[key];
  return typeof val === "string" ? val : undefined;
};

const readStringArrayField = (
  record: Record<string, unknown> | null,
  key: string,
): Array<string> | undefined => {
  const val = record?.[key];
  if (!Array.isArray(val)) {
    return undefined;
  }
  const result: Array<string> = [];
  for (const item of val) {
    if (typeof item === "string") {
      result.push(item);
    }
  }
  return result;
};

const hasTwoFactorEnabled = (user: unknown): boolean => {
  const record = asRecord(user);
  return record?.["twoFactorEnabled"] === true;
};

/**
 * Builds the explicit allowlist of `/api/auth/*` paths served by this server.
 * Unused Better Auth routes (such as email/password sign-up or unconfigured
 * SSO callbacks) stay unreachable and return 404.
 */
export const buildServedAuthPaths = (config?: EnterpriseSsoConfig): ReadonlySet<string> => {
  const paths = new Set<string>(
    [
      // Session inspection and management.
      "/get-session",
      "/list-sessions",
      "/revoke-session",
      "/revoke-sessions",
      "/revoke-other-sessions",
      // Google OAuth sign-in.
      "/sign-in/social",
      "/callback/google",
      // Error & sign-out.
      "/error",
      "/sign-out",
      // Desktop app one-time token exchange.
      "/electron/token",
      // MFA (TOTP + backup codes).
      "/two-factor/enable",
      "/two-factor/disable",
      "/two-factor/get-totp-uri",
      "/two-factor/verify-totp",
      "/two-factor/generate-backup-codes",
      "/two-factor/verify-backup-code",
    ].map((path) => `${authBasePath}${path}`),
  );

  const oidcProviders = config?.oidcProviders ?? [];
  if (oidcProviders.length > 0) {
    paths.add(`${authBasePath}/sign-in/oauth2`);
    for (const provider of oidcProviders) {
      if (safeProviderIdPattern.test(provider.providerId)) {
        paths.add(`${authBasePath}/oauth2/callback/${provider.providerId}`);
      }
    }
  }

  const samlProviders = config?.samlProviders ?? [];
  if (samlProviders.length > 0) {
    paths.add(`${authBasePath}/sso/saml2/sign-in`);
    paths.add(`${authBasePath}/sso/saml2/callback`);
  }

  return paths;
};

/**
 * Converts `EnterpriseOidcProviderConfig` entries to the shape expected by
 * Better Auth's `genericOAuth` plugin.
 */
export const toGenericOAuthConfigs = (providers: ReadonlyArray<EnterpriseOidcProviderConfig>) =>
  providers
    .filter((provider) => safeProviderIdPattern.test(provider.providerId))
    .map((provider) => ({
      providerId: provider.providerId,
      ...(provider.discoveryUrl !== undefined ? { discoveryUrl: provider.discoveryUrl } : {}),
      ...(provider.authorizationUrl !== undefined
        ? { authorizationUrl: provider.authorizationUrl }
        : {}),
      ...(provider.tokenUrl !== undefined ? { tokenUrl: provider.tokenUrl } : {}),
      ...(provider.userInfoUrl !== undefined ? { userInfoUrl: provider.userInfoUrl } : {}),
      clientId: Redacted.value(provider.clientId),
      clientSecret: Redacted.value(provider.clientSecret),
      scopes: provider.scopes ? [...provider.scopes] : ["openid", "email", "profile"],
      pkce: true,
    }));

const randomHex = (bytes: number): string => {
  const buf = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
};

const base64ToBytes = (b64: string): Uint8Array => {
  const normalized = b64.replace(/\s+/g, "");
  const binary = atob(normalized);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
};

const bytesToBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
};

/**
 * Minimal ASN.1 DER reader to extract SubjectPublicKeyInfo (SPKI) from an
 * X.509 certificate PEM for Web Crypto RSA-SHA256 verification.
 */
const readDerLength = (bytes: Uint8Array, offset: number): { length: number; next: number } => {
  const first = bytes[offset];
  if (first === undefined) {
    throw new Error("Unexpected end of DER");
  }
  if ((first & 0x80) === 0) {
    return { length: first, next: offset + 1 };
  }
  const numBytes = first & 0x7f;
  let length = 0;
  for (let i = 0; i < numBytes; i += 1) {
    const b = bytes[offset + 1 + i];
    if (b === undefined) {
      throw new Error("Unexpected end of DER length");
    }
    length = (length << 8) | b;
  }
  return { length, next: offset + 1 + numBytes };
};

const readDerTlv = (bytes: Uint8Array, offset: number) => {
  const tag = bytes[offset];
  if (tag === undefined) {
    throw new Error("Unexpected end of DER TLV");
  }
  const { length, next } = readDerLength(bytes, offset + 1);
  return { tag, start: offset, valueStart: next, end: next + length };
};

/**
 * Extracts the SubjectPublicKeyInfo bytes from a PEM-encoded X.509 certificate
 * or SPKI public key.
 */
const extractSpkiFromPem = (pem: string): Uint8Array => {
  const isPublicKey = pem.includes("BEGIN PUBLIC KEY");
  const body = pem
    .replace(/-----BEGIN [A-Z0-9 ]+-----/g, "")
    .replace(/-----END [A-Z0-9 ]+-----/g, "")
    .replace(/\s+/g, "");
  const der = base64ToBytes(body);
  if (isPublicKey) {
    return der;
  }
  // X.509 Certificate ::= SEQUENCE { tbsCertificate SEQUENCE, signatureAlgorithm, signatureValue }
  const cert = readDerTlv(der, 0);
  const tbs = readDerTlv(der, cert.valueStart);
  let cursor = tbs.valueStart;
  // Optional [0] EXPLICIT version
  if (der[cursor] === 0xa0) {
    cursor = readDerTlv(der, cursor).end;
  }
  // serialNumber, signature, issuer, validity, subject (5 fields before subjectPublicKeyInfo)
  for (let i = 0; i < 5; i += 1) {
    cursor = readDerTlv(der, cursor).end;
  }
  const spki = readDerTlv(der, cursor);
  return der.slice(spki.start, spki.end);
};

const extractXmlTagText = (xml: string, localName: string): string | null => {
  const pattern = new RegExp(
    `<(?:[a-zA-Z0-9_-]+:)?${localName}\\b[^>]*>([\\s\\S]*?)<\\/(?:[a-zA-Z0-9_-]+:)?${localName}>`,
    "i",
  );
  const match = pattern.exec(xml);
  return match?.[1]?.trim() ?? null;
};

const extractXmlElement = (xml: string, localName: string): string | null => {
  const pattern = new RegExp(
    `(<(?:[a-zA-Z0-9_-]+:)?${localName}\\b[^>]*>[\\s\\S]*?<\\/(?:[a-zA-Z0-9_-]+:)?${localName}>)`,
    "i",
  );
  const match = pattern.exec(xml);
  return match?.[1] ?? null;
};

const extractXmlAttribute = (xml: string, attrName: string): string | null => {
  const pattern = new RegExp(`\\b${attrName}\\s*=\\s*"([^"]*)"`, "i");
  const match = pattern.exec(xml);
  return match?.[1] ?? null;
};

/**
 * Verifies the XML-DSig RSA-SHA256 signature on a SAML 2.0 Response using the
 * configured IdP X.509 certificate (or SPKI public key).
 */
export const verifySamlXmlSignature = async (
  xml: string,
  idpCertificatePem: string,
): Promise<boolean> => {
  const signedInfo = extractXmlElement(xml, "SignedInfo");
  const signatureValueB64 = extractXmlTagText(xml, "SignatureValue");
  if (signedInfo === null || signatureValueB64 === null) {
    return false;
  }
  try {
    const spki = extractSpkiFromPem(idpCertificatePem);
    const key = await globalThis.crypto.subtle.importKey(
      "spki",
      new Uint8Array(spki),
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const sigBytes = base64ToBytes(signatureValueB64);
    const dataBytes = new TextEncoder().encode(signedInfo);
    return await globalThis.crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      new Uint8Array(sigBytes),
      dataBytes,
    );
  } catch {
    return false;
  }
};

const extractSamlEmailAndName = (
  xml: string,
): { readonly email: string; readonly name: string } | null => {
  const nameId = extractXmlTagText(xml, "NameID");
  if (nameId === null || !nameId.includes("@")) {
    return null;
  }
  const email = nameId.trim().toLowerCase();
  const displayNameMatch =
    /Name="(?:displayName|name|http:\/\/schemas\.xmlsoap\.org\/ws\/2005\/05\/identity\/claims\/name)"[^>]*>[\s\S]*?<(?:[a-zA-Z0-9_-]+:)?AttributeValue[^>]*>([^<]+)<\//i.exec(
      xml,
    );
  const name = displayNameMatch?.[1]?.trim() || email.split("@")[0] || "User";
  return { email, name };
};

const isWithinSamlConditions = (xml: string, nowMs: number): boolean => {
  const conditions = /<(?:[a-zA-Z0-9_-]+:)?Conditions\b([^>]*)>/i.exec(xml)?.[1];
  if (conditions === undefined) {
    return true;
  }
  const skewMs = 60_000;
  const notBefore = extractXmlAttribute(conditions, "NotBefore");
  if (notBefore !== null) {
    const nbMs = Date.parse(notBefore);
    if (!Number.isFinite(nbMs) || nowMs + skewMs < nbMs) {
      return false;
    }
  }
  const notOnOrAfter = extractXmlAttribute(conditions, "NotOnOrAfter");
  if (notOnOrAfter !== null) {
    const noaMs = Date.parse(notOnOrAfter);
    if (!Number.isFinite(noaMs) || nowMs - skewMs >= noaMs) {
      return false;
    }
  }
  return true;
};

interface TwoFactorChallengeContext {
  readonly context: {
    readonly secret: string;
    readonly internalAdapter: {
      readonly createVerificationValue: (input: {
        readonly value: string;
        readonly identifier: string;
        readonly expiresAt: Date;
      }) => Promise<unknown>;
    };
    readonly createAuthCookie: (
      name: string,
      overrideAttributes?: { readonly maxAge?: number },
    ) => { readonly name: string; readonly attributes: Record<string, unknown> };
  };
  readonly setSignedCookie: (
    name: string,
    value: string,
    secret: string,
    options?: Record<string, unknown>,
  ) => Promise<string>;
}

/**
 * Issues a Better Auth `two_factor` pending challenge cookie and verification
 * rows so the client must complete `/two-factor/verify-totp` or
 * `/two-factor/verify-backup-code` before receiving an authenticated session.
 */
const issuePendingTwoFactorChallenge = async (ctx: TwoFactorChallengeContext, userId: string) => {
  const maxAge = 600;
  const identifier = `2fa-${randomHex(16)}`;
  const expiresAt = new Date(Date.now() + maxAge * 1000);
  await ctx.context.internalAdapter.createVerificationValue({
    value: userId,
    identifier,
    expiresAt,
  });
  await ctx.context.internalAdapter.createVerificationValue({
    value: "0",
    identifier: `2fa-attempts-${identifier}`,
    expiresAt,
  });
  const twoFactorCookie = ctx.context.createAuthCookie("two_factor", { maxAge });
  await ctx.setSignedCookie(
    twoFactorCookie.name,
    identifier,
    ctx.context.secret,
    twoFactorCookie.attributes,
  );
};

/**
 * Better Auth plugin providing SP-initiated SAML 2.0 SSO endpoints
 * (`/sso/saml2/sign-in` and `/sso/saml2/callback`).
 */
export const enterpriseSamlSso = (
  providers: ReadonlyArray<EnterpriseSamlProviderConfig>,
  options: {
    readonly publicOrigin: string;
    readonly resolveWorkspacePolicy?: EnterpriseSsoConfig["resolveWorkspacePolicy"];
  },
): BetterAuthPlugin => {
  const byId = new Map(providers.map((provider) => [provider.providerId, provider]));

  return {
    id: "enterprise-saml-sso",
    endpoints: {
      samlSignIn: createAuthEndpoint(
        "/sso/saml2/sign-in",
        {
          method: "POST",
        },
        async (ctx) => {
          const body = asRecord(ctx.body);
          const providerId = readStringField(body, "providerId") ?? "";
          const callbackURL = readStringField(body, "callbackURL") ?? "/";
          if (providerId.length === 0) {
            throw new APIError("BAD_REQUEST", { message: "providerId is required." });
          }
          const provider = byId.get(providerId);
          if (provider === undefined) {
            throw new APIError("NOT_FOUND", { message: "SSO provider not found." });
          }
          const relayState = `saml-${randomHex(20)}`;
          const requestId = `id_${randomHex(16)}`;
          const issueInstant = new Date().toISOString();
          const acsUrl =
            provider.callbackUrl ?? `${options.publicOrigin}${authBasePath}/sso/saml2/callback`;
          const authnRequest = [
            `<samlp:AuthnRequest xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion"`,
            ` ID="${requestId}" Version="2.0" IssueInstant="${issueInstant}"`,
            ` AssertionConsumerServiceURL="${acsUrl}" Destination="${provider.entryPoint}">`,
            `<saml:Issuer>${provider.issuer}</saml:Issuer>`,
            `</samlp:AuthnRequest>`,
          ].join("");
          await ctx.context.internalAdapter.createVerificationValue({
            identifier: relayState,
            value: JSON.stringify({
              providerId: provider.providerId,
              callbackURL,
            }),
            expiresAt: new Date(Date.now() + 10 * 60 * 1000),
          });
          const redirectUrl = new URL(provider.entryPoint);
          redirectUrl.searchParams.set(
            "SAMLRequest",
            bytesToBase64(new TextEncoder().encode(authnRequest)),
          );
          redirectUrl.searchParams.set("RelayState", relayState);
          return ctx.json({ url: redirectUrl.toString(), redirect: true, relayState });
        },
      ),

      samlCallback: createAuthEndpoint(
        "/sso/saml2/callback",
        {
          method: "POST",
        },
        async (ctx) => {
          const body = asRecord(ctx.body);
          const samlResponse = readStringField(body, "SAMLResponse") ?? "";
          const relayState = readStringField(body, "RelayState") ?? "";
          if (samlResponse.length === 0 || relayState.length === 0) {
            throw new APIError("BAD_REQUEST", {
              message: "SAMLResponse and RelayState are required.",
            });
          }
          const verification = await ctx.context.internalAdapter.findVerificationValue(relayState);
          if (verification === null || verification.expiresAt.getTime() <= Date.now()) {
            throw new APIError("BAD_REQUEST", { message: "Invalid or expired SAML state." });
          }
          await ctx.context.internalAdapter.deleteVerificationByIdentifier(relayState);
          let parsedState: Record<string, unknown> | null;
          try {
            parsedState = asRecord(JSON.parse(verification.value));
          } catch {
            throw new APIError("BAD_REQUEST", { message: "Invalid SAML state payload." });
          }
          const providerId = readStringField(parsedState, "providerId");
          const provider = providerId !== undefined ? byId.get(providerId) : undefined;
          if (provider === undefined) {
            throw new APIError("NOT_FOUND", { message: "SSO provider not found." });
          }
          let xml: string;
          try {
            xml = new TextDecoder().decode(base64ToBytes(samlResponse));
          } catch {
            throw new APIError("BAD_REQUEST", { message: "Malformed SAML response." });
          }
          const statusValid = xml.includes("urn:oasis:names:tc:SAML:2.0:status:Success");
          const issuer = extractXmlTagText(xml, "Issuer");
          if (!statusValid || issuer !== provider.idpIssuer) {
            throw new APIError("UNAUTHORIZED", { message: "SAML assertion validation failed." });
          }
          if (!isWithinSamlConditions(xml, Date.now())) {
            throw new APIError("UNAUTHORIZED", { message: "SAML assertion has expired." });
          }
          const signatureOk = await verifySamlXmlSignature(xml, provider.idpCertificatePem);
          if (!signatureOk) {
            throw new APIError("UNAUTHORIZED", { message: "SAML signature verification failed." });
          }
          const identity = extractSamlEmailAndName(xml);
          if (identity === null) {
            throw new APIError("BAD_REQUEST", { message: "SAML assertion missing email NameID." });
          }
          const existing = await ctx.context.internalAdapter.findUserByEmail(identity.email);
          const user =
            existing?.user ??
            (
              await ctx.context.internalAdapter.createOAuthUser(
                { email: identity.email, name: identity.name, emailVerified: true },
                {
                  providerId: provider.providerId,
                  accountId: identity.email,
                },
              )
            ).user;

          const policy =
            (await options.resolveWorkspacePolicy?.({
              userId: user.id,
              email: user.email,
            })) ?? defaultPolicy;
          const twoFactorEnabled = hasTwoFactorEnabled(user);
          if (policy.requireMfa || twoFactorEnabled) {
            if (!twoFactorEnabled) {
              throw new APIError("FORBIDDEN", {
                message: "Multi-factor authentication enrollment is required for your workspace.",
              });
            }
            await issuePendingTwoFactorChallenge(ctx, user.id);
            return ctx.json({ twoFactorRedirect: true, twoFactorMethods: ["totp"] });
          }

          const session = await ctx.context.internalAdapter.createSession(user.id);
          const sessionCookie = ctx.context.authCookies.sessionToken;
          await ctx.setSignedCookie(
            sessionCookie.name,
            session.token,
            ctx.context.secret,
            sessionCookie.attributes,
          );
          return ctx.json({
            token: session.token,
            user: { id: user.id, email: user.email, name: user.name },
            redirect: false,
          });
        },
      ),
    },
  };
};

/**
 * Better Auth plugin enforcing per-workspace SSO and MFA policies on OAuth
 * sign-ins (Google OAuth and enterprise OIDC) without affecting non-enterprise
 * workspaces or Electron multi-account sign-in flows.
 */
export const workspaceAuthPolicyPlugin = (options: {
  readonly resolveWorkspacePolicy?: EnterpriseSsoConfig["resolveWorkspacePolicy"];
}): BetterAuthPlugin => ({
  id: "workspace-auth-policy",
  hooks: {
    before: [
      {
        matcher: (ctx) => ctx.path === "/sign-in/social",
        handler: createAuthMiddleware(async (ctx) => {
          if (options.resolveWorkspacePolicy === undefined) {
            return;
          }
          const body = asRecord(ctx.body);
          const provider = readStringField(body, "provider");
          const loginHint = readStringField(body, "loginHint");
          if (provider !== "google" || loginHint === undefined) {
            return;
          }
          const policy = await options.resolveWorkspacePolicy({
            userId: null,
            email: loginHint,
          });
          if (policy.requireSso) {
            throw new APIError("FORBIDDEN", {
              message: "Your workspace requires enterprise SSO to sign in.",
            });
          }
        }),
      },
    ],
    after: [
      {
        matcher: (ctx) =>
          ctx.path === "/callback/google" ||
          (typeof ctx.path === "string" && ctx.path.startsWith("/oauth2/callback/")),
        handler: createAuthMiddleware(async (ctx) => {
          const newSession = ctx.context.newSession;
          if (!newSession) {
            return undefined;
          }
          const user = newSession.user;
          const policy =
            (await options.resolveWorkspacePolicy?.({
              userId: user.id,
              email: user.email,
            })) ?? defaultPolicy;

          const clearCreatedSession = async () => {
            await ctx.context.internalAdapter.deleteSession(newSession.session.token);
            ctx.context.setNewSession(null);
            const sessionCookie = ctx.context.authCookies.sessionToken;
            ctx.setCookie(sessionCookie.name, "", {
              ...sessionCookie.attributes,
              maxAge: 0,
            });
          };

          // 1. Block Google-only login when any workspace for this user/domain requires enterprise SSO.
          if (ctx.path === "/callback/google" && policy.requireSso) {
            await clearCreatedSession();
            throw new APIError("FORBIDDEN", {
              message: "Your workspace requires enterprise SSO to sign in.",
            });
          }

          // 2. Enforce MFA when required by workspace policy or enabled on the user account.
          const twoFactorEnabled = hasTwoFactorEnabled(user);
          if (policy.requireMfa || twoFactorEnabled) {
            await clearCreatedSession();
            if (!twoFactorEnabled) {
              throw new APIError("FORBIDDEN", {
                message: "Multi-factor authentication enrollment is required for your workspace.",
              });
            }
            await issuePendingTwoFactorChallenge(ctx, user.id);
            return ctx.json({ twoFactorRedirect: true, twoFactorMethods: ["totp"] });
          }

          return undefined;
        }),
      },
    ],
  },
});

const parsePositiveInt = (raw: string): number | undefined => {
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
};

/**
 * Reads optional enterprise SSO and session-bound configuration from Worker
 * environment bindings. Missing bindings default to disabled SSO and standard
 * session timeouts.
 */
export const readEnterpriseSsoConfig = Effect.gen(function* () {
  const rawIdle = yield* Config.option(Config.String("SESSION_IDLE_TIMEOUT_SECONDS"));
  const rawMax = yield* Config.option(Config.String("SESSION_MAX_LIFETIME_SECONDS"));
  const idleTimeoutSeconds = Option.isSome(rawIdle) ? parsePositiveInt(rawIdle.value) : undefined;
  const maxLifetimeSeconds = Option.isSome(rawMax) ? parsePositiveInt(rawMax.value) : undefined;

  const rawOidc = yield* Config.option(Config.Redacted("ENTERPRISE_OIDC_PROVIDERS"));
  const oidcProviders: Array<EnterpriseOidcProviderConfig> = [];
  if (Option.isSome(rawOidc)) {
    try {
      const parsed: unknown = JSON.parse(Redacted.value(rawOidc.value));
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          const item = asRecord(entry);
          const providerId = readStringField(item, "providerId");
          const clientId = readStringField(item, "clientId");
          const clientSecret = readStringField(item, "clientSecret");
          if (
            providerId !== undefined &&
            safeProviderIdPattern.test(providerId) &&
            clientId !== undefined &&
            clientSecret !== undefined
          ) {
            const discoveryUrl = readStringField(item, "discoveryUrl");
            const authorizationUrl = readStringField(item, "authorizationUrl");
            const tokenUrl = readStringField(item, "tokenUrl");
            const userInfoUrl = readStringField(item, "userInfoUrl");
            const scopes = readStringArrayField(item, "scopes");
            oidcProviders.push({
              providerId,
              ...(discoveryUrl !== undefined ? { discoveryUrl } : {}),
              ...(authorizationUrl !== undefined ? { authorizationUrl } : {}),
              ...(tokenUrl !== undefined ? { tokenUrl } : {}),
              ...(userInfoUrl !== undefined ? { userInfoUrl } : {}),
              clientId: Redacted.make(clientId),
              clientSecret: Redacted.make(clientSecret),
              ...(scopes !== undefined ? { scopes } : {}),
            });
          }
        }
      }
    } catch {
      yield* Effect.logWarning("Enterprise OIDC provider configuration could not be parsed.");
    }
  }

  const rawSaml = yield* Config.option(Config.Redacted("ENTERPRISE_SAML_PROVIDERS"));
  const samlProviders: Array<EnterpriseSamlProviderConfig> = [];
  if (Option.isSome(rawSaml)) {
    try {
      const parsed: unknown = JSON.parse(Redacted.value(rawSaml.value));
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          const item = asRecord(entry);
          const providerId = readStringField(item, "providerId");
          const entryPoint = readStringField(item, "entryPoint");
          const issuer = readStringField(item, "issuer");
          const idpIssuer = readStringField(item, "idpIssuer");
          const idpCertificatePem = readStringField(item, "idpCertificatePem");
          if (
            providerId !== undefined &&
            safeProviderIdPattern.test(providerId) &&
            entryPoint !== undefined &&
            issuer !== undefined &&
            idpIssuer !== undefined &&
            idpCertificatePem !== undefined
          ) {
            const callbackUrl = readStringField(item, "callbackUrl");
            samlProviders.push({
              providerId,
              entryPoint,
              issuer,
              idpIssuer,
              idpCertificatePem,
              ...(callbackUrl !== undefined ? { callbackUrl } : {}),
            });
          }
        }
      }
    } catch {
      yield* Effect.logWarning("Enterprise SAML provider configuration could not be parsed.");
    }
  }

  return {
    oidcProviders,
    samlProviders,
    sessionBounds: {
      ...(idleTimeoutSeconds !== undefined ? { idleTimeoutSeconds } : {}),
      ...(maxLifetimeSeconds !== undefined ? { maxLifetimeSeconds } : {}),
    },
  } satisfies EnterpriseSsoConfig;
});
