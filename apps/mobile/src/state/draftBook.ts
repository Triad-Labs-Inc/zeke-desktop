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
import { readStored } from "./readStored.ts";
import type { EnqueueResult } from "./sendQueue.ts";
import type { WorkspaceBinding } from "./workspaceController.ts";

/**
 * The drafts of one account in one workspace, a box each. What is under way
 * when another workspace opens still ends here.
 *
 * - Memory changes first, at once; the phone's store and the server follow.
 *   What must be true together in the store is one write (`write`).
 * - The book asks the server one thing at a time (`sync`): the list, then
 *   what is to be deleted, then what is to be saved. Beside it only the
 *   messages go, each in the line of its box (`inTurn`).
 * - An id sent or deleted is `over`, from the moment Send is pressed: a key
 *   after that begins a new draft, so what a send or an answer is about is
 *   told by the id alone.
 *
 * Nothing here logs, and no text goes anywhere but the store and the server.
 */

export interface DraftBookServices {
  readonly api: ApiClient;
  readonly cache: () => CacheDb | null;
  readonly now: () => number;
  readonly newId: () => string;
  readonly setTimer: SetTimer;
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
  shown: BoxText;
  /** The openings of the box the cursor is in, and whether anything was typed in each. */
  readonly inside: Map<object, boolean>;
  /** How many messages written in it are being put in line now. */
  sends: number;
  /** Why its last save was refused: not tried again before the list is read, or there is room. */
  refusal: "limit" | "other" | null;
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

/** How long after a key the phone's store is written, with the keys that came since. */
const storeDelayMillis = 250;

/** The pause in typing after which a draft goes to the server. */
export const uploadPauseMillis = 2000;

/** How long after the server, or the phone's store, could not take something it is asked again. */
const retryMillis = 60_000;

export const placeKeyOf = ({ channelId, parentMessageId }: DraftPlace) =>
  parentMessageId === null ? channelId : `${channelId} ${parentMessageId}`;

const isLater = (a: string, b: string | null) => b === null || Date.parse(a) > Date.parse(b);

/**
 * Kept only to be copied, as its thread takes no reply any more: the server
 * has no such draft, and there is nothing to save. Not a draft of the list.
 */
const isOnlyHere = ({ serverUpdatedAt, isChanged, shared }: CachedDraft) =>
  serverUpdatedAt === null && !isChanged && shared === null;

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
  /** The last session, with which what is left goes out also after the workspace closed. */
  let token: string | null = null;
  let isOpen = false;
  let isReady = false;
  /** Let go of: it writes and asks nothing more. */
  let isClosed = false;

  const boxes = new Map<string, Box>();
  /** The ids sent or deleted, here or elsewhere. */
  const over = new Set<string>();
  /** The drafts deleted here that the server is still to be told of. */
  const ending = new Map<string, DraftPlace & { isStored: boolean }>();
  /** The boxes that changed since the phone's store took them. */
  const unwritten = new Set<Box>();

  let typingIn: Box | null = null;
  let cancelStore: (() => void) | null = null;
  let cancelUpload: (() => void) | null = null;
  let cancelRetry: (() => void) | null = null;

  /** Whether the server's list is to be read before anything is saved. */
  let isStale = true;
  /** A box did not take what the server has, because someone was in it. */
  let isBehind = false;
  /** The server keeps no drafts, as of this connection. */
  let isUnsupported = false;
  /** The times other saves were heard of since the list was read, this phone's own included. */
  const news = new Map<string, string>();
  /** The id whose save is on its way. */
  let saving: string | null = null;

  let snapshot = emptyDrafts;

