import { isEmptyDraftText, messageDraftLimitRefusal } from "@zeke/shared/messageDraftRules";
import { maxMentionedPeople } from "@zeke/shared/mentionTokens";
import { messageTextProblem } from "@zeke/shared/messageText";
import type { ApiClient, ApiFailure } from "../lib/apiClient.ts";
import type { CacheDb, CachedDraft } from "../lib/cacheDb.ts";
import type { SetTimer } from "../lib/liveRoom.ts";
import { type PickedPerson, picksWritten } from "../lib/mentionPicker.ts";
import { mergeSharedDraft } from "../lib/shareModel.ts";
import type { DraftPick, MessageDraft } from "../lib/wire.ts";
import { coalesced } from "./coalesced.ts";
import type { EnqueueResult, SendQueue, SentDraft } from "./sendQueue.ts";
import type { WorkspaceBinding } from "./workspaceController.ts";

/**
 * The drafts of one account in one workspace, a box each. It lives on while
 * another workspace is open, so what was begun in it ends in it: an answer,
 * a message being put in line, a write to the phone's store.
 *
 * - Memory changes first, at once. What must be true together in the
 *   phone's store is one write (`write`), and nothing is uploaded before
 *   the store holds that the server may have it.
 * - Each box has one line of requests, and each waits for the one before:
 *   its saves, its deletes and its messages (`inTurn`). Beside the
 *   messages, the book asks one thing at a time: the list, then what is to
 *   be deleted, then what is to be saved.
 * - A send and a delete name the draft they were begun with, its id and its
 *   words. Whatever the box holds by then, if it is not that, stays.
 * - An id sent or deleted is `over`: words still in the box go on as a new
 *   draft.
 *
 * Nothing here logs, and no text goes anywhere but the store and the server.
 */

export interface DraftBookServices {
  readonly api: ApiClient;
  readonly cache: () => CacheDb | null;
  readonly now: () => number;
  readonly newId: () => string;
  readonly setTimer: SetTimer;
  readonly queue: Pick<SendQueue, "getSnapshot" | "ready">;
  readonly onSessionEnded: (accountId: string) => void;
}

export type DraftAccount = Pick<WorkspaceBinding, "accountId" | "workspaceId">;

/** A message box: a channel's own, or a thread's. */
export interface DraftPlace {
  readonly channelId: string;
  readonly parentMessageId: string | null;
}

/** What someone saw in a box when they sent or deleted it: `id` is `null` for no draft. */
export interface WrittenDraft {
  readonly id: string | null;
  readonly text: string;
}

/** A message that is of no box's draft. */
export const nothingWritten: WrittenDraft = { id: null, text: "" };

/** What a message box shows. */
export interface BoxText extends WrittenDraft {
  /** `false` until the phone's store was read: nothing can be typed yet. */
  readonly ready: boolean;
  readonly picked: ReadonlyArray<PickedPerson>;
  /**
   * The text an app from before picks were kept left here, or `null`: the
   * names in it, and no other, are taken as picked (`restoreDraftPicks`).
   */
  readonly restored: string | null;
  /** Grows when the text changed other than by typing here: sent, shared, or taken from elsewhere. */
  readonly revision: number;
}

export interface DraftItem extends DraftPlace, WrittenDraft {
  readonly id: string;
  readonly updatedAt: number;
}

export interface DraftsSnapshot {
  /** The workspace's drafts, newest first. */
  readonly drafts: ReadonlyArray<DraftItem>;
  /** Why some stay on this phone alone, or `null`. */
  readonly problem: string | null;
}

interface Box extends DraftPlace {
  /** The draft in it; `null` when it holds nothing, or only spaces. */
  draft: CachedDraft | null;
  /** The words taken out to be put in line as a message, until they are, or go back in. */
  outgoing: CachedDraft | null;
  shown: BoxText;
  /** The openings of the box the cursor is in, and whether anything was typed in each. */
  readonly inside: Map<object, boolean>;
  /** It did not take a change from elsewhere, because someone was in it. */
  isBehind: boolean;
  /** Why its last save was refused: not tried again before the list is read, or there is room. */
  refusal: "limit" | "other" | null;
  /** It got a new id because the server knew its own in another box. */
  isRenamed: boolean;
  /** Texts of its draft whose saves got no answer: one may still arrive there, after a newer one. */
  readonly unanswered: Set<string>;
  /** Its last request: the next one waits for it. */
  line: Promise<unknown>;
}

