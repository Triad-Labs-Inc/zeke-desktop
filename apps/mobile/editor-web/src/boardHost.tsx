import {
  type BoardChangedItem,
  type BoardCommentPlaces,
  type BoardComments,
  BoardEditor,
  type BoardEditorHandle,
  type BoardPerson,
  type BoardPhone,
  type BoardPictureHost,
  type BoardStatus,
  type BoardView,
} from "@zeke/board-editor";
import { docPresenceColorOf, docPresenceName } from "@zeke/shared/docPresence";
import type { DocBoardCursor } from "@zeke/shared/docSyncProtocol";
import { Component, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import * as Y from "yjs";
import { base64ToBytes, bytesToBase64 } from "../../src/lib/base64.ts";
import {
  type BoardCommand,
  type BoardPageComments,
  type BoardPageConfig,
  type BoardPagePerson,
  type BoardPageStatus,
  type BoardToNativeMessage,
  encodeBoardMessage,
  readNativeToBoard,
} from "../../src/lib/boardBridge.ts";
import { createPageCards } from "./boardPageCards.ts";

/**
 * The whiteboard inside the phone's WebView: `@zeke/board-editor` over a
 * `Y.Doc` the screen fills (`src/lib/boardBridge.ts`). Each edit made here
 * changes the board at once and goes to the screen in the same task, merged
 * with any others of it. The room's edits are applied with an origin of
 * their own and never sent back. Pictures, what cards show and comments come
 * from the screen, as nothing here can reach the network.
 */

/** The origin of every change the screen sends. */
const fromScreen = Symbol("screen");

const phonePerson = ({ connectionId, userId, name, board }: BoardPagePerson): BoardPerson => ({
  id: connectionId,
  name: docPresenceName(name),
  color: docPresenceColorOf(userId).strong,
  cursor: board,
});

const noComments: BoardPageComments = { pins: [], openId: null, draft: null };

const samePageStatus = (a: BoardPageStatus | null, b: BoardPageStatus) =>
  a !== null &&
  a.look === b.look &&
  a.canEdit === b.canEdit &&
  a.isNewerFormat === b.isNewerFormat &&
  a.level === b.level;

/** iOS scrolls a page to a field that takes the focus, even one that cannot scroll. */
const holdStill = () => {
  if (window.scrollX !== 0 || window.scrollY !== 0) window.scrollTo(0, 0);
};

/** Tells the screen when the board cannot be drawn at all. */
class Guard extends Component<
  { readonly onFailed: () => void; readonly children: ReactNode },
  { readonly hasFailed: boolean }
> {
  override state = { hasFailed: false };

  static getDerivedStateFromError() {
    return { hasFailed: true };
  }

  override componentDidCatch() {
    this.props.onFailed();
  }

  override render() {
    return this.state.hasFailed ? null : this.props.children;
  }
}

export const startBoardHost = ({
  container,
  post,
}: {
  readonly container: HTMLElement;
  readonly post: (text: string) => void;
}) => {
  const root = createRoot(container);
  const send = (message: BoardToNativeMessage) => post(encodeBoardMessage(message));

  let ydoc: Y.Doc | null = null;
  let copy = 0;
  let config: BoardPageConfig | null = null;
  let phone: BoardPhone = { insets: { bottom: 0, left: 0, right: 0 } };
  let people: ReadonlyArray<BoardPerson> = [];
  let changedItems: ReadonlyArray<BoardChangedItem> = [];
  let comments: BoardComments | undefined;
  let sentComments: BoardPageComments = noComments;
  let toldPlaces: BoardCommentPlaces | null = null;
  const cards = createPageCards(send);
  let place: BoardView | undefined;
  let status: BoardPageStatus | null = null;
  let board: BoardEditorHandle | null = null;
  /** The person's edits of this task, not sent yet. */
  let made: Array<Uint8Array> = [];
  const pictures = new Map<string, Array<(dataUrl: string | null) => void>>();

  const sendMade = () => {
    if (made.length === 0) return;
    const update = made.length === 1 ? made[0]! : Y.mergeUpdates(made);
    made = [];
    send({ type: "update", copy, update: bytesToBase64(update) });
  };

  const onUpdate = (update: Uint8Array, origin: unknown) => {
    if (origin === fromScreen) return;
    made.push(update);
    if (made.length === 1) queueMicrotask(sendMade);
  };

  const pictureHost: BoardPictureHost = {
    resolve: (assetId) =>
      new Promise((resolve, reject) => {
        const settle = (dataUrl: string | null) => {
          if (dataUrl === null) reject(new Error("The picture cannot be read now."));
          else resolve(dataUrl);
        };
        const waiting = pictures.get(assetId);
        if (waiting !== undefined) {
          waiting.push(settle);
          return;
        }
        pictures.set(assetId, [settle]);
        send({ type: "pictureRequest", assetId });
      }),
  };

  const onCursor = (cursor: DocBoardCursor | null) => send({ type: "cursor", cursor });

  const onView = (view: BoardView) => {
    place = view;
    send({ type: "place", place: view });
  };

  const onStatus = ({ look, canEdit, isNewerFormat, fullness }: BoardStatus) => {
    const next: BoardPageStatus = { look, canEdit, isNewerFormat, level: fullness.level };
    if (samePageStatus(status, next)) return;
    status = next;
    send({ type: "status", status: next });
  };

  /** Only for who may comment: a viewer's board has nothing of them. */
  const setComments = () => {
    const { pins, openId, draft } = sentComments;
    comments =
      config?.canComment !== true
        ? undefined
        : {
            pins,
            openId,
            draft: draft === null ? null : { place: draft },
            onOpen: (commentId) => send({ type: "openComment", commentId }),
            onPlaces: (places) => {
              if (places === toldPlaces) return;
              toldPlaces = places;
              send({
                type: "commentPlaces",
                places: [...places].map(([id, { label, order }]) => ({ id, label, order })),
              });
            },
            onStart: ({ place: at, quote }) =>
              send({
                type: "startComment",
                place: at,
                quote,
                label: board?.commentLabel(at) ?? "",
              }),
          };
  };

  const setBoard = (handle: BoardEditorHandle | null) => {
    board = handle;
  };

  const onFailed = () => send({ type: "error", reason: "render" });

  const render = () => {
    if (ydoc === null || config === null) return;
    root.render(
      <Guard key={copy} onFailed={onFailed}>
        <BoardEditor
          ref={setBoard}
          ydoc={ydoc}
          canEdit={config.canEdit}
          theme={config.theme}
          people={people}
          changedItems={changedItems}
          onCursor={onCursor}
          pictures={pictureHost}
          cards={cards.host}
          {...(comments === undefined ? {} : { comments })}
          onStatus={onStatus}
          phone={phone}
          openAt={place}
          onView={onView}
        />
      </Guard>,
    );
  };

  const setConfig = (next: BoardPageConfig) => {
    config = next;
    phone = {
      insets: next.insets,
      onAddPicture: () => send({ type: "addRequest", kind: "picture" }),
      onAddCard: () => send({ type: "addRequest", kind: "card" }),
    };
    setComments();
    document.documentElement.style.colorScheme = next.theme;
  };

  const run = (command: BoardCommand) => {
    switch (command.kind) {
      case "look":
        board?.setLook(command.look);
        return;
      case "showEverything":
        board?.showEverything();
        return;
      case "finishTyping":
        board?.finishTyping();
        return;
      case "addPicture":
        board?.addPicture(command.picture);
        return;
      case "addCard":
        board?.addCard(command.target);
        return;
      case "showComment":
        board?.showComment(command.commentId);
        return;
      case "showChanges":
        board?.showItems(changedItems.map(({ id }) => id));
        return;
      case "interrupt":
        board?.interrupt();
        return;
      case "flush":
        board?.settle();
        sendMade();
        send({ type: "flushed", id: command.id });
        return;
    }
  };

  window.addEventListener("scroll", holdStill);
  window.visualViewport?.addEventListener("resize", holdStill);

  send({ type: "ready" });

  return {
    destroy: () => {
      window.removeEventListener("scroll", holdStill);
      window.visualViewport?.removeEventListener("resize", holdStill);
      ydoc?.off("update", onUpdate);
      flushSync(() => root.unmount());
      ydoc?.destroy();
      ydoc = null;
    },
    receive: (text: string) => {
      const message = readNativeToBoard(text);
      switch (message?.type) {
        case "snapshot": {
          const bytes = base64ToBytes(message.update);
          const next = new Y.Doc();
          try {
            if (bytes === undefined) throw new Error("Not base64.");
            Y.applyUpdate(next, bytes, fromScreen);
          } catch {
            next.destroy();
            send({ type: "error", reason: "snapshot" });
            return;
          }
          sendMade();
          const old = ydoc;
          old?.off("update", onUpdate);
          ydoc = next;
          copy = message.copy;
          status = null;
          toldPlaces = null;
          // A copy given back while the board shows leaves it where the person has it.
          place ??= message.place ?? undefined;
          next.on("update", onUpdate);
          setConfig(message.config);
          // The old board lets go of its copy before that goes.
          flushSync(render);
          old?.destroy();
          return;
        }
        case "update": {
          const bytes = base64ToBytes(message.update);
          if (ydoc === null) return;
          try {
            if (bytes === undefined) throw new Error("Not base64.");
            Y.applyUpdate(ydoc, bytes, fromScreen);
          } catch {
            send({ type: "error", reason: "update" });
          }
          return;
        }
        case "config":
          setConfig(message.config);
          render();
          return;
        case "people":
          people = message.people.map(phonePerson);
          render();
          return;
        case "cards":
          cards.receive(message.cards);
          return;
        case "comments":
          sentComments = message.comments;
          setComments();
          render();
          return;
        case "changes":
          changedItems = message.items;
          render();
          return;
        case "picture": {
          const waiting = pictures.get(message.assetId) ?? [];
          pictures.delete(message.assetId);
          for (const settle of waiting) settle(message.dataUrl);
          return;
        }
        case "command":
          run(message.command);
          // The screen may be told to rest at once after this.
          sendMade();
          return;
        default:
          return;
      }
    },
  };
};
