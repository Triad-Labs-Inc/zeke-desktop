import { spaceLetter } from "@zeke/shared/spaceLetter";
import { ShapesIcon } from "lucide-react";
import { cn } from "../lib/utils.ts";

type TileSize = "line" | "row" | "card" | "home";

const tileSizes: Record<TileSize, { readonly tile: string; readonly icon: string }> = {
  line: { tile: "size-4 rounded-[5px] text-[9px] font-bold", icon: "size-2.5" },
  row: { tile: "size-[18px] rounded-[5px] text-[10px] font-bold", icon: "size-3" },
  card: { tile: "size-7 rounded-[7px] text-detail font-semibold", icon: "size-4" },
  home: { tile: "size-[52px] rounded-lg text-xl font-semibold", icon: "size-[26px]" },
};

/**
 * One Space: its letter in a quietly outlined square, where a person is a
 * filled circle. 16 in a line of small text (`"line"`), 18 in a row
 * (`"row"`), 28 on its card (`"card"`), 52 over its home (`"home"`). Without a letter it shows the
 * shapes that stand for Spaces in general (lucide's `ShapesIcon`). It is
 * decoration: the Space's name is always written beside it.
 */
export function SpaceTile({
  name,
  size = "row",
  className,
}: {
  /** Empty while the Space's name is not known. */
  name: string;
  size?: TileSize;
  className?: string | undefined;
}) {
  const { tile, icon } = tileSizes[size];
  return (
    <span
      aria-hidden="true"
      data-slot="space-tile"
      className={cn(
        "flex shrink-0 items-center justify-center overflow-hidden border-[1.5px] border-control-border leading-none text-muted-foreground select-none",
        tile,
        className,
      )}
    >
      {spaceLetter(name) ?? <ShapesIcon className={icon} />}
    </span>
  );
}
