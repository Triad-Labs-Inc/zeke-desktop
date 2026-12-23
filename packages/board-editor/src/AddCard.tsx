import type { WhiteboardCardTarget } from "@zeke/shared/whiteboard";
import { type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import type { BoardCardHost, BoardCardResults } from "./cards.ts";
import { PictureIcon } from "./icons.tsx";
import { toolKeys } from "./tools.ts";

const nothingYet: BoardCardResults = { results: [], isSearching: true, problem: null };

/** What "+" opens: a search over Zeke for something to put on the board, or a picture. */
export function AddCard({
  cards,
  onClose,
  onAddPicture,
  onPick,
}: {
  readonly cards: BoardCardHost | undefined;
  readonly onClose: () => void;
  readonly onAddPicture: (() => void) | undefined;
  readonly onPick: (target: WhiteboardCardTarget) => void;
}) {
  const popup = useRef<HTMLDivElement>(null);
  useEffect(() => {
    popup.current?.querySelector<HTMLElement>("input, button")?.focus();
  }, []);
  useEffect(() => {
    const closeOutside = (event: PointerEvent) => {
      const holder = popup.current?.parentElement;
      if (event.target instanceof Node && holder?.contains(event.target) !== true) onClose();
    };
    document.addEventListener("pointerdown", closeOutside, true);
    return () => document.removeEventListener("pointerdown", closeOutside, true);
  }, [onClose]);
  return (
    <div
      ref={popup}
      className="zeke-board-menu"
      data-has-search={cards === undefined ? undefined : ""}
      role="dialog"
      aria-label="Add to the board"
      data-board-popup=""
      data-board-keys="all"
      onBlur={({ relatedTarget }) => {
        // Tab went on to something else. Leaving the window keeps it open.
        const holder = popup.current?.parentElement;
        if (relatedTarget instanceof Node && holder?.contains(relatedTarget) !== true) onClose();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        popup.current?.parentElement?.querySelector<HTMLElement>("[aria-haspopup]")?.focus();
        onClose();
      }}
    >
      {cards !== undefined && (
        <CardSearch
          cards={cards}
          onPick={(target) => {
            onClose();
            onPick(target);
          }}
        />
      )}
      {onAddPicture !== undefined && (
        <button
          type="button"
          className="zeke-board-menu-item"
          aria-keyshortcuts={toolKeys.picture}
          onClick={() => {
            onClose();
            onAddPicture();
          }}
        >
          <PictureIcon />
          Picture
          <kbd>{toolKeys.picture}</kbd>
        </button>
      )}
    </div>
  );
}

function CardSearch({
  cards,
  onPick,
}: {
  readonly cards: BoardCardHost;
  readonly onPick: (target: WhiteboardCardTarget) => void;
}) {
  const id = useId();
  const [query, setQuery] = useState("");
  const [found, setFound] = useState(nothingYet);
  /** What is chosen, by key: more results may come in above it. */
  const [chosen, setChosen] = useState<string | null>(null);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => cards.search(query, setFound), [cards, query]);
  const { results, isSearching, problem } = found;
  const at = Math.max(
    0,
    results.findIndex(({ key }) => key === chosen),
  );
  const active = results[at];
  const optionId = (key: string) => `${id}-${key}`;

  const choose = (index: number) => {
    const next = results[Math.max(0, Math.min(results.length - 1, index))];
    if (next === undefined) return;
    setChosen(next.key);
    const option = list.current?.querySelector(`[id="${CSS.escape(optionId(next.key))}"]`);
    option?.scrollIntoView?.({ block: "nearest" });
  };

  const onKeyDown = (event: KeyboardEvent) => {
    // Enter ends an input method's word first.
    if (event.nativeEvent.isComposing) return;
    const steps: Readonly<Record<string, number>> = {
      ArrowDown: at + 1,
      ArrowUp: at - 1,
      PageDown: at + 5,
      PageUp: at - 5,
    };
    const next = steps[event.key];
    if (next !== undefined) {
      event.preventDefault();
      choose(next);
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (active !== undefined) onPick(active.target);
    }
  };

  const status =
    problem ??
    (results.length > 0
      ? null
      : isSearching
        ? "Searching…"
        : query.trim() === ""
          ? "Nothing here yet"
          : "Nothing found");
  return (
    <>
      <input
        type="text"
        className="zeke-board-search"
        role="combobox"
        aria-label="Search Zeke"
        aria-expanded={results.length > 0}
        aria-controls={`${id}-list`}
        aria-autocomplete="list"
        aria-activedescendant={active === undefined ? undefined : optionId(active.key)}
        placeholder="Search Zeke"
        autoComplete="off"
        spellCheck={false}
        maxLength={200}
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setChosen(null);
        }}
        onKeyDown={onKeyDown}
      />
      <div
        ref={list}
        id={`${id}-list`}
        className="zeke-board-results"
        role="listbox"
        aria-label={query.trim() === "" ? "Recent" : "Results"}
        hidden={results.length === 0}
      >
        {results.map(({ key, title, detail, target }) => (
          <div
            key={key}
            id={optionId(key)}
            role="option"
            aria-selected={key === active?.key}
            className="zeke-board-result"
            onPointerMove={() => setChosen(key)}
            // The search keeps the focus.
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => onPick(target)}
          >
            <span>{title}</span>
            <span>{detail}</span>
          </div>
        ))}
      </div>
      <p className="zeke-board-results-status" role="status" hidden={status === null}>
        {status}
      </p>
    </>
  );
}
