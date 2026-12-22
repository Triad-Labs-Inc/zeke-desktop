import {
  type KeyboardEvent,
  type RefObject,
  useCallback,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  insertMention,
  type MentionPick,
  mentionCandidates,
  mentionQueryAt,
} from "../lib/docComments.ts";
import type { SharePerson } from "../lib/docShare.ts";
import { cn } from "../lib/utils.ts";
import { InitialAvatar } from "./person-avatar.tsx";

/** Room for the space between the text and the picker. */
const mentionListGap = 12;

/** What a comment or reply field holds: its text, and the people picked from `@`. */
export interface CommentText {
  readonly text: string;
  readonly picks: ReadonlyArray<MentionPick>;
}

/**
 * A comment's text box that grows with its text, with the `@` picker of
 * the workspace's people under it (board C5, people only). Picking puts
 * `@Name` in the text. With the picker open, the arrows move, Enter or Tab
 * picks and Escape closes it; otherwise Enter (`submitOn: "enter"`, the
 * reply bar) or Cmd/Ctrl+Enter (the new comment) sends, and Escape calls
 * `onEscape`. Inside a `data-mention-bounds` element, which cuts off what
 * reaches out of it, the picker opens upwards where it has no room below.
 */
export function CommentField({
  value,
  onChange,
  people,
  label,
  placeholder,
  submitOn,
  onSubmit,
  onEscape,
  fieldRef,
  autoFocus,
  className,
}: {
  value: CommentText;
  onChange: (next: CommentText) => void;
  people: ReadonlyArray<SharePerson>;
  label: string;
  placeholder: string;
  submitOn: "enter" | "mod-enter";
  onSubmit: () => void;
  onEscape?: () => void;
  fieldRef?: RefObject<HTMLTextAreaElement | null>;
  autoFocus?: boolean;
  className?: string;
}) {
  const listId = useId();
  const own = useRef<HTMLTextAreaElement | null>(null);
  const setField = useCallback(
    (element: HTMLTextAreaElement | null) => {
      own.current = element;
      if (fieldRef !== undefined) fieldRef.current = element;
    },
    [fieldRef],
  );
  const [caret, setCaret] = useState(0);
  const [highlight, setHighlight] = useState(0);
  const [closedAt, setClosedAt] = useState<number | null>(null);
  const mention = mentionQueryAt(value.text, caret);
  const rows =
    mention === null || closedAt === mention.start ? [] : mentionCandidates(people, mention.query);
  const shown = Math.min(highlight, Math.max(rows.length - 1, 0));
  // Where the caret goes once a picked name is in the text.
  const pendingCaret = useRef<number | null>(null);
  useLayoutEffect(() => {
    const at = pendingCaret.current;
    if (at !== null && own.current !== null && own.current.value === value.text) {
      pendingCaret.current = null;
      own.current.setSelectionRange(at, at);
    }
  }, [value.text]);

  const list = useRef<HTMLDivElement>(null);
  const [opensUp, setOpensUp] = useState(false);
  const rowCount = rows.length;
  useLayoutEffect(() => {
    const field = own.current;
    const bounds = field?.closest("[data-mention-bounds]")?.getBoundingClientRect();
    if (rowCount === 0 || field === null || bounds === undefined) return;
    const { top, bottom } = field.getBoundingClientRect();
    const height = (list.current?.offsetHeight ?? 0) + mentionListGap;
    setOpensUp(bottom + height > bounds.bottom && top - height >= bounds.top);
  }, [rowCount]);

  const pick = (person: MentionPick) => {
    if (mention === null) return;
    const next = insertMention(value.text, mention, caret, person.name);
    onChange({
      text: next.text,
      picks: [...value.picks.filter((each) => each.userId !== person.userId), person],
    });
    setCaret(next.caret);
    setHighlight(0);
    pendingCaret.current = next.caret;
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    const chosen = rows[shown];
    if (chosen !== undefined) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        setHighlight((shown + step + rows.length) % rows.length);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        pick(chosen);
        return;
      }
      if (event.key === "Escape" && mention !== null) {
        event.preventDefault();
        event.stopPropagation();
        setClosedAt(mention.start);
        return;
      }
    }
    if (event.key === "Enter") {
      const mod = event.metaKey || event.ctrlKey;
      if (submitOn === "mod-enter" ? mod : !event.shiftKey) {
        event.preventDefault();
        onSubmit();
      }
      return;
    }
    if (event.key === "Escape" && onEscape !== undefined) {
      event.preventDefault();
      event.stopPropagation();
      onEscape();
    }
  };

  return (
    <div className="relative min-w-0 flex-1">
      <textarea
        ref={setField}
        aria-label={label}
        rows={1}
        value={value.text}
        placeholder={placeholder}
        autoFocus={autoFocus}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={rows.length > 0}
        aria-controls={rows.length > 0 ? listId : undefined}
        onChange={(event) => {
          onChange({ text: event.target.value, picks: value.picks });
          setCaret(event.target.selectionStart);
          setHighlight(0);
          setClosedAt(null);
        }}
        onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
        onKeyDown={onKeyDown}
        className={cn(
          "block w-full resize-none bg-transparent text-sm/[21px] text-foreground outline-none field-sizing-content placeholder:text-muted-foreground",
          className,
        )}
      />
      {rows.length === 0 ? null : (
        <div
          ref={list}
          id={listId}
          role="listbox"
          aria-label="People"
          className={cn(
            "absolute left-0 z-30 w-64 rounded-xl border border-border bg-popover p-1.5 text-popover-foreground shadow-md",
            opensUp ? "bottom-full mb-1" : "top-full mt-1",
          )}
        >
          {rows.map((row, index) => (
            <div
              key={row.userId}
              role="option"
              aria-selected={index === shown}
              tabIndex={-1}
              onMouseDown={(event) => event.preventDefault()}
              onMouseEnter={() => setHighlight(index)}
              onClick={() => pick(row)}
              className={cn(
                "flex h-9 cursor-pointer items-center gap-2.5 rounded-lg px-2.5 text-sm/5 font-semibold",
                index === shown && "bg-muted",
              )}
            >
              <InitialAvatar userId={row.userId} name={row.name} size="xs" />
              <span className="truncate">{row.name}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
