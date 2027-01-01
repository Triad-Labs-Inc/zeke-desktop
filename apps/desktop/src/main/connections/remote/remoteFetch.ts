import { Buffer } from "node:buffer";
import { Agent as HttpAgent, type IncomingMessage, request as httpRequest } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import { pipeline, Readable, Transform } from "node:stream";
import {
  type AddressRules,
  allowedAddressesOf,
  checkedUrl,
  RemoteRequestError,
} from "./remoteAddress.ts";

/**
 * `fetch` for apps' servers, on `node:https`. The global `fetch` looks a name up
 * again after we have checked it, and does not say whether a request had left
 * when it failed. Here the connection goes to the very address that was
 * checked, and `RequestProgress` tells the two failures apart.
 *
 * It never follows a redirect: it answers with it, and every next step comes
 * back through here.
 */

export interface RequestProgress {
  /** From the moment the request could reach the app, until something proves that it did nothing. */
  mayHaveRun: boolean;
  isTooLarge: boolean;
  /** Asked once connected, in the step in which the request goes out. After a no it does not. */
  readonly mayLeave?: (() => boolean) | undefined;
}

export const newProgress = (mayLeave?: () => boolean): RequestProgress => ({
  mayHaveRun: false,
  isTooLarge: false,
  mayLeave,
});

export type RemoteFetch = (
  url: string | URL,
  init?: RequestInit,
  progress?: RequestProgress,
) => Promise<Response>;

export interface RemoteFetcher {
  readonly fetch: RemoteFetch;
  readonly rules: AddressRules;
  readonly close: () => void;
}

const connectTimeoutMs = 15_000;
/** Below the 5 seconds many servers keep an idle connection, so a call rarely meets one just closed. */
const idleConnectionMs = 4_000;

const textOf = (body: RequestInit["body"]): string | undefined => {
  if (body === undefined || body === null) {
    return undefined;
  }
  if (typeof body === "string" || body instanceof URLSearchParams) {
    return String(body);
  }
  throw new RemoteRequestError("unreadable");
};

const problemOf = (error: unknown, signal: AbortSignal | null | undefined): RemoteRequestError =>
  error instanceof RemoteRequestError
    ? error
    : new RemoteRequestError(signal?.aborted === true ? "stopped" : "unreachable");

const limited = (
  message: IncomingMessage,
  maxBytes: number,
  progress: RequestProgress,
  signal: AbortSignal | null | undefined,
): ReadableStream<Uint8Array> => {
  let received = 0;
  const limiter = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      received += chunk.byteLength;
      if (received > maxBytes) {
        progress.isTooLarge = true;
        done(new RemoteRequestError("too_large"));
        return;
      }
      done(null, chunk);
    },
    destroy(error, done) {
      done(error === null ? null : problemOf(error, signal));
    },
  });
  pipeline(message, limiter, () => {});
  return Readable.toWeb(limiter) as ReadableStream<Uint8Array>;
};

const responseOf = (
  message: IncomingMessage,
  maxBytes: number,
  progress: RequestProgress,
  signal: AbortSignal | null | undefined,
): Response => {
  const status = message.statusCode ?? 0;
  const headers = new Headers();
  for (const [name, values] of Object.entries(message.headersDistinct)) {
    for (const value of values ?? []) {
      headers.append(name, value);
    }
  }
  const encoding = (headers.get("content-encoding") ?? "identity").trim().toLowerCase();
  if (status >= 200 && status < 300 && encoding !== "identity") {
    throw new RemoteRequestError("unreadable");
  }
  const init = { status, statusText: message.statusMessage ?? "", headers };
  if (status === 204 || status === 205 || status === 304) {
    message.resume();
    return new Response(null, init);
  }
  return new Response(limited(message, maxBytes, progress, signal), init);
};

export const makeRemoteFetcher = (rules: AddressRules, maxBytes: number): RemoteFetcher => {
  const agentOptions = { keepAlive: true, timeout: idleConnectionMs };
  const httpAgent = new HttpAgent(agentOptions);
  const httpsAgent = new HttpsAgent(agentOptions);

  const lookup: LookupFunction = (hostname, options, callback) => {
    allowedAddressesOf(hostname, rules).then(
      (addresses) => {
        const [first] = addresses;
        if (options.all === true) {
          callback(null, [...addresses]);
        } else if (first !== undefined) {
          callback(null, first.address, first.family);
        }
      },
      (error: unknown) => callback(problemOf(error, undefined), ""),
    );
  };

  const fetch: RemoteFetch = async (address, init = {}, progress = newProgress()) => {
    const url = checkedUrl(address, rules);
    const { signal } = init;
    if (signal?.aborted === true) {
      throw new RemoteRequestError("stopped");
    }
    const body = textOf(init.body);
    const headers = new Headers(init.headers);
    headers.set("accept-encoding", "identity");
    headers.set("user-agent", "Zeke");
    if (body !== undefined) {
      headers.set("content-length", String(Buffer.byteLength(body)));
    }
    if (init.body instanceof URLSearchParams) {
      headers.set("content-type", "application/x-www-form-urlencoded");
    }

    return new Promise<Response>((resolve, reject) => {
      const isSecure = url.protocol === "https:";
      const request = (isSecure ? httpsRequest : httpRequest)(url, {
        method: init.method ?? "GET",
        headers: Object.fromEntries(headers),
        agent: isSecure ? httpsAgent : httpAgent,
        lookup,
        ...(signal === undefined || signal === null ? {} : { signal }),
      });
      const connecting = setTimeout(
        () => request.destroy(new RemoteRequestError("unreachable")),
        connectTimeoutMs,
      );
      const connected = () => {
        clearTimeout(connecting);
        if (progress.mayLeave?.() === false) {
          request.destroy(new RemoteRequestError("stopped"));
          return;
        }
        progress.mayHaveRun = true;
        request.end(body);
      };
      request.once("socket", (socket) => {
        if (socket.connecting) {
          socket.once(isSecure ? "secureConnect" : "connect", connected);
        } else {
          connected();
        }
      });
      request.once("close", () => clearTimeout(connecting));
      // Not `once`: ending a request can report a second error, which nobody would hear.
      request.on("error", (error) => reject(problemOf(error, signal)));
      request.once("response", (message) => {
        try {
          resolve(responseOf(message, maxBytes, progress, signal));
        } catch {
          message.destroy();
          reject(new RemoteRequestError("unreadable"));
        }
      });
    });
  };

  return {
    fetch,
    rules,
    close: () => {
      httpAgent.destroy();
      httpsAgent.destroy();
    },
  };
};
