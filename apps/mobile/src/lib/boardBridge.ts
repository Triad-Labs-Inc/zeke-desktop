/**
 * The messages between the phone's whiteboard screen (React Native) and the
 * board in its WebView (`editor-web/src/boardHost.tsx`), and the queue that
 * holds the screen's until the page is ready.
 *
 * Both sides import this module: plain ES2022 with no React Native, DOM or
 * Effect import. Every message is a JSON object with the bridge's version
 * (`v`) and a `type`; one of another version, or that is not exactly what
 * it says it is, reads as `undefined` and is ignored. Yjs updates travel as
 * base64, checked only to look like it: the receiver decodes them once. No
 * token, cookie or other credential ever goes into the WebView.
 *
 * Every copy of the board the screen sends has a number (`copy`), and the
 * page says on which it made an edit. The sync gives the page a new copy
 * when it refused an edit; what the page made meanwhile on the old one
 * holds that edit too, and is dropped.
 */

import type { DocAgentChangedItem } from "@zeke/shared/docAgentRunsView";
import {
  type DocBoardCursor,
  docMaxCursorConnections,
  docMaxPresenceNameLength,
  isDocBoardCursor,
  isDocPresenceId,
} from "@zeke/shared/docSyncProtocol";
import {
  isWhiteboardCoordinate,
  isWhiteboardItemId,
  readWhiteboardCardTarget,
  type WhiteboardCardTarget,
  type WhiteboardLook,
  whiteboardLooks,
  whiteboardMaxItems,
} from "@zeke/shared/whiteboard";
import { isBase64 } from "./base64.ts";
import { type PageCardChange, readCardTargets, readPageCards } from "./boardPageCards.ts";
import type { EditorTheme } from "./docEditorBridge.ts";
import { type Fields, fieldsOfValue, isImageDataUrl, isUuid } from "./docMediaModel.ts";

export const boardBridgeVersion = 1;

/** The place the board shows: the board point in its top left corner, and its zoom. */
export interface BoardPlace {
  readonly x: number;
  readonly y: number;
  readonly zoom: number;
}

/** What the screen decides of how the page shows the board. */
export interface BoardPageConfig {
  /** Only for an editor while the board takes edits. */
  readonly canEdit: boolean;
  /** Never for a viewer: their page gets nothing of the comments, and offers none. */
  readonly canComment: boolean;
  readonly theme: EditorTheme;
  /** What the phone's corners and home bar cover of the page. */
  readonly insets: { readonly bottom: number; readonly left: number; readonly right: number };
}

/** Someone else on the board, by connection: one person with two devices is here twice. */
export interface BoardPagePerson {
  readonly connectionId: string;
  readonly userId: string;
  readonly name: string;
  readonly board: DocBoardCursor;
}

/** Where a comment stands: on an item, or at a spot of the board. */
export type BoardCommentSpot =
  { readonly itemId: string } | { readonly x: number; readonly y: number };

/** The comments as the page draws them: pins, and never what anyone wrote. */
export interface BoardPageComments {
  readonly pins: ReadonlyArray<{
    readonly id: string;
    /** `null` for a resolved one, which has a pin while its thread is open. */
    readonly number: number | null;
    readonly replies: number;
  }>;
  readonly openId: string | null;
  /** Where the comment being written stands. */
  readonly draft: BoardCommentSpot | null;
}

/** Where a comment stands now, as the board says it for this person. */
export interface BoardCommentPlaced {
  readonly id: string;
  readonly label: string;
  /** Its place in reading order; `null` once its item was deleted. */
  readonly order: number | null;
}

/** What the screen asks of the board. */
export type BoardCommand =
  | { readonly kind: "look"; readonly look: WhiteboardLook }
  | { readonly kind: "showEverything" }
  /** Closes the text field: something of the screen's own comes over the board. */
  | { readonly kind: "finishTyping" }
  /** Put in the middle of what shows, one step to undo. */
  | {
      readonly kind: "addPicture";
      readonly picture: {
        readonly assetId: string;
        readonly width: number;
        readonly height: number;
      };
    }
  | { readonly kind: "addCard"; readonly target: WhiteboardCardTarget }
  | { readonly kind: "showComment"; readonly commentId: string }
  /** Brings what an agent changed into view, as the last `changes` has it. */
  | { readonly kind: "showChanges" }
  /** The app goes away: a touch in progress ends here, and a stroke is kept. */
  | { readonly kind: "interrupt" }
  /** Ends all the person is in the middle of; `flushed` answers, after every edit made until then. */
  | { readonly kind: "flush"; readonly id: number };

