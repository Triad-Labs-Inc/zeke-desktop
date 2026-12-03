import {
  type EmojiPickerListCategoryHeaderProps,
  type EmojiPickerListEmojiProps,
  type EmojiPickerListRowProps,
  EmojiPicker as EmojiPickerPrimitive,
} from "frimousse";
import { SearchIcon } from "lucide-react";
import { type ComponentProps, createContext, type ReactNode, useContext } from "react";
import { cn } from "../../lib/utils.ts";

// An emoji picker in shadcn's shape (its `emoji-picker` is built on the
// same library), over frimousse (MIT): unstyled parts, native emoji drawn
// with the system's font, a list that draws only the rows in view, search
// by name and keywords, and the arrow keys and Enter from the search
// field. Its data comes from `resolveEmojiData` (`lib/emojiData.ts`,
// bundled), never from the network. frimousse sets a few inline styles
// and CSS variables for its layout (`--frimousse-*`), which the Content
// Security Policy allows for styles.

/**
 * How an emoji's face is drawn in the picker's cells, its recent row and
 * its footer: as the character by default. A workspace's custom emoji
 * (`:name:`) are drawn by the provider's function (`active`: hovered or
 * reached by the arrow keys, where an animated one may move).
 */
const EmojiFaceContext = createContext<(emoji: string, active: boolean) => ReactNode>(
  (emoji) => emoji,
);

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
  const face = useContext(EmojiFaceContext);
  return (
    <button
      {...props}
      className={cn(
        "flex size-8 items-center justify-center rounded-sm text-lg data-active:bg-accent",
        className,
      )}
    >
      {face(emoji.emoji, emoji.isActive)}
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

/**
 * A row of emoji outside the list, such as the recently used: each a
 * button named by the emoji's name ("Thumbs up"), drawn like the list's
 * own emoji. `label` names the row.
 */
function EmojiPickerRecent({
  label = "Recently used",
  emojis,
  onPick,
}: {
  label?: string;
  emojis: ReadonlyArray<{ readonly emoji: string; readonly name: string }>;
  onPick: (emoji: string) => void;
}) {
  const face = useContext(EmojiFaceContext);
  return (
    <div data-slot="emoji-picker-recent" className="border-b px-1 pb-1">
      <p
        aria-hidden="true"
        className="px-2 pt-2.5 pb-1.5 text-xs/4 font-medium text-muted-foreground"
      >
        {label}
      </p>
      <div role="group" aria-label={label} className="flex flex-wrap">
        {emojis.map(({ emoji, name }) => (
          <button
            key={emoji}
            type="button"
            aria-label={name}
            title={name}
            className="flex size-8 items-center justify-center rounded-sm text-lg hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
            onClick={() => onPick(emoji)}
          >
            {face(emoji, false)}
          </button>
        ))}
      </div>
    </div>
  );
}

/** The active emoji's name, or a hint, under the list. */
function EmojiPickerFooter({
  className,
  ...props
}: Omit<ComponentProps<"div">, "className"> & { className?: string }) {
  const face = useContext(EmojiFaceContext);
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
              <span className="flex text-lg">{face(emoji.emoji, true)}</span>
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

export {
  EmojiFaceContext,
  EmojiPicker,
  EmojiPickerContent,
  EmojiPickerFooter,
  EmojiPickerRecent,
  EmojiPickerSearch,
};
