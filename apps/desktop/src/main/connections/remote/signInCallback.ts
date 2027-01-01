import { Effect, type Scope } from "effect";
import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

/**
 * Where the browser comes back to after a sign-in: one address on this
 * computer, for one sign-in, that answers once. The page it shows is fixed, so
 * nothing from the request ever gets into it.
 */

const callbackPath = "/signed-in";

const page = (words: string) =>
  `<!doctype html><html lang="en"><meta charset="utf-8"><title>Zeke</title><p>${words}</p></html>`;

const answerWith = (response: ServerResponse, status: number, words: string) => {
  response.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    Connection: "close",
  });
  response.end(page(words));
};

const isSame = (actual: string, expected: string) => {
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.byteLength === b.byteLength && timingSafeEqual(a, b);
};

export interface SignInCallback {
  readonly redirectUrl: string;
  /** The first answer with this sign-in's own `state`. Any other request is turned away and changes nothing. */
  readonly answer: Promise<URLSearchParams>;
}

const listen = async (state: string) => {
  const { promise: answer, resolve } = Promise.withResolvers<URLSearchParams>();
  let host = "";
  let isUsed = false;

  const paramsOf = (request: IncomingMessage): URLSearchParams | undefined => {
    if (request.method !== "GET" || request.headers.host !== host) {
      return undefined;
    }
    const url = URL.parse(request.url ?? "", `http://${host}`);
    if (url === null || url.host !== host || url.pathname !== callbackPath) {
      return undefined;
    }
    const states = url.searchParams.getAll("state");
    return states.length === 1 && isSame(states[0] ?? "", state) ? url.searchParams : undefined;
  };

  const server = createServer({ requestTimeout: 10_000 }, (request, response) => {
    const params = isUsed ? undefined : paramsOf(request);
    if (params === undefined) {
      answerWith(response, 404, "This page is not part of a sign-in.");
      return;
    }
    isUsed = true;
    answerWith(response, 200, "You can go back to Zeke.");
    server.close();
    resolve(params);
  });
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", done);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    server.close();
    throw new Error("The sign-in callback has no port.");
  }
  host = `127.0.0.1:${address.port}`;
  const release = () => {
    server.close();
    if (isUsed) {
      // The page just sent may still be on its way to the browser.
      setTimeout(() => server.closeAllConnections(), 1_000).unref();
    } else {
      isUsed = true;
      server.closeAllConnections();
    }
  };
  return { release, callback: { redirectUrl: `http://${host}${callbackPath}`, answer } };
};

/** Open until its scope closes: on success, a cancel, the timeout or a quit. */
export const openSignInCallback = <E>(
  state: string,
  onFailure: () => E,
): Effect.Effect<SignInCallback, E, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.tryPromise({ try: () => listen(state), catch: onFailure }),
    ({ release }) => Effect.sync(release),
  ).pipe(Effect.map(({ callback }) => callback));
