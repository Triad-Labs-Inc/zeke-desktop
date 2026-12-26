import { isEmptyDraftText, messageDraftLimitRefusal } from "@zeke/shared/messageDraftRules";
import { maxMentionedPeople } from "@zeke/shared/mentionTokens";
import { messageTextProblem } from "@zeke/shared/messageText";
import type { ApiClient, ApiFailure } from "../lib/apiClient.ts";
import type { CacheDb } from "../lib/cacheDb.ts";
import type { LiveNotice } from "../lib/liveNotices.ts";
import type { AppActivity, LiveStatus, SetTimer } from "../lib/liveRoom.ts";
import { type PickedPerson, picksWritten } from "../lib/mentionPicker.ts";
import { mergeSharedDraft } from "../lib/shareModel.ts";
import type { DraftPick, MessageDraft } from "../lib/wire.ts";
import { coalesced } from "./coalesced.ts";
import type { SendQueue, SentDraft } from "./sendQueue.ts";
import {
  type ActionResult,
  type WorkspaceBinding,
  type WorkspaceParticipant,
  sameBinding,
} from "./workspaceController.ts";

/**
 * What the person wrote and did not send in the workspace they are in, one
 * draft per message box: the text the boxes show, kept on the phone and on
 * the server (`MessageDrafts.ts` in `@zeke/shared` sets the rules).
 *
 * - A key typed only changes memory. The phone's store is written shortly
 *   after, and the server is asked once typing pauses, or the box or the
 *   app is left.
 * - The server is asked one thing at a time: first the list, on each
 *   connection and whenever something changed elsewhere, then the drafts
 *   deleted here, then those changed here. So no answer crosses another. A
 *   box with a message still going out waits for it (`sendQueue.ts`), and
 *   that message waits for a save of its box already on its way.
 * - The box the cursor is in never changes under the person. What changed
 *   elsewhere shows once they leave it, if they typed nothing since.
 * - The id of a draft sent or deleted is never used again (`over`): words
 *   still in the box go on as a new draft.
 * - A server that keeps no drafts, no connection, or a refusal: the words
 *   stay on the phone, and nothing is said but that there are too many.
 *
 * Nothing here logs, and no text goes anywhere but the store and the server.
 */

export interface DraftsServices {
  readonly api: ApiClient;
  readonly cache: () => CacheDb | null;
  readonly now: () => number;
  readonly newId: () => string;
  readonly setTimer: SetTimer;
  readonly appActivity: AppActivity;
  readonly queue: SendQueue;
  readonly workspace: { readonly attach: (participant: WorkspaceParticipant) => () => void };
  readonly onSessionEnded: (accountId: string) => void;
}

/** A message box: a channel's own, or a thread's. */
export interface DraftPlace {
  readonly channelId: string;
  readonly parentMessageId: string | null;
}

/** What a message box shows. */
export interface BoxText {
  /** `false` until the phone's store was read: nothing can be typed yet. */
  readonly ready: boolean;
  readonly text: string;
  /** The people picked in it; `null` for a draft from before they were kept. */
  readonly picked: ReadonlyArray<PickedPerson> | null;
  /** Grows when the text changed other than by typing here: sent, shared, or taken from elsewhere. */
  readonly revision: number;
}

/** One message box, as the composer uses it (`openBox`). */
export interface DraftBox {
  readonly getSnapshot: () => BoxText;
  readonly subscribe: (listener: () => void) => () => void;
  /** The person changed the text. */
  readonly type: (text: string, picked: ReadonlyArray<PickedPerson> | null) => void;
  /** Puts shared text after what the box holds. */
  readonly addShared: (text: string) => void;
  /** The cursor is in the box. */
  readonly focus: () => void;
  /** The cursor left the box, or the box its screen. */
  readonly leave: () => void;
}

export interface DraftItem extends DraftPlace {
  readonly text: string;
  readonly updatedAt: number;
}

export interface DraftsSnapshot {
  /** The workspace's drafts, newest first. */
  readonly drafts: ReadonlyArray<DraftItem>;
  /** Why some stay on this phone alone, or `null`. */
  readonly problem: string | null;
}

