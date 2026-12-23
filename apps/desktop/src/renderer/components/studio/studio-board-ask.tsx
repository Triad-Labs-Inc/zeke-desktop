import type { BoardSelected } from "@zeke/board-editor";
import type { RunTarget } from "@zeke/shared";
import {
  type StudioBoardJob,
  type StudioBoardJobId,
  studioBoardJobs,
  studioBoardJobWords,
  studioBoardTurnInto,
} from "@zeke/shared/studioBoardJobs";
import { studioBoardItemWords } from "@zeke/shared/studioBoardRuns";
import { ArrowUpIcon, ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { type CSSProperties, type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { studioProviderLabels } from "../../lib/studioModels.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { useStudioBoardAsk } from "../../lib/useStudioBoardAsk.ts";
import { Button } from "../ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu.tsx";
import { StudioProviderIcon } from "./studio-provider-icons.tsx";
import { StudioProviderSetupCard } from "./studio-provider-setup.tsx";

/**
 * What an agent should do with the open whiteboard: words of the person's
 * own, or one of the common jobs. It stays open beside the board, so what is
 * selected can still change, and closes once the question is on its way.
 */

export interface StudioBoardQuestion {
  readonly words: string;
  readonly job: StudioBoardJobId | null;
  readonly target: RunTarget;
  /** The chat it goes to; `null` for a new one. */
  readonly chatId: string | null;
}

/** An entry that opens another list, beside those that ask at once. */
const turnInto = { id: "turn", name: "Turn it into…", hint: "Slides, a sheet or a page" } as const;
type Choice = StudioBoardJob | typeof turnInto;

const maxWords = 20_000;

const askingAbout = ({ ids, counts }: BoardSelected, isEmpty: boolean): string => {
  if (isEmpty) return "What should an agent put on this board?";
  if (ids.length === 0) return "What should happen with this board?";
  return `What should happen with ${ids.length === 1 ? "this" : "these"} ${studioBoardItemWords(counts).replace(/^1 /, "")}?`;
};

export function StudioBoardAskBox({
  selected,
  isEmpty,
  style,
  onAsk,
  onClose,
}: {
  readonly selected: BoardSelected;
  readonly isEmpty: boolean;
  readonly style: CSSProperties;
  /** Asks it; answers why not, or `null` once it is on its way. */
  readonly onAsk: (question: StudioBoardQuestion) => Promise<string | null>;
  readonly onClose: () => void;
}) {
  const { choices, chosen, choose, canWait, waits, setWaits, chatId, target, usual } =
    useStudioBoardAsk();
  const capabilities = useStudioStore((s) => s.capabilities);
  const triggerProviderAction = useStudioStore((s) => s.actions.triggerProviderAction);
  const [words, setWords] = useState("");
  const [isTurning, setIsTurning] = useState(false);
  /** The entry the arrow keys are on; none while the person types words of their own. */
  const [active, setActive] = useState<number | null>(0);
  const [isAsking, setIsAsking] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const box = useRef<HTMLElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const isComposing = useRef(false);
  /** Apart from `isAsking`, which a second click or Enter may come before. */
  const isSending = useRef(false);
  const listId = useId();
  const canAsk = chosen !== null && target !== null;
  useEffect(() => (canAsk ? field : box).current?.focus(), [canAsk]);

  const list: ReadonlyArray<Choice> = isEmpty
    ? []
    : isTurning
      ? studioBoardTurnInto
      : [...studioBoardJobs, turnInto];
  const question = askingAbout(selected, isEmpty);

  const goBack = () => {
    setIsTurning(false);
    setActive(studioBoardJobs.length);
    field.current?.focus();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented || isComposing.current) return;
    event.preventDefault();
    event.stopPropagation();
    if (isTurning) goBack();
    else onClose();
  };

  if (chosen === null || target === null) {
    return (
      <section
        ref={box}
        role="dialog"
        aria-label="Ask an agent"
        tabIndex={-1}
        style={style}
        className={`${boxStyle} outline-none`}
        onKeyDown={onKeyDown}
      >
        <div className="flex flex-col gap-2 p-3">
          <p className="px-1 text-[13px]/5 text-muted-foreground">
            Set up an agent on this Mac to ask for work here.
          </p>
          <StudioProviderSetupCard
            compact
            provider={usual}
            capability={capabilities.find(({ provider }) => provider === usual)}
            onAction={triggerProviderAction}
          />
          <Button type="button" variant="ghost" size="md" className="self-end" onClick={onClose}>
            Close
          </Button>
        </div>
      </section>
    );
  }

  const ask = async (job: StudioBoardJobId | null) => {
    const typed = words.trim();
    if (isSending.current || (typed === "" && job === null)) return;
    isSending.current = true;
    setIsAsking(true);
    setProblem(null);
    const asked = typed === "" && job !== null ? studioBoardJobWords[job] : typed;
    const left = await onAsk({ words: asked, job, target, chatId });
    // Once it is on its way the box is gone.
    if (left === null) return;
    isSending.current = false;
    setIsAsking(false);
    setProblem(left);
  };
  const pick = (choice: Choice) => {
    if (choice.id !== "turn") {
      void ask(choice.id);
      return;
    }
    setIsTurning(true);
    setActive(0);
    field.current?.focus();
  };
  const onFieldKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isComposing.current || event.nativeEvent.isComposing) return;
    const isOneLine = !words.includes("\n");
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (step !== 0 && isOneLine && list.length > 0) {
      event.preventDefault();
      const from = active ?? (step === 1 ? -1 : 0);
      setActive((from + step + list.length) % list.length);
      return;
    }
    if (event.key !== "Enter" || event.shiftKey || event.altKey) return;
    event.preventDefault();
    const choice = active === null ? undefined : list[active];
    if (choice === undefined) void ask(null);
    else pick(choice);
  };

  const activeId = active === null || list.length === 0 ? undefined : `${listId}-${active}`;
  return (
    <section
      role="dialog"
      aria-label="Ask an agent"
      data-testid="studio-board-ask"
      style={style}
      className={boxStyle}
      onKeyDown={onKeyDown}
    >
      <div className="flex shrink-0 flex-col gap-3 border-b border-border px-[18px] pt-4 pb-4">
        <textarea
          ref={field}
          role="combobox"
          aria-label={question}
          aria-controls={listId}
          aria-expanded={list.length > 0}
          aria-autocomplete="none"
          aria-activedescendant={activeId}
          rows={1}
          value={words}
          maxLength={maxWords}
          placeholder={question}
          readOnly={isAsking}
          onChange={(event) => {
            setWords(event.target.value);
            setActive(event.target.value.trim() === "" ? 0 : null);
          }}
          onCompositionStart={() => {
            isComposing.current = true;
          }}
          onCompositionEnd={() => {
            isComposing.current = false;
          }}
          onKeyDown={onFieldKey}
          className="field-sizing-content max-h-40 w-full resize-none bg-transparent text-[16px]/6 text-foreground outline-none placeholder:text-muted-foreground"
        />
        <div className="flex items-center justify-between gap-2">
          <div className="-ml-2 flex min-w-0 flex-wrap items-center gap-1">
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="md"
                    aria-label={`Agent: ${studioProviderLabels[chosen.provider]}`}
                    className="min-w-0 gap-1.5 px-2 text-[14px]/5"
                  />
                }
              >
                <StudioProviderIcon provider={chosen.provider} />
                <span className="truncate">{studioProviderLabels[chosen.provider]}</span>
                <ChevronDownIcon aria-hidden="true" className="text-muted-foreground" />
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="start"
                className="min-w-60"
                finalFocus={() => field.current}
              >
                <DropdownMenuRadioGroup
                  value={chosen.provider}
                  onValueChange={(value) => {
                    const next = choices.find(({ provider }) => provider === value);
                    if (next !== undefined) choose(next.provider);
                  }}
                >
                  {choices.map(({ provider, modelLabel }) => (
                    <DropdownMenuRadioItem key={provider} value={provider} closeOnSelect>
                      {studioProviderLabels[provider]}
                      <span className="ml-1.5 text-muted-foreground">{modelLabel}</span>
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
            {canWait ? (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      type="button"
                      variant="ghost"
                      size="md"
                      aria-label={`When: ${waits ? "next in this chat" : "now, in a new chat"}`}
                      className="gap-1.5 px-2 text-[14px]/5 text-muted-foreground"
                    />
                  }
                >
                  {waits ? "Next in this chat" : "Now, in a new chat"}
                  <ChevronDownIcon aria-hidden="true" />
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="start"
                  className="min-w-60"
                  finalFocus={() => field.current}
                >
                  <DropdownMenuRadioGroup
                    value={waits ? "wait" : "now"}
                    onValueChange={(value) => setWaits(value === "wait")}
                  >
                    <DropdownMenuRadioItem value="now" closeOnSelect>
                      Now, in a new chat
                    </DropdownMenuRadioItem>
                    <DropdownMenuRadioItem value="wait" closeOnSelect>
                      Next in this chat
                    </DropdownMenuRadioItem>
                  </DropdownMenuRadioGroup>
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
          </div>
          <Button
            type="button"
            size="icon"
            aria-label="Ask"
            disabled={isAsking || words.trim() === ""}
            onClick={() => void ask(null)}
            className="shrink-0 rounded-full"
          >
            <ArrowUpIcon aria-hidden="true" />
          </Button>
        </div>
        {problem === null ? null : (
          <p role="alert" className="text-[13px]/5 wrap-anywhere text-destructive">
            {problem}
          </p>
        )}
      </div>
      {isTurning ? (
        <button
          type="button"
          onClick={goBack}
          className="mx-2 mt-2 flex shrink-0 items-center gap-1 rounded-lg px-2 py-1.5 text-left text-[13px]/5 text-muted-foreground outline-none hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
        >
          <ChevronLeftIcon aria-hidden="true" className="size-4" />
          Turn it into…
        </button>
      ) : null}
      {list.length === 0 ? null : (
        <div
          id={listId}
          role="listbox"
          aria-label={isTurning ? "Turn it into" : "Common jobs"}
          className="min-h-0 overflow-y-auto p-2"
        >
          {list.map((choice, index) => (
            <div
              key={choice.id}
              id={`${listId}-${index}`}
              role="option"
              aria-selected={active === index}
              aria-disabled={isAsking}
              // The words keep the focus, and with it the keys.
              onMouseDown={(event) => event.preventDefault()}
              onMouseMove={() => setActive(index)}
              onClick={() => pick(choice)}
              className={`flex cursor-default items-center gap-2 rounded-lg px-2.5 py-2 ${
                active === index ? "bg-accent" : ""
              }`}
            >
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="text-[14px]/5 font-medium text-foreground">{choice.name}</span>
                <span className="text-[13px]/5 text-muted-foreground">{choice.hint}</span>
              </span>
              {choice.id === "turn" ? (
                <ChevronRightIcon
                  aria-hidden="true"
                  className="size-4 shrink-0 text-muted-foreground"
                />
              ) : null}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

const boxStyle =
  "absolute z-20 flex w-[420px] max-w-[calc(100%-24px)] flex-col overflow-hidden rounded-2xl border border-border bg-popover text-popover-foreground shadow-lg";