export type NativeToBoardMessage =
  /** Replaces the page's whole copy, opened at `place`, or showing everything. */
  | {
      readonly type: "snapshot";
      readonly copy: number;
      readonly update: string;
      readonly config: BoardPageConfig;
      readonly place: BoardPlace | null;
    }
  /** One of the room's edits, applied without being sent back. */
  | { readonly type: "update"; readonly update: string }
  | { readonly type: "config"; readonly config: BoardPageConfig }
  /** Everyone else on the board now, replacing the last list. */
  | { readonly type: "people"; readonly people: ReadonlyArray<BoardPagePerson> }
  /** The picture the page asked for as a `data:` address, or `null` when it cannot be read now. */
  | { readonly type: "picture"; readonly assetId: string; readonly dataUrl: string | null }
  /** What changed of the cards the page said it shows, and nothing of any other. */
  | { readonly type: "cards"; readonly cards: ReadonlyArray<PageCardChange> }
  | { readonly type: "comments"; readonly comments: BoardPageComments }
  /** What an agent changed, outlined while the person looks at it; empty for nothing. */
  | { readonly type: "changes"; readonly items: ReadonlyArray<DocAgentChangedItem> }
  | { readonly type: "command"; readonly command: BoardCommand };

/** What the screen shows around the board, as the board itself knows it. */
export interface BoardPageStatus {
  readonly look: WhiteboardLook;
  readonly canEdit: boolean;
  /** Its content names a newer format than this app's: read only here, which the board says itself. */
  readonly isNewerFormat: boolean;
  readonly level: "roomy" | "nearly-full" | "full";
}

export type BoardToNativeMessage =
  /** The page loaded and waits for its first `snapshot`. */
  | { readonly type: "ready" }
  /** The person's own edit, made on copy `copy`. */
  | { readonly type: "update"; readonly copy: number; readonly update: string }
  /** Where the person is on the board, at most about twelve times a second; `null` for nowhere. */
  | { readonly type: "cursor"; readonly cursor: DocBoardCursor | null }
  | { readonly type: "status"; readonly status: BoardPageStatus }
  /** Where the person left the view, for a page that has to load again. */
  | { readonly type: "place"; readonly place: BoardPlace }
  | { readonly type: "pictureRequest"; readonly assetId: string }
  /** The cards on the screen or close to it now, nearest the middle first. */
  | { readonly type: "cardsShown"; readonly targets: ReadonlyArray<WhiteboardCardTarget> }
  | { readonly type: "openCard"; readonly target: WhiteboardCardTarget }
  /** The person wants to add something the page cannot pick itself. */
  | { readonly type: "addRequest"; readonly kind: "picture" | "card" }
  /** Where every comment stands, told when any of it changed. */
  | { readonly type: "commentPlaces"; readonly places: ReadonlyArray<BoardCommentPlaced> }
  | { readonly type: "openComment"; readonly commentId: string }
  | {
      readonly type: "startComment";
      readonly place: BoardCommentSpot;
      /** The start of the item's own text; empty for a card, which not everyone may open. */
      readonly quote: string;
      readonly label: string;
    }
  /** The page posted every edit made before the `flush` with this `id`. */
  | { readonly type: "flushed"; readonly id: number }
  /** Something unexpected happened: never any of the board's content. */
  | { readonly type: "error"; readonly reason: "snapshot" | "update" | "render" };

// --- Reading messages --------------------------------------------------------

const fieldsOf = (text: string): Fields | undefined => {
  try {
    const field = fieldsOfValue(JSON.parse(text));
    return field?.("v") === boardBridgeVersion ? field : undefined;
  } catch {
    return undefined;
  }
};

const isCopy = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

const isLook = (value: unknown): value is WhiteboardLook =>
  typeof value === "string" && (whiteboardLooks as ReadonlyArray<string>).includes(value);

/** More comments than any board has. */
const maxComments = 5_000;
const maxCommentWords = 400;

