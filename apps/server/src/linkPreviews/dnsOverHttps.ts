import { Effect, Option, Schema } from "effect";
import { readAtMost } from "../files/fileBodies.ts";
import { cancelBody } from "../otherSiteFetch.ts";

/**
 * Resolving a host name before a link preview's fetch, so the address rule
 * (`isPublicIpAddress` in `@zeke/shared/linkPreviewAddresses`) can judge
 * where the name leads: through DNS over HTTPS, at one fixed public
 * resolver, Cloudflare's JSON API
 * (https://developers.cloudflare.com/1.1.1.1/encryption/dns-over-https/make-api-requests/dns-json/).
 * A Worker has no DNS lookup of its own, and Node's would differ from it.
 *
 * Both `A` and `AAAA` are asked, together. The name is refused unless
 * both answers say `NOERROR` and at least one address came back; the
 * caller refuses it unless every address is public. A `CNAME` chain is
 * followed by the resolver, which lists the addresses it ends at.
 *
 * What it does not stop: the fetch resolves the name again, and a name
 * whose answer changes between the two (DNS rebinding) could lead the
 * fetch elsewhere. Cloudflare's deployed Workers cannot reach private
 * addresses at all, so that is left to them; under `alchemy dev` a
 * developer's own computer is the exposure, accepted for development.
 *
 * Never log the name or the answer.
 */

/** The resolver's address: fixed in the code, never from a request. */
export const dnsOverHttpsUrl = "https://cloudflare-dns.com/dns-query";

/** A name that did not resolve, or the resolver could not be asked. */
export class HostUnresolved extends Schema.TaggedError<
  HostUnresolved,
  { readonly brand: unique symbol }
>()("HostUnresolved", {}) {}

/** The addresses a host name resolves to, as text. */
export type HostResolver = (host: string) => Effect.Effect<ReadonlyArray<string>, HostUnresolved>;

const DnsAnswer = Schema.Struct({
  Status: Schema.Number,
  Answer: Schema.optional(
    Schema.Array(Schema.Struct({ type: Schema.Number, data: Schema.String })),
  ),
});

const decodeDnsAnswer = Schema.decodeUnknownOption(DnsAnswer);

/** The resolver's answer in `bytes`, checked, or none for an answer that is not one. */
const answerOf = (bytes: Uint8Array) => {
  try {
    return decodeDnsAnswer(JSON.parse(new TextDecoder().decode(bytes)));
  } catch {
    return Option.none();
  }
};

/** The record types asked: IPv4 and IPv6 addresses. */
const addressTypes = { A: 1, AAAA: 28 } as const;

/** The largest answer read: a name's addresses fit far under it. */
const answerMaxBytes = 64 * 1024;

/** A resolver over `fetch`, asking {@link dnsOverHttpsUrl}. */
export const dnsOverHttpsResolver =
  (fetch: typeof globalThis.fetch): HostResolver =>
  (host) =>
    Effect.forEach(
      ["A", "AAAA"] as const,
      (type) =>
        Effect.tryPromise({
          try: (signal) => {
            const query = new URLSearchParams({ name: host, type });
            return fetch(`${dnsOverHttpsUrl}?${query.toString()}`, {
              method: "GET",
              headers: { accept: "application/dns-json" },
              credentials: "omit",
              redirect: "manual",
              signal,
            });
          },
          catch: () => new HostUnresolved(),
        }).pipe(
          // The answer is read up to its bound, never whole.
          Effect.flatMap((response) =>
            response.status !== 200 || response.body === null
              ? cancelBody(response).pipe(Effect.as(undefined))
              : readAtMost(response.body, answerMaxBytes).pipe(
                  Effect.map((read) => (Option.isNone(read) ? undefined : answerOf(read.value))),
                ),
          ),
          Effect.flatMap((answer) => {
            if (answer === undefined || Option.isNone(answer) || answer.value.Status !== 0) {
              return Effect.fail(new HostUnresolved());
            }
            return Effect.succeed(
              (answer.value.Answer ?? []).flatMap((record) =>
                record.type === addressTypes[type] ? [record.data] : [],
              ),
            );
          }),
        ),
      { concurrency: 2 },
    ).pipe(
      Effect.flatMap((answers) => {
        const addresses = answers.flat();
        return addresses.length === 0
          ? Effect.fail(new HostUnresolved())
          : Effect.succeed(addresses);
      }),
    );
