import { FileIcon, FileTextIcon } from "lucide-react";
import type { ReactNode } from "react";
import { fileDetail, middleCut } from "../lib/fileWords.ts";
import { cn } from "../lib/utils.ts";

/**
 * A file named on a 228 by 64 tile: a 36-pixel icon, its name cut in the
 * middle (`middleCut`, the whole name in its tooltip) and `detail` under
 * it ("PDF · 2.4 MB"), or for a file with a problem, the problem, in the
 * destructive colour with its outline, on two lines when it needs them. `children` go on top (the tray's
 * remove button and progress bar). The tray uses it, and so does an
 * unsent message's row. Presentational: it draws what it is given.
 */
export function FileTile({
  name,
  detail,
  problem = false,
  dimmed = false,
  children,
}: {
  name: string;
  detail: ReactNode;
  problem?: boolean;
  dimmed?: boolean;
  children?: ReactNode;
}) {
  const Icon = problem ? FileIcon : FileTextIcon;
  return (
    <div
      className={cn(
        // Every tile is 228 wide: a problem's sentence, longer than a type
        // and a size ("312 MB. The most is 100 MB."), wraps to a second
        // line, which the 64-pixel height holds under the name.
        "relative flex h-16 w-[228px] shrink-0 items-center gap-2.5 rounded-lg border px-3",
        problem && "border-destructive",
      )}
    >
      <div className={cn("flex min-w-0 flex-1 items-center gap-2.5", dimmed && "opacity-55")}>
        <span
          aria-hidden="true"
          className={cn(
            "flex size-9 shrink-0 items-center justify-center rounded-md [&_svg]:size-[18px]",
            problem ? "bg-destructive/10 text-destructive" : "bg-secondary text-foreground",
          )}
        >
          <Icon />
        </span>
        <span className="flex min-w-0 flex-col">
          <span title={name} className="truncate text-[13px]/[18px] font-medium">
            {middleCut(name)}
          </span>
          <span className={cn("text-xs/4", problem ? "text-destructive" : "text-muted-foreground")}>
            {detail}
          </span>
        </span>
      </div>
      {children}
    </div>
  );
}

/**
 * Files of a message not saved yet, by name, type and size, as
 * {@link FileTile}s: an unsent message's row and "Messages not sent" show
 * them so. How a saved message shows its files is drawn elsewhere.
 */
export function FileTileList({
  files,
}: {
  files: ReadonlyArray<{ readonly id: string; readonly name: string; readonly size: number }>;
}) {
  if (files.length === 0) {
    return null;
  }
  return (
    <ul aria-label="Files" className="flex flex-wrap gap-2.5 pt-1.5">
      {files.map((file) => (
        <li key={file.id}>
          <FileTile name={file.name} detail={fileDetail(file.name, file.size)} />
        </li>
      ))}
    </ul>
  );
}
