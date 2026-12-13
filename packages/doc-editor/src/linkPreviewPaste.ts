import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { yUndoPluginKey } from "@tiptap/y-tiptap";
import { blockIdOf } from "@zeke/doc-format";
import { linkPreviewUrlOf } from "@zeke/shared/linkPreviewRules";
import { resolvePreviewOnce } from "./linkPreviews.ts";
import { findBlock } from "./mediaCommands.ts";
import type { DocLinkPreviewAdapter } from "./mediaTypes.ts";

/**
 * A pasted link that stands alone gets a preview card under its block, as
 * in board b20QJ. The paste itself goes in as usual (the link, as text);
 * only once the server has read the page (`ready`) does a `docLinkPreview`
 * go in, in its own transaction, so `×` or an undo takes the card away and
 * leaves the link. Nothing is added when the editor stopped editing
 * meanwhile, or the block already has this card under it.
 */

const linkPreviewPasteKey = new PluginKey("zekeDocLinkPreviewPaste");

/** The page a pasted text previews: one public web link and nothing else, or `undefined`. */
export const pastedPreviewUrlOf = (text: string): string | undefined => {
  const trimmed = text.trim();
  if (trimmed === "" || /\s/.test(trimmed)) return undefined;
  return linkPreviewUrlOf(trimmed);
};

const unfurl = async (
  view: EditorView,
  adapter: DocLinkPreviewAdapter,
  url: string,
  blockId: string,
) => {
  const data = await resolvePreviewOnce(adapter, url);
  if (data === null || data.state !== "ready" || view.isDestroyed || !view.editable) return;
  const { state } = view;
  const type = state.schema.nodes["docLinkPreview"];
  const found = findBlock(state, blockId);
  if (type === undefined || found === null) return;
  const stored = linkPreviewUrlOf(data.url) ?? url;
  const after = found.pos + found.node.nodeSize;
  const $after = state.doc.resolve(after);
  if ($after.nodeAfter?.type === type && $after.nodeAfter.attrs["url"] === stored) return;
  if (!$after.parent.canReplaceWith($after.index(), $after.index(), type)) return;
  // Yjs merges local changes made within half a second into one undo
  // step; the card gets its own, so an undo takes it and leaves the link.
  yUndoPluginKey.getState(state)?.undoManager.stopCapturing();
  view.dispatch(state.tr.insert(after, type.create({ url: stored })));
};

export interface LinkPreviewPasteOptions {
  /**
   * Read at paste time: the adapter, or `undefined` when previews are not
   * offered. Only its `resolveLinkPreview` is used, and only an editor pastes.
   */
  readonly adapter: () => DocLinkPreviewAdapter | undefined;
}

export const LinkPreviewPaste = Extension.create<LinkPreviewPasteOptions>({
  name: "zekeDocLinkPreviewPaste",
  addOptions: () => ({ adapter: () => undefined }),
  addProseMirrorPlugins() {
    const { adapter: readAdapter } = this.options;
    return [
      new Plugin({
        key: linkPreviewPasteKey,
        props: {
          handlePaste: (view, event) => {
            const adapter = readAdapter();
            if (adapter?.resolveLinkPreview === undefined || !view.editable) return false;
            const url = pastedPreviewUrlOf(event.clipboardData?.getData("text/plain") ?? "");
            if (url === undefined || view.state.selection.$from.parent.type.spec.code === true) {
              return false;
            }
            // ProseMirror applies the paste right after this returns; the
            // block holding the caret then is the one the link went into.
            queueMicrotask(() => {
              if (view.isDestroyed) return;
              const blockId = blockIdOf(view.state.selection.$from.parent);
              if (blockId !== null) void unfurl(view, adapter, url, blockId);
            });
            return false;
          },
        },
      }),
    ];
  },
});