  const publish = () => {
    const all = [...boxes.values()];
    snapshot = {
      drafts: all
        .flatMap(({ draft }) =>
          draft === null || over.has(draft.id) || isOnlyHere(draft) ? [] : [draft],
        )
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
        shown: emptyText,
        inside: new Map(),
        sends: 0,
        refusal: null,
        line: Promise.resolve(),
      };
      boxes.set(key, box);
    }
    return box;
  };

  const boxOf = (id: string) => [...boxes.values()].find(({ draft }) => draft?.id === id);

  // ------------------------------------------------------------------------
  // The phone's store.

  /** Shows the list as it is, and writes all that changed, together. */
  const write = async (): Promise<void> => {
    cancelStore?.();
    cancelStore = null;
    if (isClosed) {
      return;
    }
    publish();
    const changed = [...unwritten].map((box) => ({ box, draft: box.draft }));
    const ended = [...ending].filter(([, { isStored }]) => !isStored);
    if (changed.length === 0 && ended.length === 0) {
      return;
    }
    try {
      await services.cache()?.writeDrafts(accountId, workspaceId, {
        boxes: changed.map(({ box: { channelId, parentMessageId }, draft }) => ({
          channelId,
          parentMessageId,
          draft,
        })),
        ended: ended.map(([id, place]) => ({ id, ...place })),
      });
      for (const { box, draft } of changed) {
        if (box.draft === draft) {
          unwritten.delete(box);
        }
      }
      for (const [, each] of ended) {
        each.isStored = true;
      }
    } catch {
      writeSoon(retryMillis);
    }
  };

  function writeSoon(ms = storeDelayMillis) {
    cancelStore ??= isClosed ? null : services.setTimer(() => void write(), ms);
  }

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
    }
    box.draft = draft;
    unwritten.add(box);
    if (box.shown.id !== (draft?.id ?? null)) {
      show(box, {}, true);
    }
  };

  const fill = (box: Box, draft: CachedDraft | null) => {
    put(box, draft);
    show(box, { text: draft?.text ?? "", picked: draft?.picked ?? [], restored: null });
  };

  const begun = ({ channelId, parentMessageId }: DraftPlace, text = ""): CachedDraft => ({
    channelId,
    parentMessageId,
    id: services.newId(),
    text,
    picked: [],
    updatedAt: services.now(),
    serverUpdatedAt: null,
    isChanged: false,
    shared: null,
  });

  /** Goes on with `draft`'s words under a new id. */
  const renewed = (draft: CachedDraft): CachedDraft => ({
    ...draft,
    id: services.newId(),
    serverUpdatedAt: null,
    isChanged: true,
  });

  /** The person ended `draft`: the server is to be told, whether it has it or not. */
  const end = ({ id, channelId, parentMessageId }: CachedDraft) => {
    over.add(id);
    ending.set(id, { channelId, parentMessageId, isStored: false });
  };

  /** Someone typed in the box, or stands in words of theirs: nothing from elsewhere changes it. */
  const isInUse = (box: Box) =>
    [...box.inside.values()].some((hasTyped) => hasTyped || box.shown.text !== "");

  /**
   * The server has the box's draft no more: it goes here too. What the
   * person typed on in it meanwhile (`isTypedOn`) goes on as a new draft,
   * and so does text shared into it that the server never took.
   */
  const gone = (box: Box, draft: CachedDraft, isTypedOn = isInUse(box)) => {
    if (draft.isChanged && isTypedOn) {
      put(box, renewed(draft));
    } else if (draft.shared !== null) {
      fill(box, { ...begun(draft, draft.shared), shared: draft.shared });
    } else if (isInUse(box)) {
      // Only the screen has it now, until the box is left (`exit`).
      put(box, null);
      isBehind = true;
    } else {
      fill(box, null);
    }
  };

  const edit = (box: Box, text: string, picked: ReadonlyArray<PickedPerson>) => {
    const before = box.draft;
    if (isEmptyDraftText(text)) {
      if (before !== null) {
        put(box, null);
        end(before);
      }
      return;
    }
    // Words typed on into a draft that is over are a new one.
    const draft = before === null || over.has(before.id) ? begun(box) : before;
    const { shared } = draft;
    put(box, {
      ...draft,
      text,
      picked,
      updatedAt: services.now(),
      isChanged: true,
      shared: shared !== null && text.includes(shared) ? shared : null,
    });
  };

  const addShared = (box: Box, added: string) => {
    const mine = box.draft !== null && !over.has(box.draft.id) ? box.draft : null;
    // Words sent or deleted elsewhere, which only the cursor keeps on screen, don't go out again.
    const { text: before, picked } = mine === null && box.sends === 0 ? emptyText : box.shown;
    const text = mergeSharedDraft(before, added);
    if (text === before) {
      return;
    }
    const draft = mine ?? begun(box);
    const shared = mergeSharedDraft(draft.shared ?? "", added);
    put(box, { ...draft, text, picked, updatedAt: services.now(), shared });
    show(box, { text, picked });
  };

  const adopt = (box: Box, listed: MessageDraft) => {
    fill(box, {
      ...listed,
      updatedAt: Date.parse(listed.updatedAt),
      serverUpdatedAt: listed.updatedAt,
      isChanged: false,
      shared: null,
    });
  };

  // ------------------------------------------------------------------------
  // The server.

  /** The session to ask with, or `null` while there is nobody to ask. */
  const session = () => (isClosed || isUnsupported ? null : token);

  /** Runs `work` once the box's requests before it are answered. */
  const inLine = <A>(box: Box, work: () => Promise<A>): Promise<A> => {
    const turn = box.line.then(work);
    box.line = turn.catch(() => undefined);
    return turn;
  };

  const failed = (failure: ApiFailure) => {
    if (failure.kind === "unauthorized" || failure.kind === "offline") {
      // The list goes first again: while that fails too, nothing else is tried.
      isStale = true;
    }
    if (failure.kind === "unauthorized" && isOpen) {
      services.onSessionEnded(accountId);
    } else if (failure.kind === "server" && failure.status === 404) {
      isUnsupported = true;
    }
  };

  /** A draft ended, wherever: there may be room for one the server had none for. */
  const madeRoom = () => {
    for (const box of boxes.values()) {
      if (box.refusal === "limit") {
        box.refusal = null;
      }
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
    const isJoined = mine === null || mine.shared === null || listed.text.includes(mine.shared);
    if (isSame && !isLater(listed.updatedAt, mine.serverUpdatedAt)) {
      return;
    }
    if (
      isSame &&
      mine.text === listed.text &&
      JSON.stringify(picksToSave(mine)) === JSON.stringify(listed.picked)
    ) {
      // Our own save, whose answer was lost.
      put(box, { ...mine, serverUpdatedAt: listed.updatedAt, isChanged: false, shared: null });
    } else if (isSame && mine.isChanged) {
      // The last save wins, and this one is still to come.
      const shared = isJoined ? null : mine.shared;
      put(box, { ...mine, serverUpdatedAt: listed.updatedAt, shared });
    } else if (mine !== null && !mine.isChanged && mine.shared !== null && !isInUse(box)) {
      adopt(box, listed);
      if (!isJoined) {
        addShared(box, mine.shared);
      }
    } else if (mine?.isChanged === true || box.sends > 0 || isInUse(box)) {
      isBehind = true;
    } else {
      adopt(box, listed);
    }
  };

  /**
   * Whether the thread that draft `id` of `box` replies in is there, so the
   * draft can end elsewhere. One that is gone for good leaves the words on
   * this phone alone (`isOnlyHere`); without a clear answer they stay as
   * they are until the next list.
   */
  const isPlaceThere = async (box: Box, id: string, asking: string): Promise<boolean> => {
    if (box.parentMessageId === null) {
      return true;
    }
    const result = await api.listReplies(asking, workspaceId, box.channelId, box.parentMessageId);
    const isGone =
      !result.ok && result.error.kind === "refused" && result.error.tag === "MessageNotFound";
    if (isGone && box.draft?.id === id) {
      put(box, { ...box.draft, serverUpdatedAt: null, isChanged: false, shared: null });
    }
    return result.ok;
  };

  const readList = async (asking: string): Promise<boolean> => {
    isStale = false;
    news.clear();
    const result = await api.listDrafts(asking, workspaceId);
    if (!result.ok) {
      isStale = true;
      failed(result.error);
      return false;
    }
    const listed = result.value.drafts;
    const ids = new Set(listed.map(({ id }) => id));
    for (const box of boxes.values()) {
      box.refusal = null;
    }
    for (const draft of listed) {
      take(draft);
    }
    void write();
    for (const box of boxes.values()) {
      const { draft } = box;
      const isListed = draft === null || draft.serverUpdatedAt === null || ids.has(draft.id);
      // One changed here is saved, and the answer says whether it is over. One in a channel the
      // person can't write in now is listed again when they can.
      if (!isListed && !draft.isChanged && (await isPlaceThere(box, draft.id, asking))) {
        if (box.draft === draft && box.sends === 0) {
          gone(box, draft);
        }
      }
    }
    void write();
    return true;
  };

  /** Tells the server that a draft is over. Only a clear answer ends it, never a busy server. */
  const askEnd = async (id: string): Promise<void> => {
    const asking = session();
    if (asking === null || !ending.has(id)) {
      return;
    }
    const result = await api.deleteDraft(asking, workspaceId, id);
    if (!result.ok && result.error.kind !== "refused") {
      failed(result.error);
      return;
    }
    ending.delete(id);
    madeRoom();
    if (!isClosed) {
      await services
        .cache()
        ?.forgetEndedDraft(accountId, workspaceId, id)
        .catch(() => undefined);
    }
  };

  const askSave = async (box: Box, asking: string, sent: CachedDraft): Promise<void> => {
    saving = sent.id;
    const result = await api.saveDraft(asking, workspaceId, { ...sent, picked: picksToSave(sent) });
    saving = null;
    const draft = box.draft?.id === sent.id ? box.draft : null;
    const isTypedOn =
      draft !== null &&
      draft.isChanged &&
      (draft.text !== sent.text || draft.picked !== sent.picked);
    if (!result.ok) {
      failed(result.error);
      if (draft !== null && !isPassing(result.error)) {
        const tag = result.error.kind === "refused" ? result.error.tag : null;
        if (tag === "InvalidWorkspaceRequest") {
          // The server may know the id in another box.
          put(box, renewed(draft));
        }
        box.refusal = tag === "MessageDraftLimitReached" ? "limit" : "other";
        if (tag === "WorkspaceActionNotAllowed") {
          await isPlaceThere(box, sent.id, asking);
        }
      }
    } else if (result.value.updatedAt === null) {
      over.add(sent.id);
      madeRoom();
      // The box may have another draft there by now.
      isStale = true;
    } else if (draft !== null) {
      put(box, {
        ...draft,
        serverUpdatedAt: result.value.updatedAt,
        isChanged: isTypedOn,
        // What was shared while this save was on its way is still to be joined.
        shared: draft.shared?.replace(sent.shared ?? "", "").trim() || null,
      });
    }
    // Over by this answer, or by a notice that came before it.
    if (box.draft?.id === sent.id && over.has(sent.id) && box.sends === 0) {
      gone(box, box.draft, isTypedOn || isInUse(box));
    }
    void write();
  };

  /**
   * Whether a message written in the box is still going out, by the phone's
   * store: it knows of a workspace not open too. The next draft waits for it.
   */
  const hasMessageWaiting = async ({ channelId, parentMessageId }: DraftPlace) => {
    try {
      const queued = await services
        .cache()
        ?.listQueuedMessages(accountId, { workspaceId, channelId });
      return (queued ?? []).some(
        (entry) => entry.status !== "failed" && entry.parentMessageId === parentMessageId,
      );
    } catch {
      return true;
    }
  };

  const draftToSave = (box: Box): CachedDraft | null => {
    const { draft } = box;
    // A share alone waits until the box is left: it may first have to join newer words there (`take`).
    return draft !== null &&
      (draft.isChanged || (draft.shared !== null && !isInUse(box))) &&
      !over.has(draft.id) &&
      box.sends === 0 &&
      box !== typingIn &&
      box.refusal === null &&
      messageTextProblem(draft.text) === undefined
      ? draft
      : null;
  };

  const hasNews = () =>
    [...news].some(
      ([id, at]) => !over.has(id) && isLater(at, boxOf(id)?.draft?.serverUpdatedAt ?? null),
    );

  /** What is to be asked next, leaving out the drafts `tried`. */
  const nextToAsk = (tried: ReadonlySet<string>) => {
    for (const [id, place] of ending) {
      if (!tried.has(id)) {
        return { id, box: boxAt(place), isEnd: true };
      }
    }
    for (const box of boxes.values()) {
      const draft = draftToSave(box);
      if (draft !== null && !tried.has(draft.id)) {
        return { id: draft.id, box, isEnd: false };
      }
    }
    return undefined;
  };

  const load = async () => {
    const cache = services.cache();
    const kept =
      cache === null
        ? undefined
        : await readStored(
            () => cache.loadDrafts(accountId, workspaceId),
            services.setTimer,
            () => !isClosed,
          );
    for (const { id, channelId, parentMessageId } of kept?.ended ?? []) {
      over.add(id);
      ending.set(id, { channelId, parentMessageId, isStored: true });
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
    publish();
  };

  const loaded = load();

  /** Asks the server all there is to ask, each thing once: one that fails holds up no other. */
  const sync = async () => {
    cancelRetry?.();
    cancelRetry = null;
    await loaded;
    const tried = new Set<string>();
    for (;;) {
      const asking = session();
      if (asking === null) {
        return;
      }
      if (isStale || hasNews()) {
        if (await readList(asking)) {
          continue;
        }
        break;
      }
      const next = nextToAsk(tried);
      if (next === undefined) {
        break;
      }
      const { id, box, isEnd } = next;
      if (await hasMessageWaiting(box)) {
        tried.add(id);
        continue;
      }
      await inLine(box, async () => {
        // Its turn may come late: after more keys, a send, or a new connection.
        const draft = draftToSave(box);
        if (isStale) {
          return;
        }
        tried.add(id);
        if (isEnd) {
          await askEnd(id);
        } else if (draft?.id === id) {
          await askSave(box, asking, draft);
        }
      });
    }
    if (isOpen && (isStale || nextToAsk(new Set()) !== undefined)) {
      cancelRetry = services.setTimer(() => void syncNow(), retryMillis);
    }
  };

  const runSync = coalesced(sync);

  function syncNow(): Promise<void> {
    return session() === null ? Promise.resolve() : runSync();
  }

  /** The typing is over for now: everything is written, and goes to the server. */
  const pause = (): Promise<void> => {
    cancelUpload?.();
    cancelUpload = null;
    typingIn = null;
    void write();
    return syncNow();
  };

  /** Reads the list again, then saves what there is. */
  const refresh = (): Promise<void> => {
    isStale = true;
    return syncNow();
  };

  const pauseSoon = (box: Box) => {
    typingIn = box;
    writeSoon();
    cancelUpload?.();
    cancelUpload = services.setTimer(() => void pause(), uploadPauseMillis);
  };

  /** Nobody is in `box` now: takes up what was let pass while someone was. */
  const catchUp = (box: Box) => {
    if (isBehind && box.inside.size === 0) {
      isBehind = false;
      isStale = true;
    }
  };

  return {
    account,

    getSnapshot: () => snapshot,

    /** Resolves once the drafts were read from the phone's store. */
    loaded,

    /** Its workspace opens, or connects again, with `opened`: notices were missed until now. */
    open: (opened: string) => {
      token = opened;
      isOpen = true;
      isUnsupported = false;
      void refresh();
    },

    /**
     * Its workspace closes: the words it holds go out with the session it
     * had. Answers whether nothing is left that only this book knows.
     */
    leave: async (): Promise<boolean> => {
      isOpen = false;
      await pause();
      await write();
      return (
        unwritten.size === 0 &&
        [...ending.values()].every(({ isStored }) => isStored) &&
        [...boxes.values()].every(({ sends }) => sends === 0)
      );
    },

    /** Nothing more is written or asked: its rows are going, or it is not needed any more. */
    close: () => {
      isClosed = true;
      for (const cancel of [cancelStore, cancelUpload, cancelRetry]) {
        cancel?.();
      }
    },

    /** Something the list depends on changed, notices may have been missed, or the person asked. */
    refresh,

    /** Another device, or this one, saved draft `id` at `updatedAt`, or ended it (`null`). */
    heard: (id: string, updatedAt: string | null) => {
      if (updatedAt === null) {
        over.add(id);
        madeRoom();
        const box = boxOf(id);
        // While its save is on its way, the answer says what to do; while it is being sent, the send.
        if (box !== undefined && box.draft !== null && saving !== id && box.sends === 0) {
          gone(box, box.draft);
        }
        void write();
      } else if (isLater(updatedAt, news.get(id) ?? null)) {
        news.set(id, updatedAt);
      }
      void syncNow();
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

    exit: (place: DraftPlace, by: object) => {
      const box = boxAt(place);
      if (box.inside.delete(by) || typingIn === box) {
        const isLeft = box.inside.size === 0 && box.sends === 0;
        if (isLeft && box.draft === null && !isEmptyDraftText(box.shown.text)) {
          fill(box, null);
        }
        catchUp(box);
        void pause();
      }
    },

    /**
     * Has `enqueue` put `seen` in line as a message. If the box still holds
     * exactly that, it goes with the message; anything else in it stays, and
     * so does what is typed meanwhile.
     */
    send: async (
      place: DraftPlace,
      seen: WrittenDraft,
      enqueue: (draftId: string | null) => Promise<EnqueueResult>,
    ): Promise<EnqueueResult> => {
      const box = boxAt(place);
      const { draft } = box;
      const mine =
        draft !== null && draft.id === seen.id && draft.text === seen.text ? draft : null;
      const wasOver = mine !== null && over.has(mine.id);
      box.sends += 1;
      if (mine !== null) {
        over.add(mine.id);
        // First written, then taken out of the store by the write that puts it in line.
        void write();
      }
      const result = await enqueue(mine?.id ?? null).catch((): EnqueueResult => ({
        ok: false,
        problem: "Couldn't send your message. Try again.",
        mayBeSent: true,
      }));
      box.sends -= 1;
      // Without a draft: spaces around a message of files alone, or words that ended elsewhere.
      const isStillThere =
        mine === null
          ? box.draft === null && box.shown.text === seen.text
          : box.draft?.id === mine.id;
      if (result.ok) {
        if (isStillThere) {
          fill(box, null);
        }
      } else if (mine === null) {
        if (isStillThere) {
          edit(box, seen.text, box.shown.picked);
        }
      } else if (isStillThere && !wasOver && result.mayBeSent !== true) {
        over.delete(mine.id);
      } else {
        end(mine);
        if (isStillThere) {
          put(box, renewed(mine));
        }
      }
      catchUp(box);
      void write();
      void syncNow();
      return result;
    },

    /** Runs a message's request in its box's line, after the deletes made in the box before it. */
    inTurn: <A>(place: DraftPlace, post: () => Promise<A>): Promise<A> => {
      const box = boxAt(place);
      return inLine(box, async () => {
        for (const [id, of] of ending) {
          if (boxAt(of) === box) {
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
        void syncNow();
      }
    },

    /** A message written as draft `id` was given up, and the store told that the draft goes with it. */
    gaveUp: ({ channelId, parentMessageId }: DraftPlace, id: string) => {
      over.add(id);
      ending.set(id, { channelId, parentMessageId, isStored: true });
    },

    /** A message was sent, and its draft with it. */
    sent: () => {
      madeRoom();
      publish();
      void syncNow();
    },
  };
};

export type DraftBook = ReturnType<typeof createDraftBook>;
