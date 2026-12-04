import { Effect } from "effect";
import { Email, type EmailMessage, EmailSendError } from "../src/email/Email.ts";

/**
 * In-memory fake {@link Email} service for route tests. Records every send
 * and can inject provider failures (429, 5xx, suppression) per recipient or
 * globally, without ever making a real network call.
 */
export interface FakeEmail {
  readonly email: Email["Service"];
  readonly sent: Array<EmailMessage>;
  readonly failNext: {
    /** When set, every send fails with this error until cleared. */
    all: EmailSendError | undefined;
    /** Per-recipient failures (keyed by lowercase email). */
    readonly byRecipient: Map<string, EmailSendError>;
  };
}

export const makeFakeEmail = (): FakeEmail => {
  const sent: Array<EmailMessage> = [];
  const failNext: FakeEmail["failNext"] = {
    all: undefined,
    byRecipient: new Map(),
  };
  let counter = 0;

  const email = Email.of({
    enabled: true,
    send: (message) =>
      Effect.suspend(() => {
        if (failNext.all !== undefined) {
          return Effect.fail(failNext.all);
        }
        const recipientFailure = failNext.byRecipient.get(message.to.toLowerCase());
        if (recipientFailure !== undefined) {
          return Effect.fail(recipientFailure);
        }
        sent.push(message);
        counter += 1;
        return Effect.succeed({ id: `fake-email-${counter}` });
      }),
  });

  return { email, sent, failNext };
};
