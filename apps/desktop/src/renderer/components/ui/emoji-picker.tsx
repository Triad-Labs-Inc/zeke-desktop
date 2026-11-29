import {
  type EmojiPickerListCategoryHeaderProps,
  type EmojiPickerListEmojiProps,
  type EmojiPickerListRowProps,
  EmojiPicker as EmojiPickerPrimitive,
} from "frimousse";
import { SearchIcon } from "lucide-react";
import type { ComponentProps } from "react";
import { cn } from "../../lib/utils.ts";

// An emoji picker in shadcn's shape (its `emoji-picker` is built on the
// same library), over frimousse (MIT): unstyled parts, native emoji drawn
// with the system's font, a list that draws only the rows in view, search
// by name and keywords, and the arrow keys and Enter from the search
// field. Its data comes from `resolveEmojiData` (`lib/emojiData.ts`,
// bundled), never from the network. frimousse sets a few inline styles
// and CSS variables for its layout (`--frimousse-*`), which the Content
// Security Policy allows for styles.

type EmojiPickerProps = Omit<ComponentProps<typeof EmojiPickerPrimitive.Root>, "className"> & {
  className?: string;
};

/** The picker: the search field, then the list. */
function EmojiPicker({ className, ...props }: EmojiPickerProps) {
  return (
    <EmojiPickerPrimitive.Root
      data-slot="emoji-picker"
      className={cn("isolate flex h-full w-fit flex-col overflow-hidden", className)}
      {...props}
    />
  );
}

type EmojiPickerSearchProps = Omit<
  ComponentProps<typeof EmojiPickerPrimitive.Search>,
  "className"
> & {
  className?: string;
};

/** The search field, with a magnifier. Name it with `aria-label`. */
function EmojiPickerSearch({ className, ...props }: EmojiPickerSearchProps) {
  return (
    <div data-slot="emoji-picker-search" className="flex h-9 items-center gap-2 border-b px-3">
      <SearchIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
      <EmojiPickerPrimitive.Search
        className={cn(
          "h-9 w-full bg-transparent text-[13px] outline-hidden placeholder:text-muted-foreground",
          className,
        )}
        {...props}
      />
    </div>
  );
}

function EmojiPickerRow({ children, ...props }: EmojiPickerListRowProps) {
  return (
    <div {...props} className="scroll-my-1 px-1">
      {children}
    </div>
  );
}

/** One emoji: 32 pixels square, on the hover colour while active. */
function EmojiPickerEmoji({ emoji, className, ...props }: EmojiPickerListEmojiProps) {
  return (
    <button
      {...props}
      className={cn(
        "flex size-8 items-center justify-center rounded-[6px] text-lg data-active:bg-accent",
        className,
      )}
    >
      {emoji.emoji}
    </button>
  );
}

function EmojiPickerCategoryHeader({ category, ...props }: EmojiPickerListCategoryHeaderProps) {
  return (
    <div
      {...props}
      className="bg-popover px-3 pt-2.5 pb-1.5 text-xs/4 font-medium text-muted-foreground"
    >
      {category.label}
    </div>
  );
}

type EmojiPickerContentProps = Omit<
  ComponentProps<typeof EmojiPickerPrimitive.Viewport>,
  "className"
> & {
  className?: string;
};

/** The scrolling list, by category, with a line while it loads and when nothing matches. */
function EmojiPickerContent({ className, ...props }: EmojiPickerContentProps) {
  return (
    <EmojiPickerPrimitive.Viewport
      data-slot="emoji-picker-viewport"
      className={cn("relative flex-1 outline-hidden", className)}
      {...props}
    >
      <EmojiPickerPrimitive.Loading className="absolute inset-0 flex items-center justify-center text-[13px] text-muted-foreground">
        Loading…
      </EmojiPickerPrimitive.Loading>
      <EmojiPickerPrimitive.Empty className="absolute inset-0 flex items-center justify-center text-[13px] text-muted-foreground">
        No emoji found.
      </EmojiPickerPrimitive.Empty>
      <EmojiPickerPrimitive.List
        className="pb-1 select-none"
        components={{
          Row: EmojiPickerRow,
          Emoji: EmojiPickerEmoji,
          CategoryHeader: EmojiPickerCategoryHeader,
        }}
      />
    </EmojiPickerPrimitive.Viewport>
  );
}

/** The active emoji's name, or a hint, under the list. */
function EmojiPickerFooter({
  className,
  ...props
}: Omit<ComponentProps<"div">, "className"> & { className?: string }) {
  return (
    <div
      data-slot="emoji-picker-footer"
      className={cn(
        "flex h-9 w-full min-w-0 items-center gap-1.5 border-t px-3 text-[13px]",
        className,
      )}
      {...props}
    >
      <EmojiPickerPrimitive.ActiveEmoji>
        {({ emoji }) =>
          emoji ? (
            <>
              <span className="text-lg">{emoji.emoji}</span>
              <span className="truncate text-muted-foreground">{emoji.label}</span>
            </>
          ) : (
            <span className="text-muted-foreground">Pick an emoji…</span>
          )
        }
      </EmojiPickerPrimitive.ActiveEmoji>
    </div>
  );
}

export { EmojiPicker, EmojiPickerContent, EmojiPickerFooter, EmojiPickerSearch };
