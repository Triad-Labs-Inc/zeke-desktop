/**
 * The rule for a Zeke server's address, shared by the server (its public
 * address, `ZEKE_PUBLIC_URL`) and the desktop app (the server a development
 * run talks to, `ZEKE_SERVER_URL`), so both accept exactly the same values.
 *
 * This file imports nothing, so the desktop main process can use it without
 * pulling in the server.
 */

/**
 * The local Worker's origin. `alchemy dev` serves it on port 1337, and it is
 * the address registered with Google.
 */
export const localServerOrigin = "http://localhost:1337";

/**
 * The production server's origin: the `prod` stage of the Alchemy Stack, and
 * the server an installed desktop app talks to. The only place the address
 * is written in code; the Stack derives the hostname it serves from it (see
 * `docs/operations/production-deploy.md`).
 */
export const productionServerOrigin = "https://work.zeke.so";

/**
 * What is wrong with `value` as a server origin, as a sentence for the
 * person who set `settingName`, or `undefined` when it is fine.
 *
 * Only an origin is accepted: `https://<host>[:port]`, or `http://` for
 * `localhost` and `127.0.0.1` only, with no path, query, fragment or
 * credentials. Better Auth sets `Secure` cookies exactly when the origin is
 * https, and a browser drops those over plain http, so plain http works only
 * on this machine.
 */
export const serverOriginProblem = (settingName: string, value: string): string | undefined => {
  const advice = `${settingName} must be an origin like https://example.trycloudflare.com or ${localServerOrigin}`;
  if (!URL.canParse(value)) {
    return `${advice}, not an address that cannot be read.`;
  }
  const url = new URL(value);
  const isLocalHost = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocalHost)) {
    return `${advice}: https, or http only for localhost.`;
  }
  if (url.username !== "" || url.password !== "") {
    return `${advice}, without a user name or password.`;
  }
  // `URL` turns `https://host` into `https://host/`, so the origin is the
  // value exactly when it has no path, query or fragment at all.
  if (url.origin !== value) {
    return `${advice}, without a path, query, fragment or trailing slash.`;
  }
  return undefined;
};
