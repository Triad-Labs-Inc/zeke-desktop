import { assert, describe, it } from "@effect/vitest";
import type { AccountStatus, WorkspaceView } from "@zeke/shared";
import {
  finishLoad,
  followAccounts,
  listsForView,
  noLists,
  putWorkspace,
  refuseSession,
  selectedWorkspace,
  startLoads,
  type WorkspaceLists,
} from "../src/main/workspaces/workspaceLists.ts";

const engine = { id: "w-engine", name: "Analytical Engine", role: "owner" } as const;
const notes = { id: "w-notes", name: "Notes", role: "member" } as const;
const compilers = { id: "w-compilers", name: "Compilers", role: "member" } as const;

const account = (id: string, status: AccountStatus) => ({ id, status });

/** Ada signed in with `token`, and her first load answered with `workspaces`. */
const adaLoaded = (token = "ada-token", workspaces: ReadonlyArray<WorkspaceView> = [engine]) => {
  const [started, lists] = followAccounts(
    noLists,
    [account("ada", "signed-in")],
    [{ accountId: "ada", token }],
  );
  const load = started[0]?.load ?? -1;
  return finishLoad(lists, "ada", load, { kind: "loaded", workspaces });
};

const statusOf = (lists: WorkspaceLists, accountId: string) =>
  lists.byAccount.get(accountId)?.status;

describe("followAccounts", () => {
  it("starts one load per signed-in account, with that account's own token", () => {
    const [started, lists] = followAccounts(
      noLists,
      [account("ada", "signed-in"), account("grace", "signed-in")],
      [
        { accountId: "ada", token: "ada-token" },
        { accountId: "grace", token: "grace-token" },
      ],
    );
    assert.deepStrictEqual(
      started.map(({ accountId, token }) => [accountId, token]),
      [
        ["ada", "ada-token"],
        ["grace", "grace-token"],
      ],
    );
    assert.deepStrictEqual(listsForView(lists), [
      { accountId: "ada", status: "loading", workspaces: [] },
      { accountId: "grace", status: "loading", workspaces: [] },
    ]);
  });

  it("starts nothing for an account that is checking or unreachable, and leaves out signed-out ones", () => {
    const [started, lists] = followAccounts(
      noLists,
      [account("ada", "checking"), account("grace", "unreachable"), account("alan", "signed-out")],
      [],
    );
    assert.deepStrictEqual(started, []);
    assert.deepStrictEqual(listsForView(lists), [
      { accountId: "ada", status: "loading", workspaces: [] },
      { accountId: "grace", status: "unconfirmed", workspaces: [] },
    ]);
  });

  it("does not load again for the same session, but does for a new token", () => {
    const lists = adaLoaded();
    const [again] = followAccounts(
      lists,
      [account("ada", "signed-in")],
      [{ accountId: "ada", token: "ada-token" }],
    );
    assert.deepStrictEqual(again, []);
    const [newToken, next] = followAccounts(
      lists,
      [account("ada", "signed-in")],
      [{ accountId: "ada", token: "ada-token-2" }],
    );
    assert.strictEqual(newToken[0]?.token, "ada-token-2");
    // The list is the same person's, so it stays while the new load runs.
    assert.deepStrictEqual(next.byAccount.get("ada")?.workspaces, [engine]);
    assert.strictEqual(statusOf(next, "ada"), "loaded");
  });

  it("keeps the list of an account that is merely checking, and loads again once it is signed in", () => {
    const [none, checking] = followAccounts(adaLoaded(), [account("ada", "checking")], []);
    assert.deepStrictEqual(none, []);
    // The window sees the list, but not as one it can act on.
    assert.deepStrictEqual(listsForView(checking), [
      { accountId: "ada", status: "unconfirmed", workspaces: [engine] },
    ]);
    const unreachable = followAccounts(checking, [account("ada", "unreachable")], [])[1];
    assert.strictEqual(listsForView(unreachable)[0]?.status, "unconfirmed");
    const [started, back] = followAccounts(
      unreachable,
      [account("ada", "signed-in")],
      [{ accountId: "ada", token: "ada-token" }],
    );
    assert.strictEqual(started.length, 1);
    // Signed in again: the last load's status, while the new load runs.
    assert.strictEqual(listsForView(back)[0]?.status, "loaded");
  });

  it("drops the list of a signed-out or removed account", () => {
    const lists = adaLoaded();
    assert.deepStrictEqual(
      listsForView(followAccounts(lists, [account("ada", "signed-out")], [])[1]),
      [],
    );
    assert.deepStrictEqual(listsForView(followAccounts(lists, [], [])[1]), []);
  });
});

