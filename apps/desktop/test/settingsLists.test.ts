import { assert, describe, it } from "@effect/vitest";
import { defaultNotificationSettings } from "@zeke/shared/notifySettings";
import {
  emptySettings,
  finishLoad,
  finishSave,
  followSessions,
  type LaterField,
  laterFields,
  saveRequestOf,
  settingsForView,
  settingsNotices,
  settingsOf,
  startLoad,
  startSave,
  unansweredFieldsOf,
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
        notifyReactions: account.notifyReactions,
        pausedUntil: account.pausedUntil,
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

  it("save only once loaded, the newest choice waiting behind the save out, shown at once", () => {
    const followed = followSessions(emptySettings, [ada]);
    assert.isUndefined(startSave(followed, ada.accountId, nothing)[0], "not loaded yet");
    const [first, saving] = startSave(loaded(), ada.accountId, nothing);
    assert.deepStrictEqual(first?.values, nothing);
    assert.deepStrictEqual(settingsOf(saving, ada.accountId), nothing);
    assert.isTrue(settingsForView(saving).accounts[0]?.saving);
    // Two more choices while it is out: nothing sent, the newest shown.
    const direct = { ...defaultNotificationSettings, notifyAbout: "direct-and-mentions" } as const;
    const [none, waiting] = startSave(saving, ada.accountId, all);
    assert.isUndefined(none);
    const [noneAgain, newest] = startSave(waiting, ada.accountId, direct);
    assert.isUndefined(noneAgain);
    assert.deepStrictEqual(settingsOf(newest, ada.accountId), direct);
    // The first save's answer does not put its older value back: the newest goes next.
    const [next, afterFirst] = finishSave(newest, ada.accountId, first?.number ?? -1, {
      kind: "saved",
      values: nothing,
    });
    assert.deepStrictEqual(next?.values, direct);
    assert.deepStrictEqual(settingsOf(afterFirst, ada.accountId), direct);
    const [done, saved] = finishSave(afterFirst, ada.accountId, next?.number ?? -1, {
      kind: "saved",
      values: direct,
    });
    assert.isUndefined(done);
    assert.deepStrictEqual(settingsOf(saved, ada.accountId), direct);
    assert.isFalse(settingsForView(saved).accounts[0]?.saving);
    // An answer of a save no longer out changes nothing.
    assert.strictEqual(
      finishSave(saved, ada.accountId, first?.number ?? -1, { kind: "saved", values: all })[1],
      saved,
    );
  });

  it("put back what the server holds, with a notice, when a save fails, and drop the choice waiting", () => {
    const [first, saving] = startSave(loaded(), ada.accountId, nothing);
    const [, waiting] = startSave(saving, ada.accountId, nothing);
    const [next, failed] = finishSave(waiting, ada.accountId, first?.number ?? -1, {
      kind: "failed",
      notice: settingsNotices.notSaved,
    });
    assert.isUndefined(next);
    assert.deepStrictEqual(settingsOf(failed, ada.accountId), all);
    assert.strictEqual(settingsForView(failed).accounts[0]?.notice, settingsNotices.notSaved);
    // The next save clears the notice.
    const [, again] = startSave(failed, ada.accountId, nothing);
    assert.isNull(settingsForView(again).accounts[0]?.notice);
  });

  it("drop a load sent before a save, whose answer is older", () => {
    const [loadNumber, loading] = startLoad(withLoadWanted(loaded(), ada.accountId), ada.accountId);
    const [save, saving] = startSave(loading, ada.accountId, nothing);
    const [, saved] = finishSave(saving, ada.accountId, save?.number ?? -1, {
      kind: "saved",
      values: nothing,
    });
    const late = finishLoad(saved, ada.accountId, loadNumber ?? -1, all);
    assert.deepStrictEqual(settingsOf(late, ada.accountId), nothing);
    // No load starts while a save is out.
    assert.isUndefined(startLoad(withLoadWanted(saving, ada.accountId), ada.accountId)[0]);
  });
});

describe("A save's body", () => {
  const known = new Set<LaterField>();
  const noReactions = new Set<LaterField>(["notifyReactions"]);
  const noPause = new Set<LaterField>(["pausedUntil"]);

  it("leaves out reactions to my messages while the server says nothing of them, unless turned off", () => {
    const quiet = { ...defaultNotificationSettings, showMessage: false };
    assert.deepStrictEqual(saveRequestOf(quiet, known), quiet);
    // The server said nothing: on is only the shown default, so it is left out.
    assert.deepStrictEqual(saveRequestOf(quiet, noReactions), {
      notifyAbout: quiet.notifyAbout,
      showMessage: false,
      playSound: quiet.playSound,
      pausedUntil: null,
    });
    // Turned off by the person: sent.
    const off = { ...quiet, notifyReactions: false };
    assert.deepStrictEqual(saveRequestOf(off, noReactions), off);
  });

  it("leaves out the pause while the server says nothing of it, unless the person paused", () => {
    const quiet = { ...defaultNotificationSettings, showMessage: false };
    // Known: an end is sent, and so is no pause (null), which clears one.
    assert.deepStrictEqual(saveRequestOf(quiet, known), quiet);
    // An older server: not paused is only the shown default, so it is left out.
    assert.deepStrictEqual(saveRequestOf(quiet, noPause), {
      notifyAbout: quiet.notifyAbout,
      showMessage: false,
      playSound: quiet.playSound,
      notifyReactions: quiet.notifyReactions,
    });
    // Paused by the person: sent, even to a server that said nothing of it.
    const paused = { ...quiet, pausedUntil: "2026-12-07T10:00:00.000Z" };
    assert.deepStrictEqual(saveRequestOf(paused, noPause), paused);
    // Neither known: both defaults left out.
    assert.deepStrictEqual(saveRequestOf(quiet, new Set(laterFields)), {
      notifyAbout: quiet.notifyAbout,
      showMessage: false,
      playSound: quiet.playSound,
    });
  });

  it("notes the later fields a server's answer leaves out", () => {
    assert.deepStrictEqual(unansweredFieldsOf(defaultNotificationSettings), new Set());
    assert.deepStrictEqual(
      unansweredFieldsOf({ notifyReactions: false }),
      new Set<LaterField>(["pausedUntil"]),
    );
    assert.deepStrictEqual(unansweredFieldsOf({}), new Set(laterFields));
  });
});
