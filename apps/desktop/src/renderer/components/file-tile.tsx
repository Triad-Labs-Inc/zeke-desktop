import { cva } from "class-variance-authority";
import { DownloadIcon, FileIcon, FileTextIcon, type LucideIcon } from "lucide-react";
import { type ReactNode, useId } from "react";
import { cardNameLength, fileDetail, middleCut, tileNameLength } from "../lib/fileWords.ts";
import { cn } from "../lib/utils.ts";
import { PlainButton } from "./ui/button.tsx";

/**
 * How a file that is not a picture is named, wherever it shows: a
 * 36-pixel icon tile, its name in 13px medium cut in the middle
 * (`middleCut`, the whole name in its tooltip) and `detail` under it ("PDF
 * · 2.4 MB"), or for a file with a problem, the problem, in the
 * destructive colour. {@link FileTile} (the message box's tray, an unsent
 * message) and {@link FileCard} (a saved message) both draw it, so the
 * icon and the words are one.
 */
function FileFace({
  name,
  detail,
  problem,
  dimmed,
  raised = false,
  nameLength = tileNameLength,
  nameTitle = true,
  detailId,
  icon,
}: {
  name: string;
  detail: ReactNode;
  problem: boolean;
  dimmed: boolean;
  /** The icon in its tile, for a file whose kind is known (a video's film); a page by default. */
  icon?: LucideIcon | undefined;
  /** The icon tile on the surface colour with its border: a card pointed at. */
  raised?: boolean;
  /** How many characters of the name fit before it is cut. */
  nameLength?: number;
  /** Whether the name shows whole on hover; off where a button over it does that. */
  nameTitle?: boolean;
  /** The id of the `detail` line, for a button it describes. */
  detailId?: string;
}) {
  const Icon = problem ? FileIcon : (icon ?? FileTextIcon);
  return (
    <div className={cn("flex min-w-0 flex-1 items-center gap-2.5", dimmed && "opacity-55")}>
      <span
        aria-hidden="true"
        className={cn(
          "flex size-9 shrink-0 items-center justify-center rounded-md border border-transparent [&_svg]:size-[18px]",
          problem ? "bg-destructive/10 text-destructive" : "bg-secondary text-foreground",
          raised &&
            !problem &&
            "group-hover/card:border-border group-hover/card:bg-background group-has-focus-visible/card:border-border group-has-focus-visible/card:bg-background",
        )}
      >
        <Icon />
      </span>
      <span className="flex min-w-0 flex-col">
        <span title={nameTitle ? name : undefined} className="truncate text-detail font-medium">
          {middleCut(name, nameLength)}
        </span>
        <span
          id={detailId}
          className={cn("text-xs", problem ? "text-destructive" : "text-muted-foreground")}
        >
          {detail}
        </span>
      </span>
    </div>
  );
}

/**
 * A tray tile's box ({@link FileTile}). `default`: 228 by 64, every tile
 * the same width, so a problem's sentence longer than a type and a size
 * ("Upload failed. Try again") wraps to a second line, which the height
 * holds under the name. `refused`: a file the box will never send, too
 * large or a program, 245 by 56 as the design draws it, its one short
 * line ("1.4 GB. The most is 1 GB.", "Programs can't be sent.") beside
 * the icon.
 */
const fileTileVariants = cva("relative flex shrink-0 items-center gap-2.5 rounded-lg border px-3", {
  variants: {
    size: {
      default: "h-16 w-[228px]",
      refused: "h-14 w-[245px]",
    },
  },
  defaultVariants: { size: "default" },
});

/**
 * A file named on a tile ({@link FileFace}, {@link fileTileVariants}), or
 * for a file with a problem, the problem, with the destructive outline.
 * `children` go on top (the tray's remove button and progress bar). The
 * tray uses it, and so does an unsent message's row. Presentational: it
 * draws what it is given.
 */
export function FileTile({
  name,
  detail,
  problem = false,
  dimmed = false,
  size = "default",
  children,
}: {
  name: string;
  detail: ReactNode;
  problem?: boolean;
  dimmed?: boolean;
  size?: "default" | "refused";
  children?: ReactNode;
}) {
  return (
    <div className={cn(fileTileVariants({ size }), problem && "border-destructive")}>
      <FileFace name={name} detail={detail} problem={problem} dimmed={dimmed} />
      {children}
    </div>
  );
}

/**
 * Files of a message not saved yet, by name, type and size, as
 * {@link FileTile}s: an unsent message's row and "Messages not sent" show
 * them so. A saved message shows its files with `message-files.tsx`.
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

/**
 * A {@link FileCard}'s box, a 1px hairline border on the card colour (never
 * a coloured stripe): a file with a problem takes the destructive
 * outline; a card that is pressable and has none takes the strong border
 * and the sidebar's paper background (in dark, where that is the card's own
 * colour, the hover one) while pointed at or focused from the keyboard.
 */
