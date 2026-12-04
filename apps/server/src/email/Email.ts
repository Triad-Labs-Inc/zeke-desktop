import { Context, Effect, Schema } from "effect";

/**
 * Provider-agnostic transactional email service. Every server feature that
 * sends email asks this service and names no vendor; `Server.ts` chooses the
 * PostHog implementation (`postHogEmail.ts`) when configured, or
 * {@link Email.disabled} when not, and tests provide an in-memory fake.
 */

/** Coarse category of a failed email send so callers can decide what to show. */
export const EmailSendErrorKind = Schema.Literals([
  "rate-limited",
  "suppressed",
  "invalid-recipient",
  "unavailable",
]);

export type EmailSendErrorKind = typeof EmailSendErrorKind.Type;

/** Sending one transactional email failed at the provider or over the network. */
export class EmailSendError extends Schema.TaggedError<
  EmailSendError,
  { readonly brand: unique symbol }
>()("EmailSendError", {
  kind: EmailSendErrorKind,
}) {}

/** One code-rendered transactional email message. */
export interface EmailMessage {
  /** Stable identifier grouping metrics and logs at the provider (e.g. `"workspace-invite"`). */
  readonly templateKey: string;
  /** Single recipient email address. */
  readonly to: string;
  readonly subject: string;
  readonly html: string;
  readonly text: string;
  /**
   * Deterministic key derived from our own DB row (never random or timestamp),
   * so retries never queue a second email.
   */
  readonly idempotencyKey: string;
  /**
   * When `true`, the provider must not store the body or subject and must not
   * rewrite links through click tracking (required for one-time invite links).
   */
  readonly sensitive: boolean;
}

export class Email extends Context.Service<
  Email,
  {
    /** Whether the server has email sending configured and ready. */
    readonly enabled: boolean;
    /** Queues one transactional email for delivery. */
    readonly send: (
      message: EmailMessage,
    ) => Effect.Effect<{ readonly id: string }, EmailSendError>;
  }
>()("@zeke/server/Email") {
  /** Used when email secrets are unset or on stages without a database. */
  static readonly disabled = Email.of({
    enabled: false,
    send: () => Effect.fail(new EmailSendError({ kind: "unavailable" })),
  });
}