const emptyText: BoxText = {
  ready: true,
  id: null,
  text: "",
  picked: [],
  restored: null,
  revision: 0,
};

export const emptyDrafts: DraftsSnapshot = { drafts: [], problem: null };

/** How long after the last key the phone's store is written, and the most it waits while typing goes on. */
const storeDelayMillis = 250;
const storeMaxWaitMillis = 1500;

/** The pause in typing after which a draft goes to the server. */
export const uploadPauseMillis = 2000;

/** While connected, how long after the server could not answer it is asked again. */
const retryMillis = 60_000;

export const placeKeyOf = ({ channelId, parentMessageId }: DraftPlace) =>
  parentMessageId === null ? channelId : `${channelId} ${parentMessageId}`;

const isLater = (a: string, b: string | null) => b === null || Date.parse(a) > Date.parse(b);

/** The picked people as the server takes them (`SaveMessageDraftRequest`): those still written. */
const picksToSave = ({ text, picked }: CachedDraft): ReadonlyArray<DraftPick> =>
  picksWritten(text, picked ?? [])
    .filter(({ userId, name }) =>
      [userId, name].every((each) => each.length <= 500 && messageTextProblem(each) === undefined),
    )
    .slice(0, maxMentionedPeople)
    .map(({ userId, name, slack }) => ({ userId, name, ...(slack === true ? { slack } : {}) }));

/** A failure that says nothing about what was asked: it is asked again later as it is. */
const isPassing = (failure: ApiFailure) =>
  failure.kind === "server"
    ? failure.status >= 500 || [404, 408, 429].includes(failure.status)
    : failure.kind !== "refused";

