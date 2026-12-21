import { describe, expect, it } from "vitest";
import { accountsKey, createAuthStore, sessionKeyOf } from "../src/lib/authStore.ts";
import { ada, bram, memoryStorage } from "./fakes.ts";

describe("authStore", () => {
  it("keeps each token in its own Keychain entry and no token in the profiles", async () => {
    const storage = memoryStorage();
    const store = createAuthStore(storage, () => 42);
    const snapshot = await store.saveAccountSession({ user: ada, token: "token-ada" });
    expect(snapshot).toEqual({
      accounts: [{ ...ada, addedAt: 42 }],
      activeAccountId: ada.id,
    });
    expect(storage.items.get(sessionKeyOf(ada.id))).toBe("token-ada");
    expect(storage.items.get(accountsKey)).not.toContain("token-ada");
    expect(sessionKeyOf(ada.id)).toMatch(/^[\w.-]+$/);
    await expect(store.getActiveSession()).resolves.toEqual({
      account: { ...ada, addedAt: 42 },
      token: "token-ada",
    });
  });

  it("adds a second account, makes it active, and switches back", async () => {
    const store = createAuthStore(memoryStorage());
    await store.saveAccountSession({ user: ada, token: "token-ada" });
    await store.saveAccountSession({ user: bram, token: "token-bram" });
    expect((await store.getActiveSession())?.token).toBe("token-bram");
    await store.setActiveAccount(ada.id);
    expect((await store.getActiveSession())?.account.id).toBe(ada.id);
    // An unknown id changes nothing.
    await store.setActiveAccount("nobody");
    expect((await store.load()).activeAccountId).toBe(ada.id);
  });

  it("updates a returning account's profile and token in place", async () => {
    let now = 1;
    const store = createAuthStore(memoryStorage(), () => now);
    await store.saveAccountSession({ user: ada, token: "old" });
    now = 2;
    const snapshot = await store.saveAccountSession({
      user: { ...ada, name: "Ada L." },
      token: "new",
    });
    expect(snapshot?.accounts).toEqual([{ ...ada, name: "Ada L.", addedAt: 1 }]);
    expect((await store.getActiveSession())?.token).toBe("new");
  });

  it("removes an account: token and profile gone, the next signed-in one active", async () => {
    const storage = memoryStorage();
    const store = createAuthStore(storage);
    await store.saveAccountSession({ user: ada, token: "token-ada" });
    await store.saveAccountSession({ user: bram, token: "token-bram" });
    const snapshot = await store.removeAccount(bram.id);
    expect(storage.items.has(sessionKeyOf(bram.id))).toBe(false);
    expect(snapshot.accounts.map(({ id }) => id)).toEqual([ada.id]);
    expect(snapshot.activeAccountId).toBe(ada.id);
    const last = await store.removeAccount(ada.id);
    expect(last).toEqual({ accounts: [], activeAccountId: null });
    await expect(store.getActiveSession()).resolves.toBeNull();
  });

  it("keeps the profile when only the token is cleared, and skips it when picking the next account", async () => {
    const store = createAuthStore(memoryStorage());
    await store.saveAccountSession({ user: ada, token: "token-ada" });
    await store.saveAccountSession({ user: bram, token: "token-bram" });
    await store.clearSessionToken(ada.id);
    expect(await store.hasSession(ada.id)).toBe(false);
    expect((await store.load()).accounts).toHaveLength(2);
    const after = await store.removeAccount(bram.id);
    expect(after).toEqual({
      accounts: [expect.objectContaining({ id: ada.id })],
      activeAccountId: null,
    });
  });

  it("gives the token of any signed-in account, but none left behind by a removed one", async () => {
    const storage = memoryStorage();
    const store = createAuthStore({
      ...storage,
      deleteItem: () => Promise.reject(new Error("The Keychain is locked.")),
    });
    await store.saveAccountSession({ user: ada, token: "token-ada" });
    await store.saveAccountSession({ user: bram, token: "token-bram" });
    expect(await store.getSessionToken(ada.id)).toBe("token-ada");
    expect(await store.getSessionToken(bram.id)).toBe("token-bram");
    await expect(store.removeAccount(ada.id)).rejects.toThrow("locked");
    expect(storage.items.has(sessionKeyOf(ada.id))).toBe(true);
    expect(await store.getSessionToken(ada.id)).toBeNull();
  });

  it("reads unreadable or foreign stored data as no accounts", async () => {
    const storage = memoryStorage();
    const store = createAuthStore(storage);
    storage.items.set(accountsKey, "{not json");
    await expect(store.load()).resolves.toEqual({ accounts: [], activeAccountId: null });
    storage.items.set(
      accountsKey,
      JSON.stringify({
        version: 1,
        activeAccountId: "../etc",
        accounts: [{ id: "../etc", name: "x", email: "y" }],
      }),
    );
    await expect(store.load()).resolves.toEqual({ accounts: [], activeAccountId: null });
  });

  it("refuses an account id it could not use as a Keychain key", async () => {
    const store = createAuthStore(memoryStorage());
    await expect(
      store.saveAccountSession({ user: { ...ada, id: "bad id/1" }, token: "t" }),
    ).rejects.toThrow(/cannot keep/);
  });

  it("serializes writes and rolls back an invalidated saveAccountSession without overwriting a newer choice", async () => {
    const backing = memoryStorage();
    let holdKey: string | null = null;
    const writeHeld = Promise.withResolvers<void>();
    const releaseWrite = Promise.withResolvers<void>();
    const controlled = {
      ...backing,
      setItem: async (key: string, value: string) => {
        if (key === holdKey) {
          holdKey = null;
          writeHeld.resolve();
          await releaseWrite.promise;
        }
        await backing.setItem(key, value);
      },
    };
    const store = createAuthStore(controlled);
    await store.saveAccountSession({ user: ada, token: "token-ada" });

    // Hold the index write of a new sign-in (bram), invalidate it, and remove ada meanwhile.
    let current = true;
    holdKey = accountsKey;
    const saving = store.saveAccountSession(
      { user: bram, token: "token-bram" },
      { isCurrent: () => current },
    );
    await writeHeld.promise;
    current = false;
    const removing = store.removeAccount(ada.id);
    releaseWrite.resolve();

    await expect(saving).resolves.toBeNull();
    await expect(removing).resolves.toEqual({ accounts: [], activeAccountId: null });
    await expect(store.getActiveSession()).resolves.toBeNull();
    expect(backing.items.has(sessionKeyOf(bram.id))).toBe(false);
  });
});
