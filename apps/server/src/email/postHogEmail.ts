import { Duration, Effect, Redacted } from "effect";
import { Email, type EmailMessage, EmailSendError } from "./Email.ts";
import type { PostHogEmailSetUp } from "./emailSetUp.ts";

/**
 * PostHog Transactional Email implementation of {@link Email}.
 *
 * Why direct `fetch` instead of `posthog-node`:
 * Verified against `posthog-node@6.6.0`: `new PostHog(apiKey, { secretKey })`
 * disables the client (`client_disabled`) unless a project analytics token
 * (`phc_...`) is passed as the first constructor argument, even though
 * `POST /api/messaging/send/email/` authenticates solely with
 * `Authorization: Bearer <phs_...>`. Calling the verified endpoint directly
 * via `fetch` avoids requiring an unused analytics token and avoids bundling
 * the analytics/Node SDK into the Cloudflare Worker, while speaking the exact
 * same wire format (`template_key`, `sensitive`, `tracking`, `Idempotency-Key`).
 */

const sendEmailPath = "/api/messaging/send/email/";

/** Per-request timeout for calling PostHog's transactional email API. */
const defaultRequestTimeout = Duration.seconds(10);

/** The subset of `fetch` needed here, injectable in tests. */
export type EmailFetch = (input: string, init?: RequestInit) => Promise<Response>;

interface PostHogReplyFields {
  readonly message_id?: unknown;
  readonly code?: unknown;
  readonly attr?: unknown;
}

const parseReplyFields = (text: string): PostHogReplyFields => {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed;
    }
    return {};
  } catch {
    return {};
  }
};

const stringField = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

const classifyFailure = (status: number, fields: PostHogReplyFields): EmailSendError => {
  const code = stringField(fields.code);
  const attr = stringField(fields.attr);
  if (status === 429 || code === "quota_limited" || code === "rate_limit_exceeded") {
    return new EmailSendError({ kind: "rate-limited" });
  }
  if (code === "recipient_suppressed" || code === "suppressed") {
    return new EmailSendError({ kind: "suppressed" });
  }
  if ((status === 400 || status === 422) && (code === "invalid_recipient" || attr === "to")) {
    return new EmailSendError({ kind: "invalid-recipient" });
  }
  return new EmailSendError({ kind: "unavailable" });
};

/** Builds an {@link Email} service backed by PostHog Transactional Email. */
export const makePostHogEmail = (
  setUp: PostHogEmailSetUp,
  fetchFn: EmailFetch = (input, init) => fetch(input, init),
  options: { readonly timeout?: Duration.Input } = {},
) => {
  const url = `${setUp.host}${sendEmailPath}`;
  const timeout = options.timeout ?? defaultRequestTimeout;

  const send = (message: EmailMessage): Effect.Effect<{ readonly id: string }, EmailSendError> =>
    Effect.gen(function* () {
      const payload = {
        template_key: message.templateKey,
        to: message.to,
        subject: message.subject,
        html: message.html,
        text: message.text,
        ...(setUp.from === undefined ? {} : { from: setUp.from }),
        sensitive: message.sensitive,
        // Disable both open pixels and click-tracking link rewriting so
        // sensitive links are never altered or tracked.
        tracking: { opens: false, clicks: false },
      };

      const reply = yield* Effect.tryPromise({
        try: async (signal) => {
          const response = await fetchFn(url, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${Redacted.value(setUp.secretKey)}`,
              "Content-Type": "application/json",
              Accept: "application/json",
              "Idempotency-Key": message.idempotencyKey,
            },
            body: JSON.stringify(payload),
            // A redirect could carry the secret key or sensitive body elsewhere.
            // Workers refuse `redirect: "error"`, so 3xx is handled as unavailable.
            redirect: "manual",
            signal,
          });
          if (response.status >= 300 && response.status < 400) {
            await response.body?.cancel().catch(() => {});
            return { status: response.status, text: "" };
          }
          const text = await response.text();
          return { status: response.status, text };
        },
        catch: () => new EmailSendError({ kind: "unavailable" }),
      }).pipe(
        Effect.timeoutOrElse({
          duration: timeout,
          orElse: () => Effect.fail(new EmailSendError({ kind: "unavailable" })),
        }),
        Effect.tapError(() =>
          Effect.logWarning("PostHog transactional email request failed or timed out."),
        ),
      );

      const fields = parseReplyFields(reply.text);
      if (reply.status >= 200 && reply.status < 300) {
        const id = stringField(fields.message_id);
        if (id === undefined) {
          yield* Effect.logWarning("PostHog transactional email answered without a message_id.");
          return yield* new EmailSendError({ kind: "unavailable" });
        }
        return { id };
      }

      const code = stringField(fields.code) ?? "api_error";
      yield* Effect.logWarning(
        `PostHog transactional email refused a send (HTTP ${reply.status}, ${code}).`,
      );
      return yield* classifyFailure(reply.status, fields);
    }).pipe(Effect.withSpan("PostHogEmail.send"));

  return Email.of({
    enabled: true,
    send,
  });
};