const fileCardVariants = cva(
  "group/card relative flex h-14 w-[340px] max-w-full shrink-0 items-center gap-2.5 rounded-lg border bg-card pr-2.5 pl-3",
  {
    variants: {
      look: {
        plain: "",
        problem: "border-destructive",
        pressable:
          "hover:border-border-strong hover:bg-sidebar has-focus-visible:border-border-strong has-focus-visible:bg-sidebar dark:hover:bg-accent dark:has-focus-visible:bg-accent",
      },
    },
    defaultVariants: { look: "plain" },
  },
);

/**
 * A saved message's file that is not a picture, on a 340 by 56 card
 * ({@link FileFace}) with a 1px border. With `onPress`, the whole card is
 * one button named `pressLabel`; pointed at, or holding the keyboard's
 * focus, the card takes the strong border and the sidebar's paper
 * background, and a download icon shows at its right. `trailing` stands
 * in for that icon (Show in Finder), and `footer` lies along its bottom
 * (a download's bar). Without `onPress` (a file no longer available) it
 * offers nothing. The button is described by `detail` (`aria-describedby`):
 * the kind and size, or where a download stands. Presentational: `message-files.tsx` decides what it
 * says.
 */
export function FileCard({
  name,
  detail,
  problem = false,
  dimmed = false,
  pressLabel,
  onPress,
  pressDisabled = false,
  trailing,
  footer,
  icon,
}: {
  name: string;
  detail: ReactNode;
  problem?: boolean;
  dimmed?: boolean;
  /** The icon in its tile ({@link FileFace}). */
  icon?: LucideIcon;
  pressLabel?: string;
  onPress?: () => unknown;
  /** The card's button is there but does nothing now (a download on its way). */
  pressDisabled?: boolean;
  trailing?: ReactNode;
  footer?: ReactNode;
}) {
  const pressable = onPress !== undefined;
  const detailId = useId();
  return (
    <div
      data-file-card=""
      className={fileCardVariants({
        look: problem ? "problem" : pressable ? "pressable" : "plain",
      })}
    >
      {pressable ? (
        // The card's own button lies under its content, so the whole card
        // takes the press and `trailing` stays a button of its own. It
        // takes the pointer, so it shows the whole name on hover.
        <PlainButton
          variant="ghost"
          size="inline"
          aria-label={pressLabel}
          aria-describedby={detailId}
          title={name}
          disabled={pressDisabled}
          onClick={onPress}
          className="absolute inset-0 size-full rounded-lg hover:bg-transparent focus-visible:-outline-offset-2 data-disabled:opacity-100"
        />
      ) : null}
      <div
        className={cn(
          "flex min-w-0 flex-1 items-center gap-2.5",
          // Over the card's button, the press goes through to it.
          pressable && "pointer-events-none",
        )}
      >
        <FileFace
          name={name}
          detail={detail}
          problem={problem}
          dimmed={dimmed}
          raised
          nameLength={cardNameLength}
          nameTitle={!pressable}
          detailId={detailId}
          icon={icon}
        />
      </div>
      {trailing ?? (pressable && !pressDisabled ? <DownloadMark /> : null)}
      {footer}
    </div>
  );
}

/** The download icon at a card's right, shown while it is pointed at or focused. */
export function DownloadMark() {
  return (
    <span
      aria-hidden="true"
      className="pointer-events-none flex size-7 shrink-0 items-center justify-center rounded-md bg-sidebar-accent opacity-0 group-hover/card:opacity-100 group-has-focus-visible/card:opacity-100 [&_svg]:size-4"
    >
      <DownloadIcon />
    </span>
  );
}

/**
 * Download over a picture-like tile (a video's, a PDF's): a small dark
 * button at its top right, on the tiles' scrim colour so it reads over a
 * poster or a page, shown while the tile (a `group/tile`) is hovered or
 * the button has the keyboard's focus.
 */
export function TileDownload({ name, onDownload }: { name: string; onDownload: () => void }) {
  return (
    <PlainButton
      variant="ghost"
      size="icon-sm"
      aria-label={`Download ${name}`}
      title={`Download ${name}`}
      className={cn(
        "absolute top-2 right-2 rounded-md bg-video-scrim text-white opacity-0 hover:bg-video-scrim-hover hover:text-white",
        "group-hover/tile:opacity-100 focus-visible:opacity-100",
      )}
      onClick={onDownload}
    >
      <DownloadIcon />
    </PlainButton>
  );
}
