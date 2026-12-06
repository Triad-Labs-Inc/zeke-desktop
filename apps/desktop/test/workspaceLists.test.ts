import { assert, describe, it } from "@effect/vitest";
import type { AccountStatus, WorkspaceView } from "@zeke/shared";
import { emptyRememberedSelection } from "../src/main/workspaces/SelectionFile.ts";
import {
  activeAccountIdOf,
  activeAccountOf,
  activeListsForView,
  addCreatedWorkspace,
  finishLoad,
  followAccounts,
  listsForView,
  noLists,
  refuseSession,
  removeWorkspace,
  replaceRenamedWorkspace,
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
    new Map(),
  );
  const load = started[0]?.load ?? -1;
  return finishLoad(lists, "ada", load, { kind: "loaded", workspaces });
};

/** The names in Ada's list, in order. */
const namesIn = (lists: WorkspaceLists) =>
  lists.byAccount.get("ada")?.workspaces.map((workspace) => workspace.name);

const statusOf = (lists: WorkspaceLists, accountId: string) =>
  lists.byAccount.get(accountId)?.status;

describe("followAccounts", () => {
  it("starts an account's first list from its cache, whatever its status, and only the first", () => {
    const cached = new Map([["ada", [engine, notes]]]);
    const [none, checking] = followAccounts(noLists, [account("ada", "checking")], [], cached);
    assert.deepStrictEqual(none, []);
    // Shown while the account is checked, and selectable: no call is made with it.
    assert.deepStrictEqual(listsForView(checking), [
      { accountId: "ada", status: "loading", workspaces: [engine, notes] },
    ]);
    assert.deepStrictEqual(selectedWorkspace(listsForView(checking), emptyRememberedSelection), {
      accountId: "ada",
      workspaceId: engine.id,
    });
    // Unreachable: still shown, as not confirmed.
    const [, unreachable] = followAccounts(checking, [account("ada", "unreachable")], [], cached);
    assert.deepStrictEqual(listsForView(unreachable), [
      { accountId: "ada", status: "unconfirmed", workspaces: [engine, notes] },
    ]);
    // Confirmed: loaded, the cached list showing until the answer replaces it.
    const [started, signedIn] = followAccounts(
      unreachable,
      [account("ada", "signed-in")],
      [{ accountId: "ada", token: "ada-token" }],
      new Map([["ada", [compilers]]]),
    );
    assert.deepStrictEqual(namesIn(signedIn), ["Analytical Engine", "Notes"]);
    const loaded = finishLoad(signedIn, "ada", started[0]?.load ?? -1, {
      kind: "loaded",
      workspaces: [compilers],
    });
    assert.deepStrictEqual(namesIn(loaded), ["Compilers"]);
    // Signed out, or answering for someone else: the list goes from the screen.
    const [, signedOut] = followAccounts(loaded, [account("ada", "signed-out")], [], cached);
    assert.deepStrictEqual(listsForView(signedOut), []);
  });

  it("starts one load per signed-in account, with that account's own token", () => {
    const [started, lists] = followAccounts(
      noLists,
      [account("ada", "signed-in"), account("grace", "signed-in")],
      [
        { accountId: "ada", token: "ada-token" },
        { accountId: "grace", token: "grace-token" },
      ],
      new Map(),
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
      new Map(),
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
      new Map(),
    );
    assert.deepStrictEqual(again, []);
    const [newToken, next] = followAccounts(
      lists,
      [account("ada", "signed-in")],
      [{ accountId: "ada", token: "ada-token-2" }],
      new Map(),
    );
    assert.strictEqual(newToken[0]?.token, "ada-token-2");
    // The list is the same person's, so it stays while the new load runs.
    assert.deepStrictEqual(next.byAccount.get("ada")?.workspaces, [engine]);
    assert.strictEqual(statusOf(next, "ada"), "loaded");
  });

  it("keeps the list of an account that is merely checking, and loads again once it is signed in", () => {
    const [none, checking] = followAccounts(
      adaLoaded(),
      [account("ada", "checking")],
      [],
      new Map(),
    );
    assert.deepStrictEqual(none, []);
    // The window sees the list, but not as one it can act on.
    assert.deepStrictEqual(listsForView(checking), [
      { accountId: "ada", status: "unconfirmed", workspaces: [engine] },
    ]);
    const unreachable = followAccounts(checking, [account("ada", "unreachable")], [], new Map())[1];
    assert.strictEqual(listsForView(unreachable)[0]?.status, "unconfirmed");
    const [started, back] = followAccounts(
      unreachable,
      [account("ada", "signed-in")],
      [{ accountId: "ada", token: "ada-token" }],
      new Map(),
    );
    assert.strictEqual(started.length, 1);
    // Signed in again: the last load's status, while the new load runs.
    assert.strictEqual(listsForView(back)[0]?.status, "loaded");
  });

  it("drops the list of a signed-out or removed account", () => {
    const lists = adaLoaded();
    assert.deepStrictEqual(
      listsForView(followAccounts(lists, [account("ada", "signed-out")], [], new Map())[1]),
      [],
    );
    assert.deepStrictEqual(listsForView(followAccounts(lists, [], [], new Map())[1]), []);
  });
});