const isShortText = (value: unknown): value is string =>
  typeof value === "string" && value.length <= maxCommentWords;

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const readEachOf = <A>(
  value: unknown,
  most: number,
  read: (field: Fields) => A | undefined,
): ReadonlyArray<A> | undefined => {
  if (!Array.isArray(value) || value.length > most) return undefined;
  const items: Array<A> = [];
  for (const each of value) {
    const field = fieldsOfValue(each);
    const item = field === undefined ? undefined : read(field);
    if (item === undefined) return undefined;
    items.push(item);
  }
  return items;
};

const readSpot = (value: unknown): BoardCommentSpot | undefined => {
  const field = fieldsOfValue(value);
  const [itemId, x, y] = [field?.("itemId"), field?.("x"), field?.("y")];
  if (itemId !== undefined) return isWhiteboardItemId(itemId) ? { itemId } : undefined;
  return isWhiteboardCoordinate(x) && isWhiteboardCoordinate(y) ? { x, y } : undefined;
};

const readComments = (value: unknown): BoardPageComments | undefined => {
  const field = fieldsOfValue(value);
  const openId = field?.("openId");
  const draftValue = field?.("draft");
  const draft = draftValue === null ? null : readSpot(draftValue);
  const pins = readEachOf(field?.("pins"), maxComments, (pin) => {
    const [id, number, replies] = [pin("id"), pin("number"), pin("replies")];
    return isUuid(id) && (number === null || isCount(number)) && isCount(replies)
      ? { id, number, replies }
      : undefined;
  });
  return pins !== undefined && (openId === null || isUuid(openId)) && draft !== undefined
    ? { pins, openId, draft }
    : undefined;
};

/** As many as a board holds: an agent may have changed each. */
const maxChanges = whiteboardMaxItems;

const readChange = (field: Fields): DocAgentChangedItem | undefined => {
  const [id, kind] = [field("id"), field("kind")];
  return isWhiteboardItemId(id) && (kind === "added" || kind === "changed" || kind === "moved")
    ? { id, kind }
    : undefined;
};

/** More than any phone's edges take. */
const maxInset = 200;

const isInset = (value: unknown): value is number =>
  typeof value === "number" && value >= 0 && value <= maxInset;

const readPlace = (value: unknown): BoardPlace | undefined => {
  const field = fieldsOfValue(value);
  const [x, y, zoom] = [field?.("x"), field?.("y"), field?.("zoom")];
  return isWhiteboardCoordinate(x) &&
    isWhiteboardCoordinate(y) &&
    typeof zoom === "number" &&
    zoom > 0 &&
    zoom <= 100
    ? { x, y, zoom }
    : undefined;
};

const readConfig = (value: unknown): BoardPageConfig | undefined => {
  const field = fieldsOfValue(value);
  const canEdit = field?.("canEdit");
  const canComment = field?.("canComment");
  const theme = field?.("theme");
  const inset = fieldsOfValue(field?.("insets"));
  const [bottom, left, right] = [inset?.("bottom"), inset?.("left"), inset?.("right")];
  return typeof canEdit === "boolean" &&
    typeof canComment === "boolean" &&
    (theme === "light" || theme === "dark") &&
    isInset(bottom) &&
    isInset(left) &&
    isInset(right)
    ? { canEdit, canComment, theme, insets: { bottom, left, right } }
    : undefined;
};

const readPerson = (value: unknown): BoardPagePerson | undefined => {
  const field = fieldsOfValue(value);
  const connectionId = field?.("connectionId");
  const userId = field?.("userId");
  const name = field?.("name");
  const board = field?.("board");
  return isDocPresenceId(connectionId) &&
    isDocPresenceId(userId) &&
    typeof name === "string" &&
    name.length <= docMaxPresenceNameLength &&
    isDocBoardCursor(board)
    ? { connectionId, userId, name, board }
    : undefined;
};

const readPeople = (value: unknown): ReadonlyArray<BoardPagePerson> | undefined => {
  if (!Array.isArray(value) || value.length > docMaxCursorConnections) return undefined;
  const people: Array<BoardPagePerson> = [];
  for (const each of value) {
    const person = readPerson(each);
    if (person === undefined) return undefined;
    people.push(person);
  }
  return people;
};

