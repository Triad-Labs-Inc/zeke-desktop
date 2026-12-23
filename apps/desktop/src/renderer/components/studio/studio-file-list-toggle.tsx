import { useState } from "react";
import { Button } from "../ui/button.tsx";

const collapsedFileCount = 6;

/** The first few of a conversation's files, until the person asks for the rest. */
export const useCollapsedFiles = <T,>(files: ReadonlyArray<T>, onExpand: () => void) => {
  const [expanded, setExpanded] = useState(false);
  return {
    shown: expanded ? files : files.slice(0, collapsedFileCount),
    hiddenCount: Math.max(0, files.length - collapsedFileCount),
    expanded,
    toggle: () => {
      if (!expanded) {
        onExpand();
      }
      setExpanded(!expanded);
    },
  };
};

export function StudioFileListToggle({
  hiddenCount,
  expanded,
  onToggle,
}: {
  readonly hiddenCount: number;
  readonly expanded: boolean;
  readonly onToggle: () => void;
}) {
  if (hiddenCount === 0) {
    return null;
  }
  return (
    <Button
      type="button"
      variant="ghost"
      size="md"
      aria-expanded={expanded}
      onClick={onToggle}
      className="h-6 self-start px-2 text-[12px]/4 text-muted-foreground hover:text-foreground"
    >
      {expanded
        ? "Show fewer files"
        : `Show ${hiddenCount} more ${hiddenCount === 1 ? "file" : "files"}`}
    </Button>
  );
}
