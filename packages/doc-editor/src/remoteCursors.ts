import { Extension } from "@tiptap/core";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import {
  absolutePositionToRelativePosition,
  relativePositionToAbsolutePosition,
  ySyncPluginKey,
} from "@tiptap/y-tiptap";
import {
  docPresenceColorOf,
  docPresenceDarkTintPercent,
  docPresenceFlagColor,
  docPresenceName,
} from "@zeke/shared/docPresence";
import { docCursorHasPlace, type DocRemoteCursor } from "@zeke/shared/docSyncProtocol";
import * as Y from "yjs";

/**
 * Other people's carets and selections in the body, and this window's own
 * cursor for them. Kept out of React: the caller feeds a
 * {@link RemoteCursorStore} as the room relays cursors, and this plugin
 * draws them as decorations, so neither a peer's cursor moving nor typing
 * renders a component.
 *
 * Positions travel as base64 Yjs relative positions, made and read the way
 * y-tiptap's own sync plugin does, so a cursor stays on its character
 * whatever the others type before it.
 */

/** The window's own caret or selection, as base64 Yjs relative positions. */
export interface LocalCursor {
  readonly anchor: string;
  readonly head: string;
}

/**
 * The others' cursors by connection, read by the editor (and by a
 * workbook's grid, for their cells); never stored.
 */
export interface RemoteCursorStore {
  readonly get: () => ReadonlyMap<string, DocRemoteCursor>;
  readonly subscribe: (listener: () => void) => () => void;
}

/** A {@link RemoteCursorStore} the caller writes to. */
interface WritableRemoteCursorStore extends RemoteCursorStore {
  /** Keeps `cursor`, or forgets its connection's when it has no place (`docCursorHasPlace`). */
  readonly set: (cursor: DocRemoteCursor) => void;
  /** Forgets every cursor whose connection is not in `connectionIds`. */
  readonly prune: (connectionIds: ReadonlyArray<string>) => void;
  readonly clear: () => void;
  /**
   * Keeps exactly `cursors` (any without a place left out), for a caller
   * given the whole list each time, as the iPhone's page is.
   */
  readonly replace: (cursors: ReadonlyArray<DocRemoteCursor>) => void;
}

export const createRemoteCursorStore = (): WritableRemoteCursorStore => {
  let cursors: ReadonlyMap<string, DocRemoteCursor> = new Map();
  const listeners = new Set<() => void>();
  const publish = (next: ReadonlyMap<string, DocRemoteCursor>) => {
    cursors = next;
    for (const listener of listeners) {
      listener();
    }
  };
  return {
    get: () => cursors,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set: (cursor) => {
      const next = new Map(cursors);
      if (!docCursorHasPlace(cursor)) {
        if (!next.delete(cursor.connectionId)) {
          return;
        }
      } else {
        next.set(cursor.connectionId, cursor);
      }
      publish(next);
    },
    prune: (connectionIds) => {
      const allowed = new Set(connectionIds);
      const next = new Map([...cursors].filter(([connectionId]) => allowed.has(connectionId)));
      if (next.size !== cursors.size) {
        publish(next);
      }
    },
    clear: () => {
      if (cursors.size > 0) {
        publish(new Map());
      }
    },
    replace: (list) => {
      const next = new Map<string, DocRemoteCursor>();
      for (const cursor of list) {
        if (docCursorHasPlace(cursor)) {
          next.set(cursor.connectionId, cursor);
        }
      }
      if (next.size > 0 || cursors.size > 0) {
        publish(next);
      }
    },
  };
};

/** How often the window's own cursor may go out: the room takes ten a second at most. */
export const localCursorThrottleMs = 100;

const base64Of = (bytes: Uint8Array) => {
  let text = "";
  for (const byte of bytes) {
    text += String.fromCharCode(byte);
  }
  return btoa(text);
};

const bytesOf = (base64: string) => Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));

/** The sync plugin's binding, when its positions can be mapped now. */
const bindingOf = (state: EditorState) => {
  const sync = ySyncPluginKey.getState(state);
  const binding = sync?.binding;
  return binding !== undefined && binding.invalidContentError === null && binding.mapping.size > 0
    ? binding
    : undefined;
};

/**
 * `pos` in `state`'s doc as a base64 Yjs relative position, or `undefined`
 * when it cannot be mapped now. A comment's anchor is made the same way.
 */
export const relativePositionOf = (state: EditorState, pos: number): string | undefined => {
  const binding = bindingOf(state);
  if (binding === undefined) {
    return undefined;
  }
  try {
    return base64Of(
      Y.encodeRelativePosition(
        absolutePositionToRelativePosition(pos, binding.type, binding.mapping),
      ),
    );
  } catch {
    return undefined;
  }
};