interface Draft extends DraftPlace {
  readonly id: string;
  readonly text: string;
  readonly picked: ReadonlyArray<PickedPerson> | null;
  readonly updatedAt: number;
  readonly serverUpdatedAt: string | null;
  readonly leftPhone: boolean;
  readonly isChanged: boolean;
  /**
   * Text shared into a box the person had not typed in since the server's
   * copy: all that changed here, so it goes after a newer copy, never over it.
   */
  readonly shared: string | null;
  /** Its message is being put in line: it is neither saved, listed nor replaced. */
  readonly isSending: boolean;
}

type Account = Pick<WorkspaceBinding, "accountId" | "workspaceId">;

const notReady: BoxText = { ready: false, text: "", picked: [], revision: 0 };
const emptyBox: BoxText = { ready: true, text: "", picked: [], revision: 0 };
const emptySnapshot: DraftsSnapshot = { drafts: [], problem: null };

/** How long after the last key the phone's store is written, and the most it waits while typing goes on. */
const storeDelayMillis = 250;
const storeMaxWaitMillis = 1500;

/** The pause in typing after which a draft goes to the server. */
export const uploadPauseMillis = 2000;

/** While connected, how long after the server could not answer it is asked again. */
const retryMillis = 60_000;

const keyOf = (place: DraftPlace) =>
  place.parentMessageId === null ? place.channelId : `${place.channelId} ${place.parentMessageId}`;

const isSamePlace = (a: Account | null, b: Account | null) =>
  a !== null && b !== null && a.accountId === b.accountId && a.workspaceId === b.workspaceId;

const isLater = (a: string, b: string | null) => b === null || Date.parse(a) > Date.parse(b);

/** The picked people as the server takes them (`SaveMessageDraftRequest`): those still written. */
const picksToSave = ({ text, picked }: Draft): ReadonlyArray<DraftPick> =>
  picksWritten(text, picked ?? [])
    .filter(({ userId, name }) =>
      [userId, name].every((each) => each.length <= 500 && messageTextProblem(each) === undefined),
    )
    .slice(0, maxMentionedPeople)
    .map(({ userId, name, slack }) => ({ userId, name, ...(slack === true ? { slack } : {}) }));

/** Whether nothing more is asked for now: the next pause, connection or start tries again. */
const waits = (failure: ApiFailure) =>
  failure.kind === "offline" ||
  failure.kind === "unauthorized" ||
  failure.kind === "invalid_response" ||
  (failure.kind === "server" && (failure.status >= 500 || failure.status === 404));

