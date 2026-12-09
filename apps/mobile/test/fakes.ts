import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { base64UrlEncode } from "../src/lib/base64url.ts";
import type { SecureStorage } from "../src/lib/authStore.ts";
import type { SqliteDriver } from "../src/lib/cacheDb.ts";
import type { CryptoProvider } from "../src/lib/pkce.ts";

/** Node's randomness and SHA-256, as `expo-crypto` gives them on the phone. */
export const nodeCrypto: CryptoProvider = {
  randomBytes: (length) => Uint8Array.from(randomBytes(length)),
  sha256: (bytes) => Promise.resolve(Uint8Array.from(createHash("sha256").update(bytes).digest())),
};

/** The Keychain as a `Map`, which the test can look into. */
export const memoryStorage = (): SecureStorage & { readonly items: Map<string, string> } => {
  const items = new Map<string, string>();
  return {
    items,
    getItem: (key) => Promise.resolve(items.get(key) ?? null),
    setItem: (key, value) => {
      items.set(key, value);
      return Promise.resolve();
    },
    deleteItem: (key) => {
      items.delete(key);
      return Promise.resolve();
    },
  };
};

/** A real SQLite database in memory, through Node's `node:sqlite`. */
export const nodeSqliteDriver = (database = new DatabaseSync(":memory:")): SqliteDriver => ({
  exec: (sql) => {
    database.exec(sql);
    return Promise.resolve();
  },
  run: (sql, params = []) => {
    const result = database.prepare(sql).run(...params);
    return Promise.resolve({ changes: Number(result.changes) });
  },
  all: (sql, params = []) => Promise.resolve(database.prepare(sql).all(...params)),
  close: () => {
    database.close();
    return Promise.resolve();
  },
});

/** A sign-in code as the server's sign-in page hands it over. */
export const signInCodeFor = (identifier: string, state: string) =>
  base64UrlEncode(new TextEncoder().encode(JSON.stringify({ identifier, state })));

export interface RecordedRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: string | undefined;
}

export type FakeRoute = (request: RecordedRequest) => Response | Promise<Response>;

/**
 * A `fetch` that answers from `route` and keeps every request. A route that
 * throws is a network failure, as `fetch` rejects then.
 */
export const fakeFetch = (route: FakeRoute) => {
  const requests: Array<RecordedRequest> = [];
  const fetch = async (input: string, init: RequestInit): Promise<Response> => {
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const request: RecordedRequest = {
      url: input,
      method: init.method ?? "GET",
      headers,
      body: typeof init.body === "string" ? init.body : undefined,
    };
    requests.push(request);
    return route(request);
  };
  return { fetch, requests };
};

export const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export const noWait = () => Promise.resolve();

export const ada = { id: "adaUser01", name: "Ada", email: "ada@acme.example" };
export const bram = { id: "bramUser02", name: "Bram", email: "bram@acme.example" };

export const acmeWorkspace = {
  _tag: "Workspace",
  id: "0b6f8f9e-3c1d-4d5e-9a7b-1c2d3e4f5a6b",
  name: "Acme",
  role: "owner",
} as const;

export const designWorkspace = {
  _tag: "Workspace",
  id: "1c7a9b0f-4d2e-4e6f-8b8c-2d3e4f5a6b7c",
  name: "Acme Design",
  role: "member",
} as const;