/** The window's selection as relative positions, or `undefined` when it cannot be mapped. */
export const localCursorOf = (state: EditorState): LocalCursor | undefined => {
  const anchor = relativePositionOf(state, state.selection.anchor);
  const head = relativePositionOf(state, state.selection.head);
  return anchor === undefined || head === undefined ? undefined : { anchor, head };
};

/** Where `base64` points in `state`'s doc, clamped inside it, or `null`. */
const positionOf = (state: EditorState, base64: string): number | null => {
  const binding = bindingOf(state);
  if (binding === undefined) {
    return null;
  }
  try {
    const pos = relativePositionToAbsolutePosition(
      binding.doc,
      binding.type,
      Y.decodeRelativePosition(bytesOf(base64)),
      binding.mapping,
    );
    return pos === null ? null : Math.max(0, Math.min(pos, state.doc.content.size));
  } catch {
    return null;
  }
};

const colorStyle = (userId: string) => {
  const color = docPresenceColorOf(userId);
  const darkTint = `color-mix(in srgb, ${color.strong} ${docPresenceDarkTintPercent}%, transparent)`;
  return `--zeke-presence-strong: ${color.strong}; --zeke-presence-tint: ${color.tint}; --zeke-presence-dark-tint: ${darkTint}; --zeke-presence-flag: ${docPresenceFlagColor(color)};`;
};

/** A caret with its person's name on a flag; the flag hangs left of the caret when `flagEnd`. */
const caretElement = (cursor: DocRemoteCursor, flagEnd: boolean) => {
  const caret = document.createElement("span");
  caret.className = "zeke-remote-caret";
  caret.setAttribute("style", colorStyle(cursor.userId));
  caret.setAttribute("aria-hidden", "true");
  const flag = document.createElement("span");
  flag.className = "zeke-remote-caret__flag";
  flag.dataset["end"] = flagEnd ? "true" : "false";
  flag.textContent = docPresenceName(cursor.name);
  caret.append(flag);
  return caret;
};

/**
 * Hangs each name flag in `dom` on whichever side of its caret it fits
 * inside `dom`: its own side (`data-end`) when that fits, else the side
 * with more room, as `data-side`. A phone's narrow page clips anything
 * past its edge, so a flag at the end of a line would lose letters.
 * The flag's own `max-width` and ellipsis cap a name too long for either.
 */
export const fitCursorFlags = (dom: HTMLElement) => {
  const flags = dom.querySelectorAll<HTMLElement>(".zeke-remote-caret__flag");
  if (flags.length === 0) {
    return;
  }
  const bounds = dom.getBoundingClientRect();
  for (const flag of flags) {
    const caret = flag.parentElement;
    if (caret === null) {
      continue;
    }
    const at = caret.getBoundingClientRect();
    const width = flag.getBoundingClientRect().width;
    const roomRight = bounds.right - at.left;
    const roomLeft = at.right - bounds.left;
    const ownLeft = flag.dataset["end"] === "true";
    const fitsOwn = width <= (ownLeft ? roomLeft : roomRight);
    const side = (fitsOwn ? ownLeft : roomLeft > roomRight) ? "left" : "right";
    if (flag.dataset["side"] !== side) {
      flag.dataset["side"] = side;
    }
  }
};

const decorationsOf = (state: EditorState, cursors: ReadonlyMap<string, DocRemoteCursor>) => {
  const decorations: Array<Decoration> = [];
  for (const cursor of cursors.values()) {
    if (cursor.anchor === null || cursor.head === null) {
      continue;
    }
    const anchor = positionOf(state, cursor.anchor);
    const head = positionOf(state, cursor.head);
    if (anchor === null || head === null) {
      continue;
    }
    const flagEnd = head > anchor;
    const name = docPresenceName(cursor.name);
    decorations.push(
      Decoration.widget(head, () => caretElement(cursor, flagEnd), {
        key: `${cursor.connectionId}:${cursor.userId}:${name}:${flagEnd}`,
        side: 10,
        ignoreSelection: true,
      }),
    );
    if (anchor !== head) {
      decorations.push(
        Decoration.inline(
          Math.min(anchor, head),
          Math.max(anchor, head),
          { class: "zeke-remote-selection", style: colorStyle(cursor.userId) },
          { inclusiveStart: false, inclusiveEnd: true },
        ),
      );
    }
  }
  return DecorationSet.create(state.doc, decorations);
};

export const remoteCursorsKey = new PluginKey<DecorationSet>("zekeDocRemoteCursors");

/** Whether `transaction` is Yjs applying someone's edit (positions must be read again). */
const isRemoteChange = (transaction: Transaction) => {
  const meta: unknown = transaction.getMeta(ySyncPluginKey);
  return typeof meta === "object" && meta !== null && "isChangeOrigin" in meta;
};