const readCommand = (value: unknown): BoardCommand | undefined => {
  const field = fieldsOfValue(value);
  const kind = field?.("kind");
  switch (kind) {
    case "look": {
      const look = field?.("look");
      return isLook(look) ? { kind, look } : undefined;
    }
    case "addPicture": {
      const picture = fieldsOfValue(field?.("picture"));
      const [assetId, width, height] = [
        picture?.("assetId"),
        picture?.("width"),
        picture?.("height"),
      ];
      return isUuid(assetId) && isCount(width) && isCount(height)
        ? { kind, picture: { assetId, width, height } }
        : undefined;
    }
    case "addCard": {
      const target = readWhiteboardCardTarget(field?.("target"));
      return target === null ? undefined : { kind, target };
    }
    case "showComment": {
      const commentId = field?.("commentId");
      return isUuid(commentId) ? { kind, commentId } : undefined;
    }
    case "flush": {
      const id = field?.("id");
      return isCount(id) ? { kind, id } : undefined;
    }
    case "showEverything":
    case "showChanges":
    case "finishTyping":
    case "interrupt":
      return { kind };
    default:
      return undefined;
  }
};

/** A message from the screen, read in the WebView; `undefined` for one it does not take. */
export const readNativeToBoard = (text: string): NativeToBoardMessage | undefined => {
  const field = fieldsOf(text);
  const update = field?.("update");
  switch (field?.("type")) {
    case "snapshot": {
      const copy = field?.("copy");
      const config = readConfig(field?.("config"));
      const placeValue = field?.("place");
      const place = placeValue === null ? null : readPlace(placeValue);
      return isCopy(copy) && config !== undefined && place !== undefined && isBase64(update)
        ? { type: "snapshot", copy, update, config, place }
        : undefined;
    }
    case "update":
      return isBase64(update) ? { type: "update", update } : undefined;
    case "config": {
      const config = readConfig(field?.("config"));
      return config === undefined ? undefined : { type: "config", config };
    }
    case "people": {
      const people = readPeople(field?.("people"));
      return people === undefined ? undefined : { type: "people", people };
    }
    case "picture": {
      const assetId = field?.("assetId");
      const dataUrl = field?.("dataUrl");
      return isUuid(assetId) && (dataUrl === null || isImageDataUrl(dataUrl))
        ? { type: "picture", assetId, dataUrl }
        : undefined;
    }
    case "cards": {
      const cards = readPageCards(field?.("cards"));
      return cards === undefined ? undefined : { type: "cards", cards };
    }
    case "comments": {
      const comments = readComments(field?.("comments"));
      return comments === undefined ? undefined : { type: "comments", comments };
    }
    case "changes": {
      const items = readEachOf(field?.("items"), maxChanges, readChange);
      return items === undefined ? undefined : { type: "changes", items };
    }
    case "command": {
      const command = readCommand(field?.("command"));
      return command === undefined ? undefined : { type: "command", command };
    }
    default:
      return undefined;
  }
};

