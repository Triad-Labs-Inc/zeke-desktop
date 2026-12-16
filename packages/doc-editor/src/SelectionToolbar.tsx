import type { Editor } from "@tiptap/core";
import { NodeSelection } from "@tiptap/pm/state";
import { CellSelection, isInTable } from "@tiptap/pm/tables";
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import {
  activeBlockKind,
  blockLabel,
  blockOptions,
  setBlockKind,
  type BlockKind,
} from "./blocks.ts";
import { commentSelectionOf, type CommentSelection } from "./commentSelection.ts";
import {
  BoldIcon,
  CheckIcon,
  ChevronDownIcon,
  CodeIcon,
  CommentIcon,
  ItalicIcon,
  LinkIcon,
  StrikeIcon,
} from "./icons.tsx";
import type { KeyRouter } from "./keyRouter.ts";
import { parseLinkInput } from "./linkInput.ts";
import {
  anchorOf,
  keepSelection,
  useEditorSnapshot,
  usePlacement,
  type Anchored,
} from "./snapshot.ts";

type ToolbarSnapshot =
  | { readonly open: false }
  | ({
      readonly open: true;
      readonly block: BlockKind;
      readonly inCode: boolean;
      readonly inTable: boolean;
      readonly bold: boolean;
      readonly italic: boolean;
      readonly strike: boolean;
      readonly code: boolean;
      readonly link: string | null;
    } & Anchored);

const closed: ToolbarSnapshot = { open: false };

type Range = { readonly from: number; readonly to: number };

const selectionKey = ({ from, to }: Range): string => `${from}:${to}`;

export type SelectionToolbarProps = {
  readonly editor: Editor;
  readonly container: RefObject<HTMLDivElement | null>;
  readonly keyRouter: KeyRouter;
  /** When given, the bar leads with Comment, as board U1 does. */
  readonly onRequestComment?: (selection: CommentSelection) => void;
};

/** The formatting bar over a non-empty selection, in edit mode. */
export function SelectionToolbar({
  editor,
  container,
  keyRouter,
  onRequestComment,
}: SelectionToolbarProps) {
  // Closed by Escape for this exact selection, or by focus leaving the editor and the toolbar.
  const dismissed = useRef<string | null>(null);
  const blurred = useRef(false);

  const [snapshot, refresh] = useEditorSnapshot<ToolbarSnapshot>(editor, () => {
    const { selection } = editor.state;
    const { from, to, empty } = selection;
    if (
      empty ||
      selection instanceof NodeSelection ||
      selection instanceof CellSelection ||
      blurred.current
    )
      return closed;
    if (dismissed.current === selectionKey(selection)) return closed;
    const link: unknown = editor.getAttributes("link")["href"];
    return {
      open: true,
      from,
      to,
      ...anchorOf(editor, container.current, from, to),
      block: activeBlockKind(editor),
      inCode: editor.isActive("codeBlock"),
      inTable: isInTable(editor.state),
      bold: editor.isActive("bold"),
      italic: editor.isActive("italic"),
      strike: editor.isActive("strike"),
      code: editor.isActive("code"),
      link: typeof link === "string" ? link : null,
    };
  });

  const root = usePlacement<HTMLDivElement>(
    container,
    snapshot.open ? snapshot : null,
    "above",
    refresh,
  );

  const dismiss = useCallback(
    (range: Range) => {
      dismissed.current = selectionKey(range);
      refresh();
    },
    [refresh],
  );

  // Moving between the editor and the toolbar (the link field) keeps it open.
  const onFocusOut = useCallback(
    (next: EventTarget | null) => {
      if (next instanceof Node && (editor.view.dom.contains(next) || root.current?.contains(next)))
        return;
      blurred.current = true;
      refresh();
    },
    [editor, refresh, root],
  );

  useEffect(() => {
    const onBlur = ({ event }: { event: FocusEvent }) => onFocusOut(event.relatedTarget);
    const onFocus = () => {
      blurred.current = false;
      refresh();
    };
    editor.on("blur", onBlur);
    editor.on("focus", onFocus);
    return () => {
      editor.off("blur", onBlur);
      editor.off("focus", onFocus);
    };
  }, [editor, onFocusOut, refresh]);

  useEffect(() => {
    if (!snapshot.open) return undefined;
    return keyRouter.add((event) => {
      if (event.key !== "Escape") return false;
      dismiss(snapshot);
      return true;
    });
  }, [dismiss, keyRouter, snapshot]);

  if (!snapshot.open) return null;

  const close = () => {
    dismiss(snapshot);
    editor.commands.focus();
  };

  return (
    <div
      ref={root}
      className="zeke-doc-toolbar"
      role="toolbar"
      aria-label="Formatting"
      onBlur={(event) => onFocusOut(event.relatedTarget)}
    >
      <ToolbarBody
        key={selectionKey(snapshot)}
        editor={editor}
        snapshot={snapshot}
        onClose={close}
        {...(onRequestComment === undefined ? {} : { onRequestComment })}
      />
    </div>
  );
}

type OpenSnapshot = Extract<ToolbarSnapshot, { open: true }>;