describe("Late answers", () => {
  it("count only for the latest load", () => {
    const [first, lists] = followAccounts(
      noLists,
      [account("ada", "signed-in")],
      [{ accountId: "ada", token: "ada-token" }],
      new Map(),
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
      new Map(),
    );
    const load = started[0]?.load ?? -1;
    const answer = { kind: "loaded", workspaces: [engine] } as const;

    const signedOut = followAccounts(lists, [account("ada", "signed-out")], [], new Map())[1];
    assert.strictEqual(finishLoad(signedOut, "ada", load, answer), signedOut);

    const checking = followAccounts(lists, [account("ada", "checking")], [], new Map())[1];
    assert.strictEqual(finishLoad(checking, "ada", load, answer), checking);

    const replaced = followAccounts(
      lists,
      [account("ada", "signed-in")],
      [{ accountId: "ada", token: "ada-token-2" }],
      new Map(),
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
    const checking = followAccounts(refused, [account("ada", "checking")], [], new Map())[1];
    const [none, back] = followAccounts(
      checking,
      [account("ada", "signed-in")],
      [{ accountId: "ada", token: "ada-token" }],
      new Map(),
    );
    assert.deepStrictEqual(none, []);
    assert.deepStrictEqual(back.byAccount.get("ada")?.workspaces, [engine]);
    // A new sign-in, or Try again, does load.
    const [newToken] = followAccounts(
      back,
      [account("ada", "signed-in")],
      [{ accountId: "ada", token: "ada-token-2" }],
      new Map(),
    );
    assert.strictEqual(newToken.length, 1);
    assert.strictEqual(startLoads(back, [{ accountId: "ada", token: "ada-token" }])[0].length, 1);
  });

  it("after a 401 on a list that never loaded, shows unreachable once the token is confirmed", () => {
    const ada = { accountId: "ada", token: "ada-token" };
    const [first, loading] = followAccounts(
      noLists,
      [account("ada", "signed-in")],
      [ada],
      new Map(),
    );
    const refused = finishLoad(loading, "ada", first[0]?.load ?? -1, { kind: "refused" });
    // Accounts checks the account; the list has nothing to show meanwhile.
    const checking = followAccounts(refused, [account("ada", "checking")], [], new Map())[1];
    assert.strictEqual(listsForView(checking)[0]?.status, "loading");
    // The same token is confirmed: no load by itself, and not stuck on
    // `loading`, so the window offers "Try again".
    const [none, back] = followAccounts(checking, [account("ada", "signed-in")], [ada], new Map());
    assert.deepStrictEqual(none, []);
    assert.deepStrictEqual(listsForView(back), [
      { accountId: "ada", status: "unreachable", workspaces: [] },
    ]);
    // "Try again" loads it.
    const [again, reloading] = startLoads(back, [ada]);
    assert.strictEqual(again.length, 1);
    const loaded = finishLoad(reloading, "ada", again[0]?.load ?? -1, {
      kind: "loaded",
      workspaces: [engine],
    });
    assert.deepStrictEqual(listsForView(loaded), [
      { accountId: "ada", status: "loaded", workspaces: [engine] },
    ]);
  });

  it("startLoads skips a session whose token the list no longer follows", () => {
    const lists = adaLoaded();
    assert.deepStrictEqual(startLoads(lists, [{ accountId: "ada", token: "old-token" }]), [
      [],
      lists,
    ]);
    const checking = followAccounts(lists, [account("ada", "checking")], [], new Map())[1];
    assert.deepStrictEqual(startLoads(checking, [{ accountId: "ada", token: "ada-token" }]), [
      [],
      checking,
    ]);
    const signedOut = followAccounts(lists, [], [], new Map())[1];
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

describe("Putting a create or rename answer", () => {
  const ada = { accountId: "ada", token: "ada-token" };

  it("a rename replaces the workspace in place", () => {
    const lists = adaLoaded("ada-token", [engine, notes]);
    const renamed = { ...engine, name: "Difference Engine" };
    const [result, next] = replaceRenamedWorkspace(lists, ada, renamed);
    assert.deepStrictEqual(result, { applied: true, started: [] });
    assert.deepStrictEqual(namesIn(next), ["Difference Engine", "Notes"]);
  });

  it("a rename does not bring back a workspace a newer load dropped", () => {
    // Ada was removed from the Analytical Engine while her rename was out,
    // and a load answered without it before the rename's answer arrived.
    const [started, reloading] = startLoads(adaLoaded("ada-token", [engine, notes]), [ada]);
    const dropped = finishLoad(reloading, "ada", started[0]?.load ?? -1, {
      kind: "loaded",
      workspaces: [notes],
    });
    const renamed = { ...engine, name: "Difference Engine" };
    assert.deepStrictEqual(replaceRenamedWorkspace(dropped, ada, renamed), [
      { applied: false, started: [] },
      dropped,
    ]);
  });

  it("a create adds the workspace at the end, or in place if a load already brought it", () => {
    const lists = adaLoaded("ada-token", [engine, notes]);
    const [result, created] = addCreatedWorkspace(lists, ada, compilers);
    assert.deepStrictEqual(result, { applied: true, started: [] });
    assert.deepStrictEqual(
      created.byAccount.get("ada")?.workspaces.map((workspace) => workspace.id),
      [engine.id, notes.id, compilers.id],
    );
    const alreadyLoaded = adaLoaded("ada-token", [engine, compilers, notes]);
    const [again, same] = addCreatedWorkspace(alreadyLoaded, ada, compilers);
    assert.isTrue(again.applied);
    assert.deepStrictEqual(namesIn(same), ["Analytical Engine", "Compilers", "Notes"]);
  });

  it("replaces a load still out, which may have been answered before the change", () => {
    const [first, loading] = followAccounts(
      noLists,
      [account("ada", "signed-in")],
      [ada],
      new Map(),
    );
    const [{ started }, next] = addCreatedWorkspace(loading, ada, compilers);
    assert.strictEqual(started.length, 1);
    const late = finishLoad(next, "ada", first[0]?.load ?? -1, {
      kind: "loaded",
      workspaces: [],
    });
    assert.strictEqual(late, next);
  });

  it("changes nothing for an answer to a token the account no longer holds", () => {
    const lists = adaLoaded();
    const notPut = { applied: false, started: [] };
    const signedOut = followAccounts(lists, [], [], new Map())[1];
    const checking = followAccounts(lists, [account("ada", "checking")], [], new Map())[1];
    const renamed = { ...engine, name: "Difference Engine" };
    for (const [put, workspace] of [
      [addCreatedWorkspace, compilers],
      [replaceRenamedWorkspace, renamed],
    ] as const) {
      assert.deepStrictEqual(put(lists, { ...ada, token: "old-token" }, workspace), [
        notPut,
        lists,
      ]);
      assert.deepStrictEqual(put(signedOut, ada, workspace), [notPut, signedOut]);
      assert.deepStrictEqual(put(checking, ada, workspace), [notPut, checking]);
    }
  });
});

describe("removeWorkspace", () => {
  const ada = { accountId: "ada", token: "ada-token" };

  it("takes the workspace out of the account's list at once", () => {
    const lists = adaLoaded("ada-token", [engine, notes]);
    assert.deepStrictEqual(namesIn(removeWorkspace(lists, ada, engine.id)), ["Notes"]);
    // A workspace that is not there changes nothing.
    assert.deepStrictEqual(namesIn(removeWorkspace(lists, ada, compilers.id)), [
      "Analytical Engine",
      "Notes",
    ]);
  });

  it("changes nothing for a token the account no longer holds, or an account it does not know", () => {
    const lists = adaLoaded("ada-token", [engine, notes]);
    assert.strictEqual(removeWorkspace(lists, { ...ada, token: "old-token" }, engine.id), lists);
    assert.strictEqual(
      removeWorkspace(lists, { accountId: "grace", token: "grace-token" }, engine.id),
      lists,
    );
  });

  it("takes it out while the account's token is checked again, when the list follows no token", () => {
    // The caller has checked that the token is still the account's (`isCurrentSession`).
    const lists = adaLoaded("ada-token", [engine, notes]);
    const checking = followAccounts(lists, [account("ada", "checking")], [], new Map())[1];
    assert.deepStrictEqual(namesIn(removeWorkspace(checking, ada, engine.id)), ["Notes"]);
  });
});

describe("activeAccountOf and activeListsForView", () => {
  const lists = [
    { accountId: "ada", status: "loaded", workspaces: [engine, notes] },
    { accountId: "grace", status: "loaded", workspaces: [compilers] },
  ] as const;

  it("picks the remembered active account when present, else the first account", () => {
    assert.strictEqual(activeAccountOf(lists, "grace"), "grace");
    assert.strictEqual(activeAccountOf(lists, "ada"), "ada");
    assert.strictEqual(activeAccountOf(lists, "signed-out"), "ada");
    assert.strictEqual(activeAccountOf(lists, null), "ada");
    assert.isNull(activeAccountOf([], "ada"));
  });

  it("returns only the active account's list for the window view", () => {
    assert.deepStrictEqual(activeListsForView(lists, "grace"), [lists[1]]);
    assert.deepStrictEqual(activeListsForView(lists, "ada"), [lists[0]]);
    assert.deepStrictEqual(activeListsForView(lists, null), []);
  });

  it("reads activeAccountIdOf from explicit field, selected, or first list", () => {
    assert.strictEqual(
      activeAccountIdOf({ activeAccountId: "grace", accounts: [lists[0]], selected: null }),
      "grace",
    );
    assert.strictEqual(
      activeAccountIdOf({
        accounts: [lists[0], lists[1]],
        selected: { accountId: "grace", workspaceId: compilers.id },
      }),
      "grace",
    );
    assert.strictEqual(activeAccountIdOf({ accounts: [lists[0]], selected: null }), "ada");
    assert.isNull(activeAccountIdOf({ accounts: [], selected: null }));
  });
});

const rememberedOf = (accountId: string, workspaceId: string) => ({
  activeAccountId: accountId,
  workspaceByAccount: { [accountId]: workspaceId },
});

describe("selectedWorkspace", () => {
  const lists = [
    { accountId: "ada", status: "loaded", workspaces: [engine, notes] },
    { accountId: "grace", status: "loaded", workspaces: [compilers] },
  ] as const;

  it("is the remembered pair when it is listed", () => {
    const remembered = { accountId: "grace", workspaceId: compilers.id };
    assert.deepStrictEqual(
      selectedWorkspace(lists, rememberedOf(remembered.accountId, remembered.workspaceId)),
      remembered,
    );
  });

  it("restores each account's remembered workspace when switching activeAccountId", () => {
    const remembered = {
      activeAccountId: "ada",
      workspaceByAccount: { ada: notes.id, grace: compilers.id },
    };
    assert.deepStrictEqual(selectedWorkspace(lists, remembered), {
      accountId: "ada",
      workspaceId: notes.id,
    });
    assert.deepStrictEqual(selectedWorkspace(lists, { ...remembered, activeAccountId: "grace" }), {
      accountId: "grace",
      workspaceId: compilers.id,
    });
  });

  it("stays strictly within the active account when its remembered workspace is gone", () => {
    const firstAda = { accountId: "ada", workspaceId: engine.id };
    assert.deepStrictEqual(selectedWorkspace(lists, emptyRememberedSelection), firstAda);
    // Grace is active, but engine is not in Grace's list: falls back to Grace's own first workspace, never Ada's.
    assert.deepStrictEqual(selectedWorkspace(lists, rememberedOf("grace", engine.id)), {
      accountId: "grace",
      workspaceId: compilers.id,
    });
    // If Grace has no workspaces at all, stays null instead of jumping into Ada's workspaces.
    const emptyGrace = [
      lists[0],
      { accountId: "grace", status: "loaded", workspaces: [] },
    ] as const;
    assert.isNull(selectedWorkspace(emptyGrace, rememberedOf("grace", compilers.id)));
    // If the remembered account itself is gone, falls back to the next remaining account.
    assert.deepStrictEqual(selectedWorkspace(lists, rememberedOf("linus", compilers.id)), firstAda);
  });

  it("is nothing while the active account's list is loading or failed", () => {
    const loading = [lists[0], { accountId: "grace", status: "loading", workspaces: [] }] as const;
    assert.isNull(selectedWorkspace(loading, rememberedOf("grace", compilers.id)));
    // Even if Grace's list fails to load, selection never jumps into Ada's workspaces.
    const failed = [
      lists[0],
      { accountId: "grace", status: "unreachable", workspaces: [] },
    ] as const;
    assert.isNull(selectedWorkspace(failed, rememberedOf("grace", compilers.id)));
  });

  it("is nothing when there is no workspace", () => {
    assert.isNull(selectedWorkspace([], emptyRememberedSelection));
    assert.isNull(
      selectedWorkspace(
        [{ accountId: "ada", status: "loaded", workspaces: [] }],
        emptyRememberedSelection,
      ),
    );
  });
});
