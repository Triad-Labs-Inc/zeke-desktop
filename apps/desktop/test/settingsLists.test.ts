import { assert, describe, it } from "@effect/vitest";
import { defaultNotificationSettings } from "@zeke/shared/notifySettings";
import {
  emptySettings,
  finishLoad,
  finishSave,
  followSessions,
  settingsForView,
  settingsNotices,
  settingsOf,
  startLoad,
  startSave,
  withLoadWanted,
} from "../src/main/notificationSettings/settingsLists.ts";

/** The rules of the accounts' notification settings, run directly. */

const ada = { accountId: "ada", token: "ada-token" };
const all = { ...defaultNotificationSettings, notifyAbout: "all" } as const;
const nothing = { ...defaultNotificationSettings, notifyAbout: "nothing" } as const;

/** Ada's settings as the window shows them. */
const shownOf = (state: Parameters<typeof settingsForView>[0]) => {
  const account = settingsForView(state).accounts[0];
  return account === undefined
    ? undefined
    : {
        notifyAbout: account.notifyAbout,
        showMessage: account.showMessage,
        playSound: account.playSound,
      };
};

/** Ada followed and loaded with `values`. */
const loaded = (values = all) => {
  const followed = followSessions(emptySettings, [ada]);
  const [number, started] = startLoad(followed, ada.accountId);
  return finishLoad(started, ada.accountId, number ?? -1, values);
};

describe("An account's notification settings", () => {
  it("show the defaults, decide nothing until loaded, and are dropped with the account", () => {
    const state = followSessions(emptySettings, [ada]);
    assert.deepStrictEqual(shownOf(state), defaultNotificationSettings);
    // Nothing notifies before the first load answered.
    assert.isUndefined(settingsOf(state, ada.accountId));
    assert.strictEqual(state.accounts.get(ada.accountId)?.status, "loading");
    assert.isTrue(state.accounts.get(ada.accountId)?.needsLoad);
    assert.strictEqual(followSessions(state, []).accounts.size, 0);
    assert.isUndefined(settingsOf(emptySettings, "grace"));
  });

  it("start afresh under another token, and stay under the same one", () => {
    const state = loaded();
    assert.strictEqual(
      followSessions(state, [ada]).accounts.get(ada.accountId),
      state.accounts.get(ada.accountId),
    );
    const again = followSessions(state, [{ ...ada, token: "another" }]);
    assert.deepStrictEqual(shownOf(again), defaultNotificationSettings);
    assert.isUndefined(settingsOf(again, ada.accountId));
  });

  it("take a load's answer, keep the defaults while it fails, and keep a loaded answer after", () => {
    assert.deepStrictEqual(settingsOf(loaded(), ada.accountId), all);
    const followed = followSessions(emptySettings, [ada]);
    const [number, started] = startLoad(followed, ada.accountId);
    const failed = finishLoad(started, ada.accountId, number ?? -1, undefined);
    assert.strictEqual(failed.accounts.get(ada.accountId)?.status, "unreachable");
    assert.deepStrictEqual(shownOf(failed), defaultNotificationSettings);
    assert.isUndefined(settingsOf(failed, ada.accountId));
    // Try again shows it loading.
    assert.strictEqual(
      withLoadWanted(failed, ada.accountId).accounts.get(ada.accountId)?.status,
      "loading",
    );
    // A reload that fails after a load that answered keeps that answer.
    const [again, reloading] = startLoad(withLoadWanted(loaded(), ada.accountId), ada.accountId);
    const kept = finishLoad(reloading, ada.accountId, again ?? -1, undefined);
    assert.strictEqual(kept.accounts.get(ada.accountId)?.status, "loaded");
    assert.deepStrictEqual(settingsOf(kept, ada.accountId), all);
  });

  it("start a load only when one is wanted", () => {
    const state = loaded();
    assert.isUndefined(startLoad(state, ada.accountId)[0]);
    assert.isDefined(startLoad(withLoadWanted(state, ada.accountId), ada.accountId)[0]);
    assert.isUndefined(startLoad(state, "grace")[0]);
  });

  it("save only once loaded, one at a time, shown at once", () => {
    const followed = followSessions(emptySettings, [ada]);
    assert.isUndefined(startSave(followed, ada.accountId, nothing)[0], "not loaded yet");
    const [number, saving] = startSave(loaded(), ada.accountId, nothing);
    assert.isDefined(number);
    assert.deepStrictEqual(settingsOf(saving, ada.accountId), nothing);
    assert.isTrue(settingsForView(saving).accounts[0]?.saving);
    assert.isUndefined(startSave(saving, ada.accountId, all)[0], "one save at a time");
    const saved = finishSave(saving, ada.accountId, number ?? -1, {
      kind: "saved",
      values: nothing,
    });
    assert.deepStrictEqual(settingsOf(saved, ada.accountId), nothing);
    assert.isFalse(settingsForView(saved).accounts[0]?.saving);
  });

  it("put back what the server holds, with a notice, when a save fails", () => {
    const [number, saving] = startSave(loaded(), ada.accountId, nothing);
    const failed = finishSave(saving, ada.accountId, number ?? -1, {
      kind: "failed",
      notice: settingsNotices.notSaved,
    });
    assert.deepStrictEqual(settingsOf(failed, ada.accountId), all);
    assert.strictEqual(settingsForView(failed).accounts[0]?.notice, settingsNotices.notSaved);
    // The next save clears the notice.
    const [, next] = startSave(failed, ada.accountId, nothing);
    assert.isNull(settingsForView(next).accounts[0]?.notice);
  });

  it("drop a load sent before a save, whose answer is older", () => {
    const [loadNumber, loading] = startLoad(withLoadWanted(loaded(), ada.accountId), ada.accountId);
    const [saveNumber, saving] = startSave(loading, ada.accountId, nothing);
    const saved = finishSave(saving, ada.accountId, saveNumber ?? -1, {
      kind: "saved",
      values: nothing,
    });
    const late = finishLoad(saved, ada.accountId, loadNumber ?? -1, all);
    assert.deepStrictEqual(settingsOf(late, ada.accountId), nothing);
    // No load starts while a save is out.
    assert.isUndefined(startLoad(withLoadWanted(saving, ada.accountId), ada.accountId)[0]);
  });
});