export interface RemoteCursorsOptions {
  /** The others' cursors; `null` draws none. */
  readonly store: RemoteCursorStore | null;
  /** Whether the person has a caret to share: not when only viewing. */
  readonly sharesCursor: () => boolean;
  /** Reads the caller's callback at call time, so a new one needs no new editor. */
  readonly onLocalCursorChange: () => ((cursor: LocalCursor | null) => void) | undefined;
  /** Whether each name flag is kept inside the body ({@link fitCursorFlags}). */
  readonly fitFlags: boolean;
}

/** Sends the window's cursor, at most once per {@link localCursorThrottleMs}, and `null` on blur. */
const makeLocalCursorSender = (options: RemoteCursorsOptions) => {
  // What was sent last; "" for no cursor, which is where it starts.
  let lastSent = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastAt = 0;
  let view: EditorView | undefined;

  const deliver = (cursor: LocalCursor | null) => {
    const key = cursor === null ? "" : `${cursor.anchor} ${cursor.head}`;
    if (key === lastSent) {
      return;
    }
    lastSent = key;
    options.onLocalCursorChange()?.(cursor);
  };

  const sendNow = () => {
    timer = undefined;
    lastAt = Date.now();
    if (view === undefined || !view.hasFocus() || !options.sharesCursor()) {
      deliver(null);
      return;
    }
    const cursor = localCursorOf(view.state);
    if (cursor !== undefined) {
      deliver(cursor);
    }
  };

  return {
    attach: (next: EditorView) => {
      view = next;
    },
    /** The selection or focus may have changed: send soon, keeping the pace. */
    moved: () => {
      if (timer !== undefined) {
        return;
      }
      timer = setTimeout(sendNow, Math.max(0, lastAt + localCursorThrottleMs - Date.now()));
    },
    /** The editor lost focus: no caret to show, at once. */
    left: () => {
      clearTimeout(timer);
      timer = undefined;
      deliver(null);
    },
    destroy: () => {
      clearTimeout(timer);
      timer = undefined;
      deliver(null);
      view = undefined;
    },
  };
};

const remoteCursorsPlugin = (options: RemoteCursorsOptions) => {
  const sender = makeLocalCursorSender(options);
  const read = () => options.store?.get() ?? new Map<string, DocRemoteCursor>();
  return new Plugin<DecorationSet>({
    key: remoteCursorsKey,
    state: {
      init: (_, state) => decorationsOf(state, read()),
      apply: (transaction, decorations, _old, state) =>
        transaction.getMeta(remoteCursorsKey) === true || isRemoteChange(transaction)
          ? decorationsOf(state, read())
          : decorations.map(transaction.mapping, transaction.doc),
    },
    props: {
      decorations: (state) => remoteCursorsKey.getState(state),
      handleDOMEvents: {
        focus: () => {
          sender.moved();
          return false;
        },
        blur: () => {
          sender.left();
          return false;
        },
      },
    },
    view: (view) => {
      sender.attach(view);
      const stop = options.store?.subscribe(() => {
        view.dispatch(view.state.tr.setMeta(remoteCursorsKey, true));
      });
      // Measured once a frame at most, before it paints, so a keystroke
      // never forces a layout of its own: when the doc or the cursors
      // change, and when the page resizes (a phone turning) and lines wrap anew.
      let frame: number | undefined;
      const fit = options.fitFlags
        ? () => {
            frame ??= requestAnimationFrame(() => {
              frame = undefined;
              fitCursorFlags(view.dom);
            });
          }
        : undefined;
      if (fit !== undefined) {
        fit();
        window.addEventListener("resize", fit);
      }
      let shares = options.sharesCursor();
      return {
        // A mode change dispatches too (`DocEditor`), so sharing stops at once.
        update: (next, previous) => {
          if (
            fit !== undefined &&
            (next.state.doc !== previous.doc ||
              remoteCursorsKey.getState(next.state) !== remoteCursorsKey.getState(previous))
          ) {
            fit();
          }
          const sharesNow = options.sharesCursor();
          const moved = !next.state.selection.eq(previous.selection);
          if (sharesNow !== shares || (moved && next.hasFocus())) {
            shares = sharesNow;
            sender.moved();
          }
        },
        destroy: () => {
          stop?.();
          if (fit !== undefined) {
            window.removeEventListener("resize", fit);
          }
          if (frame !== undefined) {
            cancelAnimationFrame(frame);
          }
          sender.destroy();
        },
      };
    },
  });
};

/** The Tiptap extension around {@link remoteCursorsPlugin}. */
export const RemoteCursors = Extension.create<RemoteCursorsOptions>({
  name: "zekeDocRemoteCursors",
  addOptions: () => ({
    store: null,
    sharesCursor: () => false,
    onLocalCursorChange: () => undefined,
    fitFlags: false,
  }),
  addProseMirrorPlugins() {
    return [remoteCursorsPlugin(this.options)];
  },
});