export const createDraftsController = (services: DraftsServices) => {
  const { api, queue } = services;
  let snapshot = emptySnapshot;
  const listeners = new Set<() => void>();
  const boxListeners = new Map<string, Set<() => void>>();

  let binding: WorkspaceBinding | null = null;
  /** Whose drafts are held. It outlives a binding: the same place may come back. */
  let account: Account | null = null;
  let generation = 0;
  let ready = false;
  let loaded: Promise<void> = Promise.resolve();

  let drafts = new Map<string, Draft>();
  /** What each box shows, spaces alone included, which are no draft. */
  let shown = new Map<string, BoxText>();
  /** The boxes typed in while no workspace was bound. */
  let typedUnbound = new Map<string, DraftPlace>();
  /** The boxes changed since the phone's store was written. */
  let unwritten = new Map<string, DraftPlace>();
  /** The ids sent or deleted, here or elsewhere. */
  let over = new Set<string>();
  /** The ids deleted here that the server is still to be told of. */
  let ending = new Set<string>();
  /** The boxes whose save was refused: not tried again before the list is read again. */
  let held = new Set<string>();
  /** The boxes given a new id because the server knew theirs in another box. */
  let renamed = new Set<string>();
  /** The boxes that did not take a change from elsewhere because the cursor was in them. */
  let behind = new Set<string>();
  const focused = new Set<string>();

  let typingIn: string | null = null;
  let unwrittenSince: number | null = null;
  let cancelStore: (() => void) | null = null;
  let cancelUpload: (() => void) | null = null;
  let cancelRetry: (() => void) | null = null;

  /** Whether the server's list is to be read before anything is sent. */
  let isStale = true;
  /** The server keeps no drafts, as of this connection. */
  let isUnsupported = false;
  let isConnected = false;
  let saving: { readonly key: string; readonly id: string; readonly done: Promise<void> } | null =
    null;
  /** A time heard for the draft being saved: later than the answer's, someone else saved it too. */
  let heardWhileSaving: string | null = null;
  let detach: (() => void) | null = null;

  const publish = (problem: string | null = snapshot.problem) => {
    snapshot = {
      drafts: [...drafts.values()]
        .filter(({ isSending }) => !isSending)
        .sort((a, b) => b.updatedAt - a.updatedAt),
      problem,
    };
    for (const listener of listeners) {
      listener();
    }
  };

  const show = (key: string, box: Pick<BoxText, "text" | "picked">, isTyped = false) => {
    const { revision } = shown.get(key) ?? emptyBox;
    shown.set(key, {
      ready: true,
      text: box.text,
      picked: box.picked,
      revision: isTyped ? revision : revision + 1,
    });
    for (const listener of boxListeners.get(key) ?? []) {
      listener();
    }
  };

  const showDraft = (draft: Draft) => {
    show(keyOf(draft), draft);
  };

  // ------------------------------------------------------------------------
  // The phone's store.

  const writeStore = () => {
    cancelStore?.();
    cancelStore = null;
    unwrittenSince = null;
    const bound = binding;
    const cache = services.cache();
    if (bound === null || unwritten.size === 0) {
      return;
    }
    const { accountId, workspaceId } = bound;
    for (const [key, place] of unwritten) {
      const draft = drafts.get(key);
      if (draft?.isSending === true) {
        continue;
      }
      unwritten.delete(key);
      const writing =
        draft === undefined
          ? cache?.deleteDraft({ accountId, workspaceId, ...place })
          : cache?.saveDraft(accountId, workspaceId, { ...draft, draftId: draft.id });
      void writing?.catch(() => undefined);
    }
    publish();
  };

  const changedHere = (place: DraftPlace) => {
    unwritten.set(keyOf(place), place);
  };

  const writeStoreSoon = () => {
    const now = services.now();
    unwrittenSince ??= now;
    cancelStore?.();
    cancelStore = services.setTimer(
      writeStore,
      Math.max(0, Math.min(storeDelayMillis, unwrittenSince + storeMaxWaitMillis - now)),
    );
  };

  // ------------------------------------------------------------------------
  // One draft.

  const begun = ({ channelId, parentMessageId }: DraftPlace, text: string): Draft => ({
    channelId,
    parentMessageId,
    id: services.newId(),
    text,
    picked: [],
    updatedAt: services.now(),
    serverUpdatedAt: null,
    leftPhone: false,
    isChanged: true,
    shared: null,
    isSending: false,
  });

  const keep = (draft: Draft) => {
    drafts.set(keyOf(draft), draft);
    changedHere(draft);
  };

  /**
   * `draft` is over: the server is told, if it may have it. Written before
   * its box is, so an app closed between the two never sends it up again.
   */
  const end = (draft: Draft) => {
    over.add(draft.id);
    const bound = binding;
    if (!draft.leftPhone || bound === null) {
      return;
    }
    ending.add(draft.id);
    void services
      .cache()
      ?.addEndedDraft(bound.accountId, bound.workspaceId, draft.id)
      .catch(() => undefined);
  };

  const forget = (draft: Draft) => {
    drafts.delete(keyOf(draft));
    changedHere(draft);
  };

  /** Goes on with `draft`'s words under a new id. */
  const renew = (draft: Draft) => {
    keep({
      ...draft,
      id: services.newId(),
      serverUpdatedAt: null,
      leftPhone: false,
      isChanged: true,
      isSending: false,
    });
  };

  const empty = (draft: Draft) => {
    forget(draft);
    behind.delete(keyOf(draft));
    show(keyOf(draft), emptyBox);
  };

  /** `draft` was sent or deleted elsewhere: gone here too, unless `isTyping` in it goes on. */
  const endedElsewhere = (draft: Draft, isTyping: boolean) => {
    over.add(draft.id);
    if (draft.isSending) {
      return;
    }
    if (!isTyping) {
      empty(draft);
    } else if (draft.isChanged) {
      renew(draft);
    } else {
      behind.add(keyOf(draft));
    }
  };

  /** The box at `place` holds `text` now, by the person's hand or a share. */
  const edit = (
    place: DraftPlace,
    text: string,
    picked: ReadonlyArray<PickedPerson> | null,
    shared: string | null = null,
  ) => {
    const key = keyOf(place);
    const before = drafts.get(key);
    if (isEmptyDraftText(text)) {
      if (before !== undefined) {
        forget(before);
        if (!before.isSending) {
          end(before);
        }
      }
      return;
    }
    // Words typed on into a draft that is over are a new one.
    const draft = before === undefined || over.has(before.id) ? begun(place, text) : before;
    keep({ ...draft, text, picked, updatedAt: services.now(), isChanged: true, shared });
  };

  const adopt = (listed: MessageDraft) => {
    const draft: Draft = {
      channelId: listed.channelId,
      parentMessageId: listed.parentMessageId,
      id: listed.id,
      text: listed.text,
      picked: listed.picked,
      updatedAt: Date.parse(listed.updatedAt),
      serverUpdatedAt: listed.updatedAt,
      leftPhone: true,
      isChanged: false,
      shared: null,
      isSending: false,
    };
    keep(draft);
    behind.delete(keyOf(draft));
    showDraft(draft);
  };

  const addShared = (place: DraftPlace, added: string) => {
    const key = keyOf(place);
    const box = shown.get(key) ?? emptyBox;
    const text = mergeSharedDraft(box.text, added);
    if (text === box.text) {
      return;
    }
    const before = drafts.get(key);
    const isOnlyShared = before === undefined || before.shared !== null || !before.isChanged;
    show(key, { text, picked: box.picked });
    edit(
      place,
      text,
      box.picked,
      isOnlyShared ? mergeSharedDraft(before?.shared ?? "", added) : null,
    );
  };

  // ------------------------------------------------------------------------
  // The server.

  const current = (started: number) => started === generation;

  /** The server has a listed draft: shown here, unless this phone has something newer. */
  const take = (listed: MessageDraft) => {
    if (over.has(listed.id)) {
      return;
    }
    const key = keyOf(listed);
    const mine = drafts.get(key);
    if (mine === undefined) {
      // Only an empty box fills by itself.
      if ((shown.get(key)?.text ?? "") === "") {
        adopt(listed);
      }
      return;
    }
    const isSame = mine.id === listed.id;
    if (mine.isSending || (isSame && !isLater(listed.updatedAt, mine.serverUpdatedAt))) {
      return;
    }
    if (mine.shared !== null) {
      adopt(listed);
      addShared(listed, mine.shared);
    } else if (mine.isChanged) {
      // The last save wins, and this one is still to come.
      if (isSame) {
        keep({ ...mine, serverUpdatedAt: listed.updatedAt });
      }
    } else if (focused.has(key)) {
      behind.add(key);
    } else {
      adopt(listed);
    }
  };

  /** The server had `draft` and lists it no more: sent, deleted or replaced, or not writable now. */
  const missing = (draft: Draft) => {
    if (draft.isSending) {
      return;
    }
    if (draft.shared !== null) {
      const kept: Draft = { ...begun(draft, draft.shared), shared: draft.shared };
      keep(kept);
      showDraft(kept);
    } else if (draft.isChanged) {
      // Its save is still to come, and the answer says whether it is over.
      return;
    } else if (focused.has(keyOf(draft))) {
      behind.add(keyOf(draft));
    } else {
      empty(draft);
    }
  };

  const failed = (bound: WorkspaceBinding, failure: ApiFailure) => {
    if (failure.kind === "unauthorized") {
      services.onSessionEnded(bound.accountId);
    } else if (failure.kind === "server" && failure.status === 404) {
      isUnsupported = true;
    }
  };

  const readList = async (started: number, bound: WorkspaceBinding): Promise<boolean> => {
    isStale = false;
    const result = await api.listDrafts(bound.token, bound.workspaceId);
    if (!current(started)) {
      return false;
    }
    if (!result.ok) {
      isStale = true;
      failed(bound, result.error);
      return false;
    }
    held.clear();
    const listed = result.value.drafts;
    const ids = new Set(listed.map(({ id }) => id));
    for (const draft of drafts.values()) {
      if (draft.serverUpdatedAt !== null && !ids.has(draft.id)) {
        missing(draft);
      }
    }
    for (const draft of listed) {
      take(draft);
    }
    for (const draft of drafts.values()) {
      if (draft.shared !== null) {
        drafts.set(keyOf(draft), { ...draft, shared: null });
      }
    }
    writeStore();
    publish(null);
    return true;
  };

  const sendEnded = async (started: number, bound: WorkspaceBinding, id: string) => {
    const result = await api.deleteDraft(bound.token, bound.workspaceId, id);
    if (!current(started)) {
      return false;
    }
    if (!result.ok) {
      failed(bound, result.error);
      if (waits(result.error)) {
        return false;
      }
    }
    ending.delete(id);
    // One draft fewer: one the server had no room for may go.
    held.clear();
    await services
      .cache()
      ?.forgetEndedDraft(bound.accountId, bound.workspaceId, id)
      .catch(() => undefined);
    return true;
  };

  /** Whether a message written in the draft's box is still going out: the next draft waits for it. */
  const isInLine = (place: DraftPlace) =>
    queue
      .getSnapshot()
      .entries.some(
        (entry) =>
          entry.status !== "failed" &&
          entry.channelId === place.channelId &&
          entry.parentMessageId === place.parentMessageId,
      );

  const nextToSave = () =>
    [...drafts.values()].find(
      (draft) =>
        draft.isChanged &&
        !draft.isSending &&
        keyOf(draft) !== typingIn &&
        !held.has(keyOf(draft)) &&
        messageTextProblem(draft.text) === undefined &&
        !isInLine(draft),
    );

  const save = async (started: number, bound: WorkspaceBinding, sent: Draft): Promise<boolean> => {
    const key = keyOf(sent);
    const result = await api.saveDraft(bound.token, bound.workspaceId, {
      ...sent,
      picked: picksToSave(sent),
    });
    if (!current(started)) {
      return false;
    }
    const now = drafts.get(key);
    const draft = now?.id === sent.id ? now : undefined;
    const isUntouched = draft?.text === sent.text && draft.picked === sent.picked;
    if (!result.ok) {
      failed(bound, result.error);
      if (waits(result.error)) {
        return false;
      }
      const tag = result.error.kind === "refused" ? result.error.tag : null;
      if (tag === "InvalidWorkspaceRequest" && draft !== undefined && !renamed.has(key)) {
        renamed.add(key);
        renew(draft);
      } else {
        held.add(key);
      }
      publish(tag === "MessageDraftLimitReached" ? messageDraftLimitRefusal : snapshot.problem);
      return true;
    }
    const { updatedAt } = result.value;
    if (updatedAt === null) {
      over.add(sent.id);
      if (draft !== undefined) {
        endedElsewhere(draft, focused.has(key) || !isUntouched);
      }
    } else if (draft !== undefined) {
      renamed.delete(key);
      keep({ ...draft, serverUpdatedAt: updatedAt, isChanged: !isUntouched, shared: null });
      if (heardWhileSaving !== null && isLater(heardWhileSaving, updatedAt)) {
        isStale = true;
      }
    }
    writeStore();
    return true;
  };

  /** Saves `draft`, marked first as one the server may have, also if the app closes now. */
  const saveNext = async (started: number, bound: WorkspaceBinding, draft: Draft) => {
    const leaving: Draft = { ...draft, leftPhone: true };
    drafts.set(keyOf(draft), leaving);
    heardWhileSaving = null;
    const done = (async () => {
      if (!draft.leftPhone) {
        await services
          .cache()
          ?.saveDraft(bound.accountId, bound.workspaceId, { ...leaving, draftId: leaving.id })
          .catch(() => undefined);
      }
      return current(started) && (await save(started, bound, leaving));
    })();
    const mine = { key: keyOf(draft), id: draft.id, done: done.then(() => undefined) };
    saving = mine;
    const goesOn = await done;
    if (saving === mine) {
      saving = null;
    }
    return goesOn;
  };

  /** Asks the server the one next thing there is to ask; answers whether there may be more. */
  const askNext = async (started: number, bound: WorkspaceBinding): Promise<boolean> => {
    if (!current(started) || isUnsupported) {
      return false;
    }
    if (isStale) {
      return readList(started, bound);
    }
    const [ended] = ending;
    if (ended !== undefined) {
      return sendEnded(started, bound, ended);
    }
    const next = nextToSave();
    return next !== undefined && saveNext(started, bound, next);
  };

  const sync = async () => {
    const started = generation;
    const bound = binding;
    if (bound === null) {
      return;
    }
    cancelRetry?.();
    cancelRetry = null;
    await loaded;
    let goesOn = true;
    while (goesOn) {
      goesOn = await askNext(started, bound);
    }
    const isLeft = isStale || ending.size > 0 || nextToSave() !== undefined;
    if (current(started) && isConnected && !isUnsupported && isLeft) {
      cancelRetry = services.setTimer(syncNow, retryMillis);
    }
  };

  let runSync = coalesced(sync);

  function syncNow() {
    void runSync();
  }

  /** The typing is over for now: everything is written, and goes to the server. */
  const pause = () => {
    cancelUpload?.();
    cancelUpload = null;
    typingIn = null;
    writeStore();
    syncNow();
  };

  const pauseSoon = (key: string) => {
    typingIn = key;
    writeStoreSoon();
    cancelUpload?.();
    cancelUpload = services.setTimer(pause, uploadPauseMillis);
  };

  // ------------------------------------------------------------------------
  // The workspace.

  const load = async (started: number, bound: WorkspaceBinding) => {
    const cache = services.cache();
    const [rows, ended] = await Promise.all([
      cache?.listDrafts(bound.accountId, bound.workspaceId).catch(() => []) ?? [],
      cache?.listEndedDrafts(bound.accountId, bound.workspaceId).catch(() => []) ?? [],
      queue.ready(),
    ]);
    if (!current(started)) {
      return;
    }
    ending = new Set(ended);
    over = new Set(ended);
    for (const { draftId } of queue.getSnapshot().entries) {
      if (draftId !== null) {
        over.add(draftId);
      }
    }
    for (const row of rows) {
      const draft: Draft = {
        ...row,
        id: row.draftId ?? services.newId(),
        shared: null,
        isSending: false,
      };
      if (over.has(draft.id)) {
        changedHere(draft);
        continue;
      }
      drafts.set(keyOf(draft), draft);
      showDraft(draft);
      if (row.draftId === null) {
        changedHere(draft);
      }
    }
    ready = true;
    writeStore();
    publish();
    for (const [, each] of boxListeners) {
      for (const listener of each) {
        listener();
      }
    }
  };

  /** Lets go of all that is held of a workspace. */
  const reset = () => {
    ready = false;
    drafts = new Map();
    shown = new Map();
    typedUnbound = new Map();
    unwritten = new Map();
    over = new Set();
    ending = new Set();
    held = new Set();
    renamed = new Set();
    behind = new Set();
    publish(null);
  };

  const bind = (next: WorkspaceBinding | null) => {
    if (sameBinding(binding, next)) {
      return;
    }
    // The last keys, while it is still known whose they are.
    writeStore();
    cancelUpload?.();
    cancelUpload = null;
    cancelRetry?.();
    cancelRetry = null;
    typingIn = null;
    generation += 1;
    runSync = coalesced(sync);
    saving = null;
    isStale = true;
    isUnsupported = false;
    binding = next;
    if (next === null) {
      return;
    }
    if (isSamePlace(account, next) && ready) {
      for (const [key, place] of typedUnbound) {
        const box = shown.get(key) ?? emptyBox;
        edit(place, box.text, box.picked);
      }
      typedUnbound.clear();
      writeStore();
    } else {
      account = { accountId: next.accountId, workspaceId: next.workspaceId };
      reset();
      loaded = load(generation, next);
    }
    syncNow();
  };

  const heard = (notice: LiveNotice) => {
    if (notice["_tag"] === "ChannelsChanged") {
      isStale = true;
      syncNow();
      return;
    }
    if (notice["_tag"] !== "MessageDraftChanged") {
      return;
    }
    const { draftId, updatedAt } = notice;
    const draft = [...drafts.values()].find(({ id }) => id === draftId);
    if (updatedAt === null) {
      over.add(draftId);
      if (draft !== undefined) {
        const key = keyOf(draft);
        endedElsewhere(draft, focused.has(key) || typingIn === key);
        writeStore();
      }
    } else if (saving?.id === draftId) {
      heardWhileSaving = updatedAt;
    } else if (!over.has(draftId) && isLater(updatedAt, draft?.serverUpdatedAt ?? null)) {
      isStale = true;
      syncNow();
    }
  };

  const liveStatus = (status: LiveStatus) => {
    const connects = status === "connected" && !isConnected;
    isConnected = status === "connected";
    if (connects) {
      isStale = true;
      isUnsupported = false;
      syncNow();
    }
  };

  const type = (place: DraftPlace, text: string, picked: ReadonlyArray<PickedPerson> | null) => {
    const key = keyOf(place);
    show(key, { text, picked }, true);
    if (binding === null) {
      typedUnbound.set(key, place);
      return;
    }
    edit(place, text, picked);
    pauseSoon(key);
  };

  return {
    getSnapshot: () => snapshot,

    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    /** Joins the workspace, the send queue and the app's comings and goings. */
    start: () => {
      if (detach !== null) {
        return;
      }
      const leaving = [
        services.workspace.attach({ bind, heard, liveStatus }),
        queue.subscribe(() => {
          // A message answered may let the next draft of its box go.
          if ([...drafts.values()].some(({ isChanged }) => isChanged)) {
            syncNow();
          }
        }),
        queue.onDiscarded((draftId) => {
          over.add(draftId);
          ending.add(draftId);
          syncNow();
        }),
        services.appActivity.subscribe(pause),
      ];
      queue.setBeforeSend((entry) =>
        saving !== null && saving.key === keyOf(entry) ? saving.done : Promise.resolve(),
      );
      detach = () => {
        for (const stop of leaving) {
          stop();
        }
      };
    },

    /**
     * The box at `place`, of the account and workspace `whose` names: with
     * another one bound it shows nothing and takes nothing, so no word of
     * one is ever put in another.
     */
    openBox: (whose: () => Account | null, place: DraftPlace): DraftBox => {
      const key = keyOf(place);
      const isHere = () => ready && isSamePlace(whose(), account);
      return {
        getSnapshot: () => (isHere() ? (shown.get(key) ?? emptyBox) : notReady),
        subscribe: (listener) => {
          const own = boxListeners.get(key) ?? new Set();
          boxListeners.set(key, own.add(listener));
          return () => {
            own.delete(listener);
            if (own.size === 0) {
              boxListeners.delete(key);
            }
          };
        },
        type: (text, picked) => {
          if (isHere()) {
            type(place, text, picked);
          }
        },
        addShared: (text) => {
          if (isHere() && binding !== null) {
            addShared(place, text);
            pauseSoon(key);
          }
        },
        focus: () => {
          focused.add(key);
        },
        leave: () => {
          focused.delete(key);
          if (behind.delete(key)) {
            isStale = true;
          }
          pause();
        },
      };
    },

    /**
     * Runs `send` with the draft of the box at `place`, if it has one. Sent
     * (put in line), the draft is over and the box empties, unless more was
     * typed meanwhile; not sent, the words stay in the box as a new draft.
     */
    whileSending: async (
      place: DraftPlace,
      send: (draft: SentDraft | null) => Promise<ActionResult<unknown>>,
    ): Promise<ActionResult<unknown>> => {
      const key = keyOf(place);
      const sent = drafts.get(key);
      if (sent === undefined) {
        const done = await send(null);
        if (done.ok && isEmptyDraftText(shown.get(key)?.text ?? "")) {
          show(key, emptyBox);
        }
        return done;
      }
      const whose = account;
      writeStore();
      drafts.set(key, { ...sent, isSending: true });
      publish();
      const result = await send({ id: sent.id, leftPhone: sent.leftPhone }).catch(
        (): ActionResult<unknown> => ({
          ok: false,
          problem: "Couldn't send your message. Try again.",
        }),
      );
      if (account !== whose) {
        return result;
      }
      const now = drafts.get(key);
      const draft = now?.id === sent.id ? now : undefined;
      if (result.ok) {
        over.add(sent.id);
      } else {
        end(sent);
      }
      if (result.ok && draft?.text === sent.text) {
        empty(draft);
      } else if (draft !== undefined) {
        renew(draft);
      }
      writeStore();
      syncNow();
      return result;
    },

    /** Deletes the draft of the box at `place`, here at once and on the server. */
    remove: (place: DraftPlace) => {
      const draft = drafts.get(keyOf(place));
      if (draft === undefined || draft.isSending || binding === null) {
        return;
      }
      empty(draft);
      end(draft);
      writeStore();
      syncNow();
    },

    /**
     * The phone's store dropped an account or a workspace that is no longer
     * open: so does the memory, or coming back would bring its drafts back.
     */
    forgetClosed: () => {
      if (binding === null) {
        account = null;
        reset();
      }
    },

    /** Resolves once the bound workspace's drafts were read from the phone's store. */
    ready: () => loaded,

    /** Reads the server's list again: pull to refresh. */
    refresh: async () => {
      isStale = true;
      await runSync();
    },
  };
};

export type DraftsController = ReturnType<typeof createDraftsController>;
