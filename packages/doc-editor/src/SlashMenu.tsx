import type { Editor } from "@tiptap/core";
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { filterSlashCommands, runSlashCommand } from "./blocks.ts";
import type { KeyRouter } from "./keyRouter.ts";
import { findSlashMatch } from "./slashMatch.ts";
import {
  anchorOf,
  keepSelection,
  useEditorSnapshot,
  usePlacement,
  type Anchored,
} from "./snapshot.ts";

type SlashSnapshot =
  { readonly open: false } | ({ readonly open: true; readonly query: string } & Anchored);

const closed: SlashSnapshot = { open: false };

// Keeps the highlighted command in view as the arrows move past the menu's edge.
const revealOption = (node: HTMLDivElement | null) => {
  node?.scrollIntoView?.({ block: "nearest" });
};

export type SlashMenuProps = {
  readonly editor: Editor;
  readonly container: RefObject<HTMLDivElement | null>;
  readonly keyRouter: KeyRouter;
  /** Offers `/image`, which calls this to pick images to upload. */
  readonly onPickImages?: () => void;
  /** Offers `/template`, which calls this to open the starter template picker. */
  readonly onPickTemplate?: () => void;
  /** Offers `/import`, which calls this to import local `.md`, `.html`, or `.txt` files. */
  readonly onImportFiles?: () => void;
};

/** The block menu that a `/` opens, in edit mode. */
export function SlashMenu({
  editor,
  container,
  keyRouter,
  onPickImages,
  onPickTemplate,
  onImportFiles,
}: SlashMenuProps) {
  // The `/` that Escape closed the menu for; it stays closed until that `/` goes.
  const dismissedAt = useRef<number | null>(null);
  const [highlight, setHighlight] = useState({ query: "", index: 0 });

  const [snapshot, refresh] = useEditorSnapshot<SlashSnapshot>(editor, () => {
    const match = findSlashMatch(editor.state);
    if (match === null) {
      dismissedAt.current = null;
      return closed;
    }
    if (dismissedAt.current === match.from) return closed;
    return { open: true, ...match, ...anchorOf(editor, container.current, match.from, match.from) };
  });

  const query = snapshot.open ? snapshot.query : "";
  const withImage = onPickImages !== undefined;
  const withTemplate = onPickTemplate !== undefined;
  const withImport = onImportFiles !== undefined;
  const commands = useMemo(
    () => filterSlashCommands(query, { withImage, withTemplate, withImport }),
    [query, withImage, withTemplate, withImport],
  );
  const index =
    highlight.query === query ? Math.min(highlight.index, Math.max(0, commands.length - 1)) : 0;

  useEffect(() => {
    if (!snapshot.open) return undefined;
    const { from, to, query: current } = snapshot;
    const dismiss = () => {
      dismissedAt.current = from;
      refresh();
    };
    return keyRouter.add((event) => {
      if (event.key === "Escape") {
        dismiss();
        return true;
      }
      if (commands.length === 0 || event.isComposing) return false;
      const move = (by: number) => {
        setHighlight({ query: current, index: (index + by + commands.length) % commands.length });
        return true;
      };
      switch (event.key) {
        case "ArrowDown":
          return move(1);
        case "ArrowUp":
          return move(-1);
        case "Enter":
        case "Tab": {
          const command = commands[index];
          if (command === undefined) return false;
          runSlashCommand(
            editor,
            command,
            { from, to },
            {
              ...(onPickImages === undefined ? {} : { onPickImages }),
              ...(onPickTemplate === undefined ? {} : { onPickTemplate }),
              ...(onImportFiles === undefined ? {} : { onImportFiles }),
            },
          );
          return true;
        }
        default:
          return false;
      }
    });
  }, [
    commands,
    editor,
    index,
    keyRouter,
    onImportFiles,
    onPickImages,
    onPickTemplate,
    refresh,
    snapshot,
  ]);

  const root = usePlacement<HTMLDivElement>(
    container,
    snapshot.open ? snapshot : null,
    "below-start",
    refresh,
  );

  if (!snapshot.open) return null;

  return (
    <div ref={root} className="zeke-doc-menu zeke-doc-slash" role="listbox" aria-label="Blocks">
      {commands.length === 0 ? (
        <p className="zeke-doc-menu__empty">No blocks match</p>
      ) : (
        commands.map((command, position) => (
          <div
            key={command.id}
            role="option"
            aria-selected={position === index}
            ref={position === index ? revealOption : undefined}
            className="zeke-doc-menu__item"
            onMouseDown={keepSelection}
            onMouseEnter={() => setHighlight({ query, index: position })}
            onClick={() =>
              runSlashCommand(
                editor,
                command,
                { from: snapshot.from, to: snapshot.to },
                {
                  ...(onPickImages === undefined ? {} : { onPickImages }),
                  ...(onPickTemplate === undefined ? {} : { onPickTemplate }),
                  ...(onImportFiles === undefined ? {} : { onImportFiles }),
                },
              )
            }
          >
            <span className="zeke-doc-menu__label">{command.label}</span>
            <span className="zeke-doc-menu__hint">{command.hint}</span>
          </div>
        ))
      )}
    </div>
  );
}
