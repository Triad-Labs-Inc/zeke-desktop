import type { StudioDocumentKind } from "@zeke/shared";
import { DownloadIcon } from "lucide-react";
import {
  type DownloadChoice,
  downloadChoicesOf,
  type DownloadFormatOf,
} from "../../downloadFormats.ts";
import { Button } from "./ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";

/**
 * The formats a Zeke file downloads in, the same words in the same order
 * wherever the file is: a page's ⋯, a file's row, its preview. Never its
 * own JSON (`downloadFormats.ts`).
 */

export interface DownloadProps<Kind extends StudioDocumentKind> {
  readonly kind: Kind;
  readonly disabled?: boolean;
  readonly onDownload: (format: DownloadFormatOf<Kind>) => void;
}

/** The "Download" group of a menu. */
export function DownloadItems<Kind extends StudioDocumentKind>({
  kind,
  disabled = false,
  onDownload,
}: DownloadProps<Kind>) {
  const choices: ReadonlyArray<DownloadChoice & { readonly format: DownloadFormatOf<Kind> }> =
    downloadChoicesOf[kind];
  return (
    <DropdownMenuGroup>
      <DropdownMenuLabel>Download</DropdownMenuLabel>
      {choices.map(({ format, name, note }) => (
        <DropdownMenuItem
          key={format}
          label={name}
          description={note}
          disabled={disabled}
          onSelect={() => onDownload(format)}
        >
          {name}
          <DropdownMenuShortcut>.{format}</DropdownMenuShortcut>
        </DropdownMenuItem>
      ))}
    </DropdownMenuGroup>
  );
}

/** A Download button that opens the same choices, where there is no menu to put them in. */
export function DownloadButton<Kind extends StudioDocumentKind>({
  variant = "ghost",
  size = "sm",
  foldsWords = false,
  ...props
}: DownloadProps<Kind> & {
  readonly variant?: "ghost" | "outline";
  readonly size?: "sm" | "default";
  /** In a narrow file header it shows its icon alone. */
  readonly foldsWords?: boolean;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            variant={variant}
            size={size}
            disabled={props.disabled === true}
            aria-label="Download"
            className="gap-1"
          />
        }
      >
        <DownloadIcon aria-hidden="true" />
        <span className={foldsWords ? "@max-[34rem]/file-header:hidden" : undefined}>Download</span>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-60 text-left">
        <DownloadItems {...props} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
