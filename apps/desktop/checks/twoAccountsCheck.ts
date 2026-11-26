/**
 * THROWAWAY first-days check (check 10: two accounts at once), not product
 * code. Delete it with the rest of `checks/`.
 *
 * Proves, against a running `pnpm alchemy dev`, that the desktop's account
 * store and server calls keep two users signed in at the same time:
 *
 * 1. Two new users each get a real session (email stand-in, no browser).
 * 2. Both tokens are saved in `AccountStore` (a real file; a test cipher
 *    stands in for `safeStorage`).
 * 3. "Who am I" for each account sends only that account's token and gets
 *    that account's user back.
 * 4. Signing one account out ends its session on the server and removes it;
 *    the other account still answers as itself.
 *
 * Run from the repository root:
 *
 *   node apps/desktop/checks/twoAccountsCheck.ts [serverUrl]
 */
import { Effect } from "effect";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { makeAccountStore } from "../src/main/accounts/AccountStore.ts";
import { makeServerAuth } from "../src/main/accounts/serverAuth.ts";
import { freshEmail, preview, signUp } from "./emailStandIn.ts";
import { makeTestAccountStoreIo } from "./testCipher.ts";

const serverUrl = process.argv[2] ?? "http://localhost:1337";

const log = (line: string) => console.log(`[${new Date().toISOString()}] ${line}`);

let failures = 0;
const expect = (passed: boolean, description: string) => {
  if (!passed) failures += 1;
  log(`${passed ? "PASS" : "FAIL"} ${description}`);
};

const program = Effect.gen(function* () {
  const directory = yield* Effect.promise(() => mkdtemp(path.join(tmpdir(), "zeke-accounts-")));
  const accountsFile = path.join(directory, "accounts.json");
  const store = yield* makeAccountStore(makeTestAccountStoreIo(accountsFile));
  const serverAuth = makeServerAuth(serverUrl);
  log(`server ${serverUrl}, accounts file ${accountsFile}`);

  const users = [
    { email: freshEmail("ada"), name: "Ada (first-days check)" },
    { email: freshEmail("grace"), name: "Grace (first-days check)" },
  ];
  for (const user of users) {
    const token = yield* Effect.promise(() => signUp(serverUrl, user.email, user.name));
    const session = yield* serverAuth.getSession(token);
    if (session === null) throw new Error(`no session for ${user.email}`);
    const saved = yield* store.save(session.user, token);
    log(`signed in ${saved.account.email} as ${saved.account.userId}, token ${preview(token)}`);
  }

  const accounts = yield* store.list;
  expect(
    accounts.length === 2,
    `the store holds 2 accounts: ${accounts.map((a) => a.email).join(", ")}`,
  );

  for (const account of accounts) {
    const token = yield* store.getToken(account.userId);
    const session = yield* serverAuth.getSession(token);
    expect(
      session?.user.id === account.userId && session.user.email === account.email,
      `who am I for ${account.email}: server says ${session?.user.email ?? "no session"}`,
    );
  }

  const [first, second] = accounts;
  if (first === undefined || second === undefined) throw new Error("missing account");
  const firstToken = yield* store.getToken(first.userId);

  log(`signing out ${first.email} only`);
  yield* serverAuth.signOut(firstToken);
  yield* store.remove(first.userId);

  const remaining = yield* store.list;
  expect(
    remaining.length === 1 && remaining[0]?.userId === second.userId,
    `the store now holds only ${remaining.map((a) => a.email).join(", ")}`,
  );
  const revoked = yield* serverAuth.getSession(firstToken);
  expect(revoked === null, `the signed-out token now gets: ${JSON.stringify(revoked)}`);
  const stillValid = yield* serverAuth.getSession(yield* store.getToken(second.userId));
  expect(
    stillValid?.user.email === second.email,
    `who am I for ${second.email} after the other sign-out: ${stillValid?.user.email ?? "no session"}`,
  );
});

await Effect.runPromise(program);
log(failures === 0 ? "RESULT: two accounts at once work" : `RESULT: ${failures} check(s) failed`);
process.exitCode = failures === 0 ? 0 : 1;