describe("Late answers", () => {
  it("count only for the latest load", () => {
    const [first, lists] = followAccounts(
      noLists,
      [account("ada", "signed-in")],
      [{ accountId: "ada", token: "ada-token" }],
    );
    const [second, reloading] = startLoads(lists, [{ accountId: "ada", token: "ada-token" }]);
    const firstLoad = first[0]?.load ?? -1;
    const secondLoad = second[0]?.load ?? -1;
    const late = finishLoad(reloading, "ada", firstLoad, { kind: "loaded", workspaces: [notes] });
    assert.strictEqual(late, reloading);
    const latest = finishLoad(reloading, "ada", secondLoad, {
      kind: "loaded",
      workspaces: [engine],
    });
    assert.deepStrictEqual(latest.byAccount.get("ada")?.workspaces, [engine]);
  });

  it("change nothing once the account signed out, left signed-in, or got a new token", () => {
    const [started, lists] = followAccounts(
      noLists,
      [account("ada", "signed-in")],
      [{ accountId: "ada", token: "ada-token" }],
    );
    const load = started[0]?.load ?? -1;
    const answer = { kind: "loaded", workspaces: [engine] } as const;

    const signedOut = followAccounts(lists, [account("ada", "signed-out")], [])[1];
    assert.strictEqual(finishLoad(signedOut, "ada", load, answer), signedOut);

    const checking = followAccounts(lists, [account("ada", "checking")], [])[1];
    assert.strictEqual(finishLoad(checking, "ada", load, answer), checking);

    const replaced = followAccounts(
      lists,
      [account("ada", "signed-in")],
      [{ accountId: "ada", token: "ada-token-2" }],
    )[1];
    assert.strictEqual(finishLoad(replaced, "ada", load, answer), replaced);
  });
});

describe("A failed load", () => {
  it("keeps the list and only marks it unreachable", () => {
    const [started, reloading] = startLoads(adaLoaded(), [
      { accountId: "ada", token: "ada-token" },
    ]);
    const failed = finishLoad(reloading, "ada", started[0]?.load ?? -1, { kind: "failed" });
    assert.deepStrictEqual(listsForView(failed), [
      { accountId: "ada", status: "unreachable", workspaces: [engine] },
    ]);
  });

  it("after a 401, is not loaded again by itself for the same token", () => {
    const [started, reloading] = startLoads(adaLoaded(), [
      { accountId: "ada", token: "ada-token" },
    ]);
    const refused = finishLoad(reloading, "ada", started[0]?.load ?? -1, { kind: "refused" });
    assert.strictEqual(statusOf(refused, "ada"), "unreachable");
    // Accounts checks the account, which then comes back signed in.
    const checking = followAccounts(refused, [account("ada", "checking")], [])[1];
    const [none, back] = followAccounts(
      checking,
      [account("ada", "signed-in")],
      [{ accountId: "ada", token: "ada-token" }],
    );
    assert.deepStrictEqual(none, []);
    assert.deepStrictEqual(back.byAccount.get("ada")?.workspaces, [engine]);
    // A new sign-in, or Try again, does load.
    const [newToken] = followAccounts(
      back,
      [account("ada", "signed-in")],
      [{ accountId: "ada", token: "ada-token-2" }],
    );
    assert.strictEqual(newToken.length, 1);
    assert.strictEqual(startLoads(back, [{ accountId: "ada", token: "ada-token" }])[0].length, 1);
  });

  it("startLoads skips a session whose token the list no longer follows", () => {
    const lists = adaLoaded();
    assert.deepStrictEqual(startLoads(lists, [{ accountId: "ada", token: "old-token" }]), [
      [],
      lists,
    ]);
    const checking = followAccounts(lists, [account("ada", "checking")], [])[1];
    assert.deepStrictEqual(startLoads(checking, [{ accountId: "ada", token: "ada-token" }]), [
      [],
      checking,
    ]);
    const signedOut = followAccounts(lists, [], [])[1];
    assert.deepStrictEqual(startLoads(signedOut, [{ accountId: "ada", token: "ada-token" }]), [
      [],
      signedOut,
    ]);
  });

  it("refuseSession ignores a token the account no longer follows", () => {
    const lists = adaLoaded();
    assert.strictEqual(refuseSession(lists, "ada", "old-token"), lists);
    assert.strictEqual(statusOf(refuseSession(lists, "ada", "ada-token"), "ada"), "unreachable");
  });
});

