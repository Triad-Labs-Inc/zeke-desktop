import type { BoardEditorHandle, BoardPart } from "@zeke/board-editor";
import { type ReactNode, type RefObject, useEffect, useId, useRef, useState } from "react";
import { boardNotExported } from "../../whiteboardIpc.ts";
import { type BoardExportFormat, type BoardExportSource, exportBoard } from "../lib/boardExport.ts";
import { Notice } from "./notice.tsx";
import { Button } from "./ui/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog.tsx";
import { Progress } from "./ui/progress.tsx";
import { RadioGroup, RadioGroupItem } from "./ui/radio-group.tsx";

type Which = "whole" | "selection";

const steps = { cards: "Loading cards…", drawing: "Drawing…", saving: "Saving…" } as const;

const number = (value: number) => value.toLocaleString("en");

/** How large the picture will be, and that it is smaller than the board when it is. */
const sizeLine = ({ width, height, isReduced }: BoardPart) =>
  `${number(width)} × ${number(height)} pixels.${
    isReduced
      ? " This board is too large for full detail: a picture has at most 8,000 pixels on its longer side, and 32 million in all."
      : ""
  }`;

const cardsLine = (count: number) =>
  `${count === 1 ? "1 card is" : `${number(count)} cards are`} drawn as you see ${
    count === 1 ? "it" : "them"
  }. Whoever gets this file can read what is on ${
    count === 1 ? "it" : "them"
  }, even if they can’t open the original in Zeke.`;

/** Saving a whiteboard, or what is selected on it, as a picture or a one-page PDF. */
export function WhiteboardExportDialog({
  isOpen,
  onClose,
  ...rest
}: Parameters<typeof ExportForm>[0] & { isOpen: boolean }) {
  return (
    <Dialog
      open={isOpen}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      {isOpen ? <ExportForm {...rest} onClose={onClose} /> : null}
    </Dialog>
  );
}

function ExportForm({
  zeke = window.zeke,
  place,
  board,
  cards,
  title,
  onClose,
  onSaved,
}: {
  /** What reads the board's pictures and saves the export; the app's own unless given. */
  zeke?: BoardExportSource["zeke"];
  place: { readonly accountId: string; readonly workspaceId: string; readonly docId: string };
  board: RefObject<BoardEditorHandle | null>;
  cards: BoardExportSource["cards"];
  title: string;
  onClose: () => void;
  onSaved: (fileName: string) => void;
}) {
  // As the board is when the dialog opens; others may go on changing it.
  const [parts] = useState(() => ({
    whole: board.current?.partToExport("whole") ?? null,
    selection: board.current?.partToExport("selection") ?? null,
  }));
  const [which, setWhich] = useState<Which>("whole");
  const [format, setFormat] = useState<BoardExportFormat>("png");
  const [working, setWorking] = useState<{
    readonly step: keyof typeof steps;
    readonly share: number;
  } | null>(null);
  const [missing, setMissing] = useState(0);
  const [problem, setProblem] = useState<string | null>(null);
  const running = useRef<AbortController | null>(null);
  useEffect(() => () => running.current?.abort(), []);
  const part = parts[which];

  const run = async () => {
    const editor = board.current;
    if (part === null || editor === null) return;
    const stop = new AbortController();
    running.current = stop;
    setProblem(null);
    setWorking({ step: "drawing", share: 0 });
    try {
      const outcome = await exportBoard({
        zeke,
        place,
        board: editor,
        cards,
        part,
        title,
        format,
        allowsMissing: missing > 0,
        signal: stop.signal,
        onProgress: (step, share) => {
          if (!stop.signal.aborted) setWorking({ step, share });
        },
      });
      if (stop.signal.aborted) return;
      setWorking(null);
      if (outcome.status === "missing") setMissing(outcome.count);
      else if (outcome.status === "error") setProblem(outcome.message);
      else {
        if (outcome.status === "saved") onSaved(outcome.fileName);
        onClose();
      }
    } catch {
      // Neither the board nor what a card holds goes into a log.
      if (stop.signal.aborted) return;
      setWorking(null);
      setProblem(boardNotExported);
    }
  };

  const isBusy = working !== null;
  return (
    <DialogContent className="sm:max-w-[440px]">
      <DialogHeader>
        <DialogTitle>Export whiteboard</DialogTitle>
        <DialogDescription>
          {part === null ? "There is nothing on this board yet." : sizeLine(part)}
        </DialogDescription>
      </DialogHeader>
      {parts.selection === null ? null : (
        <Choice
          name="What to export"
          value={which}
          disabled={isBusy}
          onChange={(next: Which) => {
            setWhich(next);
            setMissing(0);
          }}
          options={[
            ["whole", "The whole board"],
            ["selection", "Only what is selected"],
          ]}
        />
      )}
      <Choice
        name="Format"
        value={format}
        disabled={isBusy}
        onChange={(next: BoardExportFormat) => setFormat(next)}
        options={[
          ["png", "PNG picture"],
          ["pdf", "PDF, on one page"],
        ]}
      />
      {part === null || part.cards.length === 0 ? null : (
        <p className="text-[13px]/[19px] text-muted-foreground">{cardsLine(part.cards.length)}</p>
      )}
      {missing === 0 || isBusy ? null : (
        <p role="alert" className="text-[13px]/[19px] text-foreground">
          {missing === 1 ? "1 card" : `${number(missing)} cards`} couldn’t be loaded, and will say
          so in the picture.
        </p>
      )}
      <Notice text={problem} />
      {working === null ? null : (
        <div className="grid gap-1.5" role="status">
          <span className="text-[13px]/[18px] text-muted-foreground">{steps[working.step]}</span>
          <Progress
            aria-label="Exporting"
            tone="meter"
            value={working.step === "saving" ? null : Math.round(working.share * 100)}
          />
        </div>
      )}
      <DialogFooter>
        <Button variant="outline" onClick={onClose}>
          Cancel
        </Button>
        <Button disabled={part === null || isBusy} onClick={() => void run()}>
          {missing > 0 ? "Export anyway" : "Export"}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}

function Choice<Value extends string>({
  name,
  value,
  options,
  disabled,
  onChange,
}: {
  name: string;
  value: Value;
  options: ReadonlyArray<readonly [value: Value, label: ReactNode]>;
  disabled: boolean;
  onChange: (value: Value) => void;
}) {
  const id = useId();
  return (
    <div className="grid gap-2">
      <span id={id} className="text-[13px]/[18px] font-medium">
        {name}
      </span>
      <RadioGroup
        aria-labelledby={id}
        value={value}
        disabled={disabled}
        onValueChange={(next) => {
          const chosen = options.find(([each]) => each === next);
          if (chosen !== undefined) onChange(chosen[0]);
        }}
      >
        {options.map(([each, label]) => (
          <label key={each} className="flex items-center gap-2.5 text-sm/5">
            <RadioGroupItem value={each} />
            {label}
          </label>
        ))}
      </RadioGroup>
    </div>
  );
}
