import { refusalStatuses, WorkspaceActionNotAllowed } from "@zeke/shared";
import { Option, Schema } from "effect";

/**
 * What `ServerApi.ts` reads of the body of our server's refusals. Our
 * server answers every refusal with the failure's tag in a JSON body
 * (`routeFailures` in the server's `jsonRoutes.ts`). Only the tag is
 * read, and a `WorkspaceActionNotAllowed`'s sentence (`refusalSentence`):
 * the window has its own sentences for the rest.
 */

const RefusalBody = Schema.Struct({ _tag: Schema.String });

/** The tag of a refusal's body, if it has one. */
export const refusalTagOf = (body: unknown) =>
  Option.getOrUndefined(
    Option.map(Schema.decodeUnknownOption(RefusalBody)(body), ({ _tag: tag }) => tag),
  );

/** Whether `status` is one our server refuses with, so its body is read. */
export const isRefusalStatus = (status: number) =>
  Object.values<number>(refusalStatuses).includes(status);

/**
 * The sentence our server sent with a `WorkspaceActionNotAllowed`, when it
 * sent one: the conversation rules say why in plain words for people ("A
 * conversation holds at most 9 people."), which the window shows as it is.
 * `undefined` for a refusal without one; the caller then uses its own.
 *
 * The refusals `ServerApi.ts` makes carry the server's sentence in
 * `message` only when they read one from the answer ({@link withSentence}),
 * and an empty `message` otherwise, which no answer of our server has.
 */
export const refusalSentence = (failure: WorkspaceActionNotAllowed) =>
  failure.message === "" ? undefined : failure.message;

/** The longest refusal sentence kept; a longer one is not our server's, and is dropped. */
const refusalSentenceMaxLength = 300;

const RefusalMessageBody = Schema.Struct({
  message: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(refusalSentenceMaxLength)),
});

/**
 * `refusal`, with the sentence of its body when it is the
 * `WorkspaceActionNotAllowed` our server sent with one (see
 * {@link refusalSentence}).
 */
export const withSentence = <Failure>(refusal: Failure, body: unknown) => {
  if (!(refusal instanceof WorkspaceActionNotAllowed)) {
    return refusal;
  }
  const sentence = Schema.decodeUnknownOption(RefusalMessageBody)(body);
  return Option.isSome(sentence)
    ? new WorkspaceActionNotAllowed({ message: sentence.value.message })
    : refusal;
};