describe("putWorkspace", () => {
  const ada = { accountId: "ada", token: "ada-token" };

  it("replaces a renamed workspace in place and adds a created one at the end", () => {
    const lists = adaLoaded("ada-token", [engine, notes]);
    const [result, renamed] = putWorkspace(lists, ada, { ...engine, name: "Difference Engine" });
    assert.deepStrictEqual(result, { applied: true, started: [] });
    assert.deepStrictEqual(
      renamed.byAccount.get("ada")?.workspaces.map((workspace) => workspace.name),
      ["Difference Engine", "Notes"],
    );
    const created = putWorkspace(lists, ada, compilers)[1];
    assert.deepStrictEqual(
      created.byAccount.get("ada")?.workspaces.map((workspace) => workspace.id),
      [engine.id, notes.id, compilers.id],
    );
  });

  it("replaces a load still out, which may have been answered before the change", () => {
    const [first, loading] = followAccounts(
      noLists,
      [account("ada", "signed-in")],
      [{ accountId: "ada", token: "ada-token" }],
    );
    const [{ started }, next] = putWorkspace(loading, ada, compilers);
    assert.strictEqual(started.length, 1);
    const late = finishLoad(next, "ada", first[0]?.load ?? -1, {
      kind: "loaded",
      workspaces: [],
    });
    assert.strictEqual(late, next);
  });

  it("changes nothing for an answer to a token the account no longer holds", () => {
    const lists = adaLoaded();
    const notPut = [{ applied: false, started: [] }, lists] as const;
    assert.deepStrictEqual(putWorkspace(lists, { ...ada, token: "old-token" }, compilers), notPut);
    const signedOut = followAccounts(lists, [], [])[1];
    assert.deepStrictEqual(putWorkspace(signedOut, ada, compilers), [notPut[0], signedOut]);
    const checking = followAccounts(lists, [account("ada", "checking")], [])[1];
    assert.deepStrictEqual(putWorkspace(checking, ada, compilers), [notPut[0], checking]);
  });
});

describe("selectedWorkspace", () => {
  const lists = [
    { accountId: "ada", status: "loaded", workspaces: [engine, notes] },
    { accountId: "grace", status: "loaded", workspaces: [compilers] },
  ] as const;

  it("is the remembered pair when it is listed", () => {
    const remembered = { accountId: "grace", workspaceId: compilers.id };
    assert.deepStrictEqual(selectedWorkspace(lists, remembered), remembered);
  });

  it("is the first workspace in rail order when nothing listed is remembered", () => {
    const first = { accountId: "ada", workspaceId: engine.id };
    assert.deepStrictEqual(selectedWorkspace(lists, null), first);
    // The same workspace through another account is another pair.
    assert.deepStrictEqual(
      selectedWorkspace(lists, { accountId: "grace", workspaceId: engine.id }),
      first,
    );
  });

  it("is nothing while the remembered account's list is loading", () => {
    const loading = [lists[0], { accountId: "grace", status: "loading", workspaces: [] }] as const;
    assert.isNull(selectedWorkspace(loading, { accountId: "grace", workspaceId: compilers.id }));
    // Once that account failed to load, another workspace is shown.
    const failed = [
      lists[0],
      { accountId: "grace", status: "unreachable", workspaces: [] },
    ] as const;
    assert.deepStrictEqual(
      selectedWorkspace(failed, { accountId: "grace", workspaceId: compilers.id }),
      { accountId: "ada", workspaceId: engine.id },
    );
  });

  it("is nothing when there is no workspace", () => {
    assert.isNull(selectedWorkspace([], null));
    assert.isNull(
      selectedWorkspace([{ accountId: "ada", status: "loaded", workspaces: [] }], null),
    );
  });
});