function ToolbarBody({
  editor,
  snapshot,
  onClose,
  onRequestComment,
}: {
  readonly editor: Editor;
  readonly snapshot: OpenSnapshot;
  readonly onClose: () => void;
  readonly onRequestComment?: (selection: CommentSelection) => void;
}) {
  const [panel, setPanel] = useState<"none" | "blocks" | "link">("none");

  if (panel === "link") {
    return (
      <LinkForm
        editor={editor}
        current={snapshot.link}
        onDone={() => setPanel("none")}
        onClose={onClose}
      />
    );
  }

  return (
    <>
      {onRequestComment === undefined ? null : (
        <>
          <button
            type="button"
            className="zeke-doc-toolbar__comment"
            onMouseDown={keepSelection}
            onClick={() => onRequestComment(commentSelectionOf(editor, snapshot.from, snapshot.to))}
          >
            <CommentIcon />
            Comment
          </button>
          <span className="zeke-doc-toolbar__divider" aria-hidden="true" />
        </>
      )}
      {snapshot.inTable ? null : (
        <div className="zeke-doc-toolbar__group">
          <button
            type="button"
            className="zeke-doc-toolbar__block"
            aria-haspopup="menu"
            aria-expanded={panel === "blocks"}
            onMouseDown={keepSelection}
            onClick={() => setPanel(panel === "blocks" ? "none" : "blocks")}
          >
            {blockLabel(snapshot.block)}
            <ChevronDownIcon />
          </button>
          {panel === "blocks" ? (
            <div
              className="zeke-doc-menu zeke-doc-toolbar__blocks"
              role="menu"
              aria-label="Turn into"
            >
              {blockOptions.map((option) => (
                <button
                  key={option.kind}
                  type="button"
                  role="menuitemradio"
                  aria-checked={snapshot.block === option.kind}
                  className="zeke-doc-menu__item"
                  onMouseDown={keepSelection}
                  onClick={() => {
                    setPanel("none");
                    setBlockKind(editor, option.kind);
                  }}
                >
                  <span className="zeke-doc-menu__label">{option.label}</span>
                  {snapshot.block === option.kind ? <CheckIcon /> : null}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      )}
      {snapshot.inCode ? null : (
        <>
          {snapshot.inTable ? null : (
            <span className="zeke-doc-toolbar__divider" aria-hidden="true" />
          )}
          <MarkButton
            label="Bold"
            active={snapshot.bold}
            onPress={() => editor.chain().focus().toggleBold().run()}
          >
            <BoldIcon />
          </MarkButton>
          <MarkButton
            label="Italic"
            active={snapshot.italic}
            onPress={() => editor.chain().focus().toggleItalic().run()}
          >
            <ItalicIcon />
          </MarkButton>
          <MarkButton
            label="Strikethrough"
            active={snapshot.strike}
            onPress={() => editor.chain().focus().toggleStrike().run()}
          >
            <StrikeIcon />
          </MarkButton>
          <MarkButton
            label="Inline code"
            active={snapshot.code}
            onPress={() => editor.chain().focus().toggleCode().run()}
          >
            <CodeIcon />
          </MarkButton>
          <MarkButton label="Link" active={snapshot.link !== null} onPress={() => setPanel("link")}>
            <LinkIcon />
          </MarkButton>
        </>
      )}
    </>
  );
}

function MarkButton({
  label,
  active,
  onPress,
  children,
}: {
  readonly label: string;
  readonly active: boolean;
  readonly onPress: () => void;
  readonly children: ReactNode;
}) {
  return (
    <button
      type="button"
      className="zeke-doc-toolbar__button"
      aria-label={label}
      title={label}
      aria-pressed={active}
      onMouseDown={keepSelection}
      onClick={onPress}
    >
      {children}
    </button>
  );
}

function LinkForm({
  editor,
  current,
  onDone,
  onClose,
}: {
  readonly editor: Editor;
  readonly current: string | null;
  readonly onDone: () => void;
  readonly onClose: () => void;
}) {
  const [value, setValue] = useState(current ?? "");
  const [error, setError] = useState<string | null>(null);
  const errorId = useId();

  const apply = () => {
    const result = parseLinkInput(value);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    editor.chain().focus().extendMarkRange("link").setLink({ href: result.href }).run();
    onDone();
  };

  const remove = () => {
    editor.chain().focus().extendMarkRange("link").unsetLink().run();
    onDone();
  };

  return (
    <form
      className="zeke-doc-link"
      onSubmit={(event) => {
        event.preventDefault();
        apply();
      }}
    >
      <div className="zeke-doc-link__row">
        <input
          className="zeke-doc-link__input"
          type="text"
          inputMode="url"
          autoFocus
          aria-label="Link address"
          aria-invalid={error !== null}
          aria-describedby={error === null ? undefined : errorId}
          placeholder="Paste or type a link"
          value={value}
          onChange={(event) => {
            setValue(event.target.value);
            setError(null);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              onClose();
            }
          }}
        />
        <button type="submit" className="zeke-doc-link__action" onMouseDown={keepSelection}>
          Apply
        </button>
        {current === null ? null : (
          <button
            type="button"
            className="zeke-doc-link__action"
            onMouseDown={keepSelection}
            onClick={remove}
          >
            Remove
          </button>
        )}
      </div>
      {error === null ? null : (
        <p id={errorId} className="zeke-doc-link__error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}