/** A message from the WebView, read on the phone; `undefined` for one it does not take. */
export const readBoardToNative = (text: string): BoardToNativeMessage | undefined => {
  const field = fieldsOf(text);
  switch (field?.("type")) {
    case "ready":
      return { type: "ready" };
    case "update": {
      const copy = field?.("copy");
      const update = field?.("update");
      return isCopy(copy) && isBase64(update) ? { type: "update", copy, update } : undefined;
    }
    case "cursor": {
      const cursor = field?.("cursor");
      return cursor === null || isDocBoardCursor(cursor) ? { type: "cursor", cursor } : undefined;
    }
    case "status": {
      const status = fieldsOfValue(field?.("status"));
      const look = status?.("look");
      const canEdit = status?.("canEdit");
      const isNewerFormat = status?.("isNewerFormat");
      const level = status?.("level");
      return isLook(look) &&
        typeof canEdit === "boolean" &&
        typeof isNewerFormat === "boolean" &&
        (level === "roomy" || level === "nearly-full" || level === "full")
        ? { type: "status", status: { look, canEdit, isNewerFormat, level } }
        : undefined;
    }
    case "place": {
      const place = readPlace(field?.("place"));
      return place === undefined ? undefined : { type: "place", place };
    }
    case "pictureRequest": {
      const assetId = field?.("assetId");
      return isUuid(assetId) ? { type: "pictureRequest", assetId } : undefined;
    }
    case "cardsShown": {
      const targets = readCardTargets(field?.("targets"));
      return targets === undefined ? undefined : { type: "cardsShown", targets };
    }
    case "openCard": {
      const target = readWhiteboardCardTarget(field?.("target"));
      return target === null ? undefined : { type: "openCard", target };
    }
    case "addRequest": {
      const kind = field?.("kind");
      return kind === "picture" || kind === "card" ? { type: "addRequest", kind } : undefined;
    }
    case "commentPlaces": {
      const places = readEachOf(field?.("places"), maxComments, (each) => {
        const [id, label, order] = [each("id"), each("label"), each("order")];
        return isUuid(id) && isShortText(label) && (order === null || isCount(order))
          ? { id, label, order }
          : undefined;
      });
      return places === undefined ? undefined : { type: "commentPlaces", places };
    }
    case "openComment": {
      const commentId = field?.("commentId");
      return isUuid(commentId) ? { type: "openComment", commentId } : undefined;
    }
    case "startComment": {
      const place = readSpot(field?.("place"));
      const [quote, label] = [field?.("quote"), field?.("label")];
      return place !== undefined && isShortText(quote) && isShortText(label)
        ? { type: "startComment", place, quote, label }
        : undefined;
    }
    case "flushed": {
      const id = field?.("id");
      return isCount(id) ? { type: "flushed", id } : undefined;
    }
    case "error": {
      const reason = field?.("reason");
      return reason === "snapshot" || reason === "update" || reason === "render"
        ? { type: "error", reason }
        : undefined;
    }
    default:
      return undefined;
  }
};

export const encodeBoardMessage = (message: NativeToBoardMessage | BoardToNativeMessage): string =>
  JSON.stringify({ v: boardBridgeVersion, ...message });

// --- The screen's outbox -----------------------------------------------------

/**
 * Holds the screen's messages until the page has a copy of the board to
 * show, and then sends each at once. Before that only the latest of each
 * kind matters, but for the room's edits: each made since the copy waits in
 * its turn. Commands, pictures and cards are for a board that shows, and never
 * wait: `onCopySent` says when the page takes them.
 */
export const createBoardOutbox = (
  post: (text: string) => void,
  onCopySent: () => void = () => undefined,
) => {
  let isReady = false;
  let snapshot: Extract<NativeToBoardMessage, { readonly type: "snapshot" }> | null = null;
  let updates: Array<NativeToBoardMessage> = [];
  let people: NativeToBoardMessage | null = null;
  let comments: NativeToBoardMessage | null = null;
  let changes: NativeToBoardMessage | null = null;
  /** The page shows a copy, or is being sent one. */
  let hasCopy = false;

  const flush = () => {
    if (!isReady || snapshot === null) return;
    const latest = [people, comments, changes].flatMap((each) => each ?? []);
    const waiting = [snapshot, ...updates, ...latest];
    snapshot = null;
    updates = [];
    people = null;
    comments = null;
    changes = null;
    hasCopy = true;
    for (const message of waiting) post(encodeBoardMessage(message));
    onCopySent();
  };

  return {
    send: (message: NativeToBoardMessage) => {
      if (message.type === "snapshot") {
        // Edits that came while the page waited for this copy may be newer than it.
        if (snapshot !== null || hasCopy) updates = [];
        snapshot = message;
        flush();
        return;
      }
      if (hasCopy) {
        post(encodeBoardMessage(message));
        return;
      }
      if (message.type === "update") updates.push(message);
      else if (message.type === "people") people = message;
      else if (message.type === "comments") comments = message;
      else if (message.type === "changes") changes = message;
      else if (message.type === "config" && snapshot !== null) {
        snapshot = { ...snapshot, config: message.config };
      }
    },
    hasCopy: () => hasCopy,
    /** The page loaded. */
    ready: () => {
      isReady = true;
      flush();
    },
    /** The page is loading again: it has nothing until its next `ready` and copy. */
    reset: () => {
      isReady = false;
      hasCopy = false;
      snapshot = null;
      updates = [];
      people = null;
      comments = null;
      changes = null;
    },
  };
};

export type BoardOutbox = ReturnType<typeof createBoardOutbox>;
