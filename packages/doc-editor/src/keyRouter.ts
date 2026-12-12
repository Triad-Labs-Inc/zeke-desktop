import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";

export type KeyHandler = (event: KeyboardEvent) => boolean;

/**
 * Lets an open menu take a key before the editor does, so ArrowDown or
 * Enter moves through the menu instead of the caret.
 */
export type KeyRouter = {
  readonly add: (handler: KeyHandler) => () => void;
  readonly handle: (event: KeyboardEvent) => boolean;
};

export const createKeyRouter = (): KeyRouter => {
  const handlers = new Set<KeyHandler>();
  return {
    add: (handler) => {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },
    handle: (event) => {
      for (const handler of handlers) {
        if (handler(event)) return true;
      }
      return false;
    },
  };
};

const docEditorKeysPluginKey = new PluginKey("zekeDocEditorKeys");

/** Gives the key router the first look at every key, before any keymap (lists bind Enter). */
export const DocEditorKeys = Extension.create<{ router: KeyRouter }>({
  name: "zekeDocEditorKeys",
  priority: 1000,
  addOptions() {
    return { router: createKeyRouter() };
  },
  addProseMirrorPlugins() {
    const { router } = this.options;
    return [
      new Plugin({
        key: docEditorKeysPluginKey,
        props: { handleKeyDown: (_view, event) => router.handle(event) },
      }),
    ];
  },
});
