import type { WhiteboardCard, WhiteboardCardTarget } from "@zeke/shared/whiteboard";
import { type Ref, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { BoardController } from "./boardController.ts";
import type { BoardCardChoices } from "./cards.ts";
import { CheckIcon, ChevronIcon, OpenIcon } from "./icons.tsx";

/** Goes to the document or message a card shows. */
export function OpenCardButton({
  controller,
  card,
}: {
  readonly controller: BoardController;
  readonly card: WhiteboardCard;
}) {
  return (
    <button
      type="button"
      className="zeke-board-labelled"
      aria-keyshortcuts="Enter"
      title="Open (Enter)"
      onClick={() => controller.openCard(card)}
    >
      <OpenIcon />
      Open
    </button>
  );
}

/** The bar over a card for someone who may only look at the board. */
export function CardOpenBar({
  ref,
  controller,
  card,
}: {
  readonly ref: Ref<HTMLDivElement>;
  readonly controller: BoardController;
  readonly card: WhiteboardCard;
}) {
  return (
    <div
      ref={ref}
      className="zeke-board-selection-bar"
      role="toolbar"
      aria-label="Selection"
      data-board-popup=""
      onMouseDown={(event) => event.preventDefault()}
    >
      <OpenCardButton controller={controller} card={card} />
    </div>
  );
}

/** Whether both show the same part of the same document, whatever range of it. */
const samePart = (a: WhiteboardCardTarget, b: WhiteboardCardTarget) =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])].every(
    (key) => key === "range" || Reflect.get(a, key) === Reflect.get(b, key),
  );

/** Which slide of its deck, or which sheet, range or chart of its workbook, a card shows. */
export function CardChoice({
  controller,
  card,
  onUsed,
}: {
  readonly controller: BoardController;
  readonly card: WhiteboardCard;
  readonly onUsed: () => void;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const holder = useRef<HTMLSpanElement>(null);
  const known = controller.cards?.choices(card.target) ?? null;
  if (known === null) return null;
  const close = (isByKey: boolean) => {
    setIsOpen(false);
    if (isByKey) holder.current?.querySelector<HTMLElement>("[aria-haspopup]")?.focus();
  };
  return (
    <span ref={holder} className="zeke-board-choice">
      <button
        type="button"
        className="zeke-board-labelled"
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        onClick={() => setIsOpen(!isOpen)}
      >
        {known.name}
        <ChevronIcon />
      </button>
      {isOpen && (
        <Choices
          known={known}
          target={card.target}
          onClose={close}
          onChoose={(target, isByKey) => {
            controller.setCardTarget(card.id, target);
            close(isByKey);
            if (!isByKey) onUsed();
          }}
        />
      )}
    </span>
  );
}

function Choices({
  known: { name, choices, withRange, range },
  target,
  onClose,
  onChoose,
}: {
  readonly known: BoardCardChoices;
  readonly target: WhiteboardCardTarget;
  readonly onClose: (isByKey: boolean) => void;
  readonly onChoose: (target: WhiteboardCardTarget, isByKey: boolean) => void;
}) {
  const popup = useRef<HTMLDivElement>(null);
  const [typed, setTyped] = useState(range ?? "");
  const [isWrong, setIsWrong] = useState(false);
  useLayoutEffect(() => {
    const own = popup.current;
    const board = own?.closest(".zeke-board");
    if (own === null || board === null || board === undefined) return;
    // Low on the board it opens upward, over the card.
    const isLow = own.getBoundingClientRect().bottom > board.getBoundingClientRect().bottom - 8;
    own.toggleAttribute("data-up", isLow);
  }, []);
  useEffect(() => {
    const chosen = popup.current?.querySelector<HTMLElement>("[aria-checked='true']");
    (chosen ?? popup.current?.querySelector<HTMLElement>("button"))?.focus();
  }, []);
  useEffect(() => {
    const closeOutside = (event: PointerEvent) => {
      const around = popup.current?.parentElement;
      if (event.target instanceof Node && around?.contains(event.target) !== true) onClose(false);
    };
    document.addEventListener("pointerdown", closeOutside, true);
    return () => document.removeEventListener("pointerdown", closeOutside, true);
  }, [onClose]);
  const move = (by: number) => {
    const buttons = [...(popup.current?.querySelectorAll<HTMLElement>("[role='radio']") ?? [])];
    const at = buttons.findIndex((button) => button === document.activeElement);
    buttons[Math.max(0, Math.min(buttons.length - 1, at + by))]?.focus();
  };
  return (
    <div
      ref={popup}
      className="zeke-board-choices"
      role="dialog"
      aria-label={name}
      data-board-keys="all"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onClose(true);
        } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          move(event.key === "ArrowDown" ? 1 : -1);
        }
      }}
    >
      <div role="radiogroup" aria-label={name} className="zeke-board-choice-list">
        {choices.map((choice) => {
          const isChosen = samePart(choice.target, target);
          return (
            <button
              key={JSON.stringify(choice.target)}
              type="button"
              role="radio"
              aria-checked={isChosen}
              className="zeke-board-menu-item"
              onClick={(event) => onChoose(choice.target, event.detail === 0)}
            >
              <span>{choice.label}</span>
              {isChosen && <CheckIcon />}
            </button>
          );
        })}
      </div>
      {withRange !== undefined && (
        <form
          className="zeke-board-range"
          onSubmit={(event) => {
            event.preventDefault();
            const next = withRange(typed);
            if (next === null) setIsWrong(true);
            else onChoose(next, true);
          }}
        >
          <label>
            Range
            <input
              type="text"
              value={typed}
              placeholder="A1:C8"
              maxLength={40}
              autoComplete="off"
              spellCheck={false}
              aria-invalid={isWrong}
              onChange={(event) => {
                setTyped(event.target.value);
                setIsWrong(false);
              }}
            />
          </label>
          <button type="submit" className="zeke-board-labelled">
            Show
          </button>
          {isWrong && <p role="alert">Write a range like A1:C8.</p>}
        </form>
      )}
    </div>
  );
}
