import { cleanAppName } from "./appIdentity.ts";
import { returnAddressesMaxCount, returnAddressKind } from "./returnAddresses.ts";

/**
 * What is kept of what an app says about itself, whether it registers or
 * publishes a document: a name and where to send people back. Everything
 * else it can say (pictures, links, contacts, keys, scopes) is dropped, so
 * nothing unbounded or unchecked reaches the database or a page.
 *
 * Every app is a public client: it keeps no secret and proves itself with
 * PKCE. One that asked for a secret is told so in the answer, as RFC 7591
 * allows.
 */
export interface ClientMetadata {
  readonly client_name?: string;
  readonly redirect_uris: ReadonlyArray<string>;
  readonly grant_types: ReadonlyArray<string>;
  readonly response_types: ReadonlyArray<string>;
  readonly token_endpoint_auth_method: "none";
  readonly application_type: "native" | "web";
}

/** Why it was refused, in OAuth's words (RFC 7591). */
export interface ClientMetadataRefused {
  readonly error: "invalid_redirect_uri" | "invalid_client_metadata";
  readonly error_description: string;
}

/** The metadata of an app named `name` that returns to `redirectUris`, both already checked. */
export const clientMetadata = (
  name: string | undefined,
  redirectUris: ReadonlyArray<string>,
): ClientMetadata => ({
  ...(name === undefined ? {} : { client_name: name }),
  redirect_uris: redirectUris,
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
  // Worked out here, never the app's own word: `native` is what lets the
  // port of an address on the person's computer change.
  application_type: redirectUris.every((uri) => returnAddressKind(uri) === "web")
    ? "web"
    : "native",
});

/** What is kept of `said`, or why the app is refused. */
export const readClientMetadata = (said: unknown): ClientMetadata | ClientMetadataRefused => {
  if (typeof said !== "object" || said === null || Array.isArray(said)) {
    return {
      error: "invalid_client_metadata",
      error_description: "The app's details must be a JSON object.",
    };
  }
  const grants: unknown = Reflect.get(said, "grant_types");
  if (Array.isArray(grants) && grants.length > 0 && !grants.includes("authorization_code")) {
    return {
      error: "invalid_client_metadata",
      error_description: "Only the authorization_code grant is available.",
    };
  }
  const addresses: unknown = Reflect.get(said, "redirect_uris");
  if (
    !Array.isArray(addresses) ||
    addresses.length === 0 ||
    addresses.length > returnAddressesMaxCount ||
    !addresses.every(
      (address): address is string =>
        typeof address === "string" && returnAddressKind(address) !== undefined,
    )
  ) {
    return {
      error: "invalid_redirect_uri",
      error_description: `Give 1 to ${returnAddressesMaxCount} redirect URIs: https, http on localhost, 127.0.0.1 or [::1], or an app's own scheme.`,
    };
  }
  return clientMetadata(cleanAppName(Reflect.get(said, "client_name")), [...new Set(addresses)]);
};