export const createDraftBook = (
  services: DraftBookServices,
  account: DraftAccount,
  tell: { readonly list: () => void; readonly box: (key: string) => void },
) => {
  const { api } = services;
  const { accountId, workspaceId } = account;
  /** The session to ask with; `null` while another workspace is open: then nothing new is asked. */
  let token: string | null = null;
  let isReady = false;
  /** Its account or workspace is gone from this phone: it writes nothing more. */
  let isClosed = false;

  const boxes = new Map<string, Box>();
  /** The ids sent or deleted, here or elsewhere. */
  const over = new Set<string>();
  /** The drafts deleted here that the server is still to be told of. */
  const ending = new Map<string, { readonly place: DraftPlace; isRefused: boolean }>();
  /** What changed since the phone's store was last written. */
  const unwritten = new Set<Box>();
  const unwrittenEnds = new Set<string>();

  let typingIn: Box | null = null;
  let unwrittenSince: number | null = null;
  let cancelStore: (() => void) | null = null;
  let cancelUpload: (() => void) | null = null;
  let cancelRetry: (() => void) | null = null;

  /** Whether the server's list is to be read before anything is sent. */
  let isStale = true;
  /** The server keeps no drafts, as of this connection. */
  let isUnsupported = false;
  let isConnected = false;
  /** The save on its way, and the latest time heard for its draft meanwhile. */
  let saving: { readonly id: string; heard: string | null } | null = null;

  let snapshot = emptyDrafts;

  const publish = () => {
    const all = [...boxes.values()];
    snapshot = {
      drafts: all
        .flatMap(({ draft }) => (draft === null ? [] : [draft]))
        .sort((a, b) => b.updatedAt - a.updatedAt),
      problem: all.some(({ refusal }) => refusal === "limit") ? messageDraftLimitRefusal : null,
    };
    tell.list();
  };

  const boxAt = ({ channelId, parentMessageId }: DraftPlace): Box => {
    const key = placeKeyOf({ channelId, parentMessageId });
    let box = boxes.get(key);
    if (box === undefined) {
      box = {
        channelId,
        parentMessageId,
        draft: null,
        outgoing: null,
        shown: emptyText,
        inside: new Map(),
        isBehind: false,
        refusal: null,
        isRenamed: false,
        unanswered: new Set(),
        line: Promise.resolve(),
      };
      boxes.set(key, box);
    }
    return box;
  };

  // ------------------------------------------------------------------------
  // The phone's store.

  /** Writes all that changed, together; answers whether the store holds it. */
  const write = async (): Promise<boolean> => {
    cancelStore?.();
    cancelStore = null;
    unwrittenSince = null;
    if (isClosed) {
      return false;
    }
    // A box whose words are being put in line keeps its row: that step takes the row away.
    const changed = [...unwritten].filter((box) => box.draft !== null || box.outgoing === null);
    const ended = [...unwrittenEnds];
    if (changed.length === 0 && ended.length === 0) {
      return true;
    }
    for (const box of changed) {
      unwritten.delete(box);
    }
    unwrittenEnds.clear();
    publish();
    try {
      await services.cache()?.writeDrafts(accountId, workspaceId, {
        boxes: changed.map(({ channelId, parentMessageId, draft }) => ({
          channelId,
          parentMessageId,
          draft,
        })),
        ended: ended.flatMap((id) => {
          const place = ending.get(id)?.place;
          return place === undefined ? [] : [{ id, ...place }];
        }),
      });
      return true;
    } catch {
      for (const box of changed) {
        unwritten.add(box);
      }
      for (const id of ended) {
        unwrittenEnds.add(id);
      }
      // A key sooner writes it too.
      cancelStore ??= isClosed ? null : services.setTimer(() => void write(), retryMillis);
      return false;
    }
  };

  const writeSoon = () => {
    const now = services.now();
    unwrittenSince ??= now;
    cancelStore?.();
    cancelStore = services.setTimer(
      () => void write(),
      Math.max(0, Math.min(storeDelayMillis, unwrittenSince + storeMaxWaitMillis - now)),
    );
  };

  // ------------------------------------------------------------------------
  // One box.

  const show = (box: Box, change: Partial<BoxText>, isTyped = false) => {
    const { revision } = box.shown;
    box.shown = {
      ...box.shown,
      ...change,
      id: box.draft?.id ?? null,
      revision: isTyped ? revision : revision + 1,
    };
    tell.box(placeKeyOf(box));
  };

  /** The box holds `draft` now; its text still shows as it did. */
  const put = (box: Box, draft: CachedDraft | null) => {
    if (box.draft?.id !== draft?.id) {
      box.refusal = null;
      box.unanswered.clear();
    }
    box.draft = draft;
    unwritten.add(box);
    if (box.shown.id !== (draft?.id ?? null)) {
      show(box, {}, true);
    }
  };

  const fill = (box: Box, draft: CachedDraft | null) => {
    put(box, draft);
    box.isBehind = false;
    show(box, { text: draft?.text ?? "", picked: draft?.picked ?? [], restored: null });
  };

  const begun = ({ channelId, parentMessageId }: DraftPlace, text: string): CachedDraft => ({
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
  });

  /** Goes on with `draft`'s words under a new id. */
  const renewed = (draft: CachedDraft): CachedDraft => ({
    ...begun(draft, draft.text),
    picked: draft.picked,
    updatedAt: draft.updatedAt,
  });

  /** `draft` is over: the server is told, if it may have it. */
  const end = (draft: CachedDraft) => {
    over.add(draft.id);
    if (draft.leftPhone) {
      ending.set(draft.id, { place: draft, isRefused: false });
      unwrittenEnds.add(draft.id);
    }
  };

  /** Someone typed in the box, or stands in words of theirs: nothing from elsewhere changes it. */
  const isInUse = (box: Box) =>
    box.outgoing !== null ||
    [...box.inside.values()].some((hasTyped) => hasTyped || box.shown.text !== "");

  /** The draft in the box was sent or deleted elsewhere: gone here too, unless someone is typing on. */
  const endedElsewhere = (box: Box, draft: CachedDraft, isTyping: boolean) => {
    if (!isTyping) {
      fill(box, null);
    } else if (draft.isChanged) {
      put(box, renewed(draft));
    } else {
      box.isBehind = true;
    }
  };

  /** The box holds `text` now, by the person's hand or a share. */
  const edit = (
    box: Box,
    text: string,
    picked: ReadonlyArray<PickedPerson>,
    shared: string | null = null,
  ) => {
    const before = box.draft;
    if (isEmptyDraftText(text)) {
      if (before !== null) {
        put(box, null);
        end(before);
      }
      return;
    }
    // Words typed on into a draft that is over are a new one.
    const draft = before === null || over.has(before.id) ? begun(box, text) : before;
    put(box, { ...draft, text, picked, updatedAt: services.now(), isChanged: true, shared });
  };

  const addShared = (box: Box, added: string) => {
    const { text: before, picked } = box.shown;
    const text = mergeSharedDraft(before, added);
    if (text === before) {
      return;
    }
    const { draft } = box;
    const isOnlyShared = draft === null || draft.shared !== null || !draft.isChanged;
    edit(box, text, picked, isOnlyShared ? mergeSharedDraft(draft?.shared ?? "", added) : null);
    show(box, { text });
  };

  const adopt = (box: Box, listed: MessageDraft) => {
    fill(box, {
      ...listed,
      updatedAt: Date.parse(listed.updatedAt),
      serverUpdatedAt: listed.updatedAt,
      leftPhone: true,
      isChanged: false,
      shared: null,
    });
  };

  // ------------------------------------------------------------------------
  // The server.

  /** Runs `work` once the box's requests before it are answered. */
  const inLine = <A>(box: Box, work: () => Promise<A>): Promise<A> => {
    const turn = box.line.then(work);
    box.line = turn.catch(() => undefined);
    return turn;
  };

  const failed = (failure: ApiFailure) => {
    if (failure.kind === "unauthorized" && token !== null) {
      services.onSessionEnded(accountId);
    } else if (failure.kind === "server" && failure.status === 404) {
      isUnsupported = true;
    }
  };

  /** The server has a listed draft: shown here, unless this phone has something newer. */
  const take = (listed: MessageDraft) => {
    if (over.has(listed.id)) {
      return;
    }
    const box = boxAt(listed);
    const mine = box.draft;
    const isSame = mine?.id === listed.id;
    if (mine !== null && isSame && !isLater(listed.updatedAt, mine.serverUpdatedAt)) {
      return;
    }
    if (mine !== null && mine.shared !== null) {
      adopt(box, listed);
      addShared(box, mine.shared);
    } else if (mine !== null && isSame && box.unanswered.delete(listed.text)) {
      // Our own older words, saved there after the newer ones: those go up again.
      put(box, { ...mine, serverUpdatedAt: listed.updatedAt, isChanged: true });
    } else if (mine?.isChanged === true) {
      // The last save wins, and this one is still to come.
      if (isSame) {
        put(box, { ...mine, serverUpdatedAt: listed.updatedAt });
      }
    } else if (isInUse(box)) {
      box.isBehind = true;
    } else {
      adopt(box, listed);
    }
  };

  /** The server had the box's draft and lists it no more: over or replaced, or not writable now. */
  const missing = (box: Box, draft: CachedDraft) => {
    if (draft.shared !== null) {
      fill(box, { ...begun(draft, draft.shared), shared: draft.shared });
    } else if (draft.isChanged) {
      // Its save is still to come, and the answer says whether it is over.
      return;
    } else if (isInUse(box)) {
      box.isBehind = true;
    } else {
      fill(box, null);
    }
  };

  const readList = async (session: string): Promise<boolean> => {
    isStale = false;
    const result = await api.listDrafts(session, workspaceId);
    if (!result.ok) {
      isStale = true;
      failed(result.error);
      return false;
    }
    const listed = result.value.drafts;
    const ids = new Set(listed.map(({ id }) => id));
    for (const each of ending.values()) {
      each.isRefused = false;
    }
    for (const box of boxes.values()) {
      box.refusal = null;
      if (box.draft !== null && box.draft.serverUpdatedAt !== null && !ids.has(box.draft.id)) {
        missing(box, box.draft);
      }
    }
    for (const draft of listed) {
      take(draft);
    }
    for (const box of boxes.values()) {
      if (box.draft !== null && box.draft.shared !== null) {
        put(box, { ...box.draft, shared: null });
      }
    }
    publish();
    void write();
    return true;
  };

  /** There may be room for a draft the server had none for. */
  const madeRoom = () => {
    for (const box of boxes.values()) {
      if (box.refusal === "limit") {
        box.refusal = null;
      }
    }
  };

  /** Tells the server that a draft is over. Only a clear answer ends it, never a busy server. */
  const askEnd = async (id: string): Promise<boolean> => {
    const each = ending.get(id);
    if (each === undefined || token === null) {
      return true;
    }
    const result = await api.deleteDraft(token, workspaceId, id);
    if (!result.ok && result.error.kind !== "refused") {
      failed(result.error);
      each.isRefused = true;
      return !isPassing(result.error);
    }
    ending.delete(id);
    unwrittenEnds.delete(id);
    madeRoom();
    if (!isClosed) {
      await services
        .cache()
        ?.forgetEndedDraft(accountId, workspaceId, id)
        .catch(() => undefined);
    }
    return true;
  };

  const askSave = async (box: Box, session: string, sent: CachedDraft): Promise<boolean> => {
    const mine = { id: sent.id, heard: null as string | null };
    saving = mine;
    const result = await api.saveDraft(session, workspaceId, {
      ...sent,
      picked: picksToSave(sent),
    });
    saving = null;
    const draft = box.draft?.id === sent.id ? box.draft : null;
    if (!result.ok) {
      if (mine.heard !== null) {
        isStale = true;
      }
      failed(result.error);
      if (isPassing(result.error)) {
        if (draft !== null) {
          box.unanswered.add(sent.text);
        }
        return false;
      }
      const tag = result.error.kind === "refused" ? result.error.tag : null;
      if (tag === "InvalidWorkspaceRequest" && draft !== null && !box.isRenamed) {
        box.isRenamed = true;
        put(box, renewed(draft));
        void write();
      } else if (draft !== null) {
        box.refusal = tag === "MessageDraftLimitReached" ? "limit" : "other";
        publish();
      }
      return true;
    }
    const { updatedAt } = result.value;
    const isUntouched = draft !== null && draft.text === sent.text && draft.picked === sent.picked;
    if (updatedAt === null) {
      over.add(sent.id);
      if (draft !== null) {
        endedElsewhere(box, draft, box.inside.size > 0 || !isUntouched);
      }
    } else {
      box.isRenamed = false;
      if (draft !== null) {
        put(box, {
          ...draft,
          serverUpdatedAt: updatedAt,
          isChanged: !isUntouched,
          shared: isUntouched ? null : draft.shared,
        });
      }
      if (mine.heard !== null && isLater(mine.heard, updatedAt)) {
        isStale = true;
      }
    }
    publish();
    void write();
    return true;
  };

  /**
   * Saves the box's draft, once the store holds that the server may have
   * it: an app closed before the answer must know the id is to be ended.
   */
  const save = async (box: Box, draft: CachedDraft): Promise<boolean> => {
    if (!draft.leftPhone) {
      put(box, { ...draft, leftPhone: true });
      if (!(await write())) {
        if (box.draft?.id === draft.id) {
          put(box, { ...box.draft, leftPhone: false });
        }
        return false;
      }
    }
    return inLine(box, async () => {
      const sent = box.draft;
      return token === null || sent === null || sent.id !== draft.id || over.has(sent.id)
        ? true
        : askSave(box, token, sent);
    });
  };

  /** Whether a message written in the box is still going out: the next draft waits for it. */
  const hasMessageWaiting = (box: Box) =>
    services.queue
      .getSnapshot()
      .entries.some(
        (entry) =>
          entry.status !== "failed" &&
          entry.channelId === box.channelId &&
          entry.parentMessageId === box.parentMessageId,
      );

  const nextToEnd = () => [...ending].find(([, { isRefused }]) => !isRefused);

  const nextToSave = () =>
    [...boxes.values()].find(
      (box) =>
        box.draft?.isChanged === true &&
        box.outgoing === null &&
        box !== typingIn &&
        box.refusal === null &&
        messageTextProblem(box.draft.text) === undefined &&
        !hasMessageWaiting(box),
    );

  /** Asks the server the one next thing there is to ask; answers whether there may be more. */
  const askNext = async (): Promise<boolean> => {
    // The messages in line are read with each workspace opened, and a draft waits for them.
    await services.queue.ready();
    if (token === null || isClosed || isUnsupported) {
      return false;
    }
    if (isStale) {
      return readList(token);
    }
    const ended = nextToEnd();
    if (ended !== undefined) {
      return inLine(boxAt(ended[1].place), () => askEnd(ended[0]));
    }
    const box = nextToSave();
    return box !== undefined && box.draft !== null && save(box, box.draft);
  };

  const load = async () => {
    const kept = await services
      .cache()
      ?.loadDrafts(accountId, workspaceId)
      .catch(() => undefined);
    for (const { id, channelId, parentMessageId } of kept?.ended ?? []) {
      over.add(id);
      ending.set(id, { place: { channelId, parentMessageId }, isRefused: false });
    }
    for (const id of kept?.sent ?? []) {
      over.add(id);
    }
    for (const draft of kept?.drafts ?? []) {
      const box = boxAt(draft);
      if (over.has(draft.id)) {
        unwritten.add(box);
        continue;
      }
      box.draft = draft;
      show(box, {
        text: draft.text,
        picked: draft.picked ?? [],
        restored: draft.picked === null ? draft.text : null,
      });
    }
    isReady = true;
    for (const key of boxes.keys()) {
      tell.box(key);
    }
    publish();
  };

  const loaded = load();

  const sync = async () => {
    cancelRetry?.();
    cancelRetry = null;
    await loaded;
    let goesOn = true;
    while (goesOn) {
      goesOn = await askNext();
    }
    const isLeft = isStale || ending.size > 0 || nextToSave() !== undefined;
    if (token !== null && !isClosed && isConnected && !isUnsupported && isLeft) {
      cancelRetry = services.setTimer(() => {
        for (const each of ending.values()) {
          each.isRefused = false;
        }
        syncNow();
      }, retryMillis);
    }
  };

  const runSync = coalesced(sync);

  function syncNow() {
    if (token !== null) {
      void runSync();
    }
  }

  /** The typing is over for now: everything is written, and goes to the server. */
  const pause = () => {
    cancelUpload?.();
    cancelUpload = null;
    typingIn = null;
    void write();
    syncNow();
  };

  const pauseSoon = (box: Box) => {
    typingIn = box;
    writeSoon();
    cancelUpload?.();
    cancelUpload = services.setTimer(pause, uploadPauseMillis);
  };

  /** Takes up what the box let pass while someone was in it. */
  const catchUp = (box: Box) => {
    if (box.isBehind && box.outgoing === null && box.inside.size === 0) {
      box.isBehind = false;
      isStale = true;
    }
  };

  const boxOfDraft = (id: string) =>
    [...boxes.values()].find(({ draft, outgoing }) => draft?.id === id || outgoing?.id === id);

  return {
    account,

    getSnapshot: () => snapshot,

    /** Resolves once the drafts were read from the phone's store. */
    loaded,

    /** Its workspace opens, with `session`, or closes (`null`): what is under way still ends here. */
    open: (session: string | null) => {
      if (session === null) {
        // The last keys, which wait for no timer.
        pause();
        cancelRetry?.();
        cancelRetry = null;
      }
      token = session;
      isStale = true;
      isUnsupported = false;
      // The next room says so itself: until then its notices are missed.
      isConnected = false;
      syncNow();
    },

    /** Its account or workspace is gone from this phone. */
    close: () => {
      isClosed = true;
      token = null;
      for (const cancel of [cancelStore, cancelUpload, cancelRetry]) {
        cancel?.();
      }
    },

    setConnected: (connected: boolean) => {
      const connects = connected && !isConnected;
      isConnected = connected;
      if (connects) {
        isStale = true;
        isUnsupported = false;
        syncNow();
      }
    },

    /** Something the list depends on changed: channels won or lost, or the person asked. */
    refresh: async () => {
      isStale = true;
      if (token !== null) {
        await runSync();
      }
    },

    /** Another device, or this one, saved draft `id` at `updatedAt`, or ended it (`null`). */
    heard: (id: string, updatedAt: string | null) => {
      const box = boxOfDraft(id);
      if (updatedAt === null) {
        over.add(id);
        if (box !== undefined && box.draft?.id === id) {
          endedElsewhere(box, box.draft, box.inside.size > 0 || typingIn === box);
          publish();
          void write();
        }
      } else if (saving?.id === id) {
        saving.heard = isLater(updatedAt, saving.heard) ? updatedAt : saving.heard;
      } else if (!over.has(id) && isLater(updatedAt, box?.draft?.serverUpdatedAt ?? null)) {
        isStale = true;
        syncNow();
      }
    },

    pause,
    syncNow,

    /** What the box shows; nothing before the phone's store was read. */
    read: (place: DraftPlace): BoxText | null =>
      isReady && !isClosed ? (boxes.get(placeKeyOf(place))?.shown ?? emptyText) : null,

    /** The person changed the text, in the opening `by` of the box. */
    type: (place: DraftPlace, by: object, text: string, picked: ReadonlyArray<PickedPerson>) => {
      const box = boxAt(place);
      box.inside.set(by, true);
      edit(box, text, picked);
      show(box, { text, picked, restored: text === "" ? null : box.shown.restored }, true);
      pauseSoon(box);
    },

    addShared: (place: DraftPlace, text: string) => {
      const box = boxAt(place);
      addShared(box, text);
      pauseSoon(box);
    },

    enter: (place: DraftPlace, by: object) => {
      const { inside } = boxAt(place);
      inside.set(by, inside.get(by) ?? false);
    },

    leave: (place: DraftPlace, by: object) => {
      const box = boxAt(place);
      if (box.inside.delete(by) || typingIn === box) {
        catchUp(box);
        pause();
      }
    },

    /**
     * Has `enqueue` put `sent` in line as a message. If the box still holds
     * exactly that, it goes with the message and the box empties, unless
     * more was typed meanwhile; anything else in it stays. Not put in line,
     * the words go back.
     */
    send: async (
      place: DraftPlace,
      sent: WrittenDraft,
      enqueue: (draft: SentDraft | null) => Promise<EnqueueResult>,
    ): Promise<EnqueueResult> => {
      const box = boxAt(place);
      const { draft } = box;
      const mine =
        draft !== null && draft.id === sent.id && draft.text === sent.text ? draft : null;
      if (mine !== null) {
        // First written, then taken out of the box by the write that puts it in line.
        void write();
        box.outgoing = mine;
        box.draft = null;
        publish();
      }
      const result = await enqueue(mine).catch((): EnqueueResult => ({
        ok: false,
        problem: "Couldn't send your message. Try again.",
        mayBeSent: true,
      }));
      const more = box.draft;
      if (mine === null) {
        // Spaces around a message of files alone.
        if (result.ok && more === null && box.shown.text === sent.text) {
          show(box, { text: "", picked: [], restored: null });
        }
        return result;
      }
      box.outgoing = null;
      unwritten.add(box);
      if (result.ok) {
        over.add(mine.id);
        if (box.shown.text === sent.text) {
          if (more !== null) {
            end(more);
          }
          fill(box, null);
        }
      } else if (more !== null) {
        end(mine);
      } else if (result.mayBeSent === true || over.has(mine.id)) {
        end(mine);
        put(box, renewed(mine));
        show(box, { text: mine.text, picked: mine.picked ?? [] }, box.shown.text === mine.text);
      } else {
        put(box, mine);
        show(box, { text: mine.text, picked: mine.picked ?? [] }, box.shown.text === mine.text);
      }
      catchUp(box);
      publish();
      void write();
      syncNow();
      return result;
    },

    /** Runs a message's request in its box's line, after the deletes made in the box before it. */
    inTurn: <A>(place: DraftPlace, post: () => Promise<A>): Promise<A> => {
      const key = placeKeyOf(place);
      return inLine(boxAt(place), async () => {
        for (const [id, { place: of }] of ending) {
          if (placeKeyOf(of) === key) {
            await askEnd(id);
          }
        }
        return post();
      });
    },

    /** Deletes `item` if its box still holds just that, here at once and on the server. */
    remove: (item: DraftPlace & WrittenDraft) => {
      const box = boxAt(item);
      const { draft } = box;
      if (draft !== null && draft.id === item.id && draft.text === item.text) {
        fill(box, null);
        end(draft);
        void write();
        syncNow();
      }
      publish();
    },

    /** A message written as draft `id` was given up: the draft goes with it. */
    gaveUp: (place: DraftPlace, id: string) => {
      over.add(id);
      ending.set(id, { place, isRefused: false });
      unwrittenEnds.add(id);
      void write();
      syncNow();
    },

    /** A message was sent, and its draft with it. */
    sent: () => {
      madeRoom();
      publish();
      syncNow();
    },
  };
};

export type DraftBook = ReturnType<typeof createDraftBook>;
