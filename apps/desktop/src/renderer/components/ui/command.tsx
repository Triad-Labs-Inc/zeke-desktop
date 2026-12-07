import {
  Command as CommandPrimitive,
  CommandEmpty as CommandEmptyPrimitive,
  CommandGroup as CommandGroupPrimitive,
  CommandGroupLabel as CommandGroupLabelPrimitive,
  CommandInput as CommandInputPrimitive,
  CommandItem as CommandItemPrimitive,
  CommandList as CommandListPrimitive,
} from "@ui-sdk/react/command";
import { SearchIcon } from "lucide-react";
import type { ComponentProps } from "react";
import { cn } from "../../lib/utils.ts";

// shadcn's command list over ui-sdk's Command: a search field over an
// always-open list. ui-sdk's parts set their own data-slot (command-input,
// command-list, command-item, ...). The focus stays in the field while
// the arrow keys move the highlight (`data-highlighted`, and the field's
// `aria-activedescendant`); Enter runs the highlighted item, the first
// match by default (`autoHighlight`), and a press runs any. The command's
// `onAction` receives the item's `value`.

type Classed<T> = Omit<T, "className"> & { className?: string };

function Command({ className, ...props }: Classed<ComponentProps<typeof CommandPrimitive>>) {
  return <CommandPrimitive className={cn("flex flex-col gap-3", className)} {...props} />;
}

/** The search field, with a magnifier in front, as `SearchInput` looks. Name it with `aria-label`. */
function CommandInput({
  className,
  ...props
}: Classed<ComponentProps<typeof CommandInputPrimitive>>) {
  return (
    <div className="relative">
      <SearchIcon
        aria-hidden="true"
        className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
      />
      <CommandInputPrimitive
        autoComplete="off"
        spellCheck={false}
        className={cn(
          "h-[30px] w-full min-w-0 rounded-md border border-input bg-transparent pr-3 pl-8 text-sm/5 outline-none placeholder:text-muted-foreground",
          "focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50",
          className,
        )}
        {...props}
      />
    </div>
  );
}

/** The list of items, a listbox. */
function CommandList({
  className,
  ...props
}: Classed<ComponentProps<typeof CommandListPrimitive>>) {
  return <CommandListPrimitive className={cn("flex flex-col gap-0.5", className)} {...props} />;
}

/** One item: 32 high, the accent behind it while it is highlighted. */
function CommandItem({
  className,
  ...props
}: Classed<ComponentProps<typeof CommandItemPrimitive>>) {
  return (
    <CommandItemPrimitive
      className={cn(
        "flex h-8 cursor-default items-center rounded-sm px-2 text-sm/5 outline-hidden select-none",
        "data-highlighted:bg-accent data-highlighted:text-accent-foreground",
        "data-disabled:pointer-events-none data-disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
}

/** Related items under a label (`CommandGroupLabel`), a group; hidden while filtering empties it. */
function CommandGroup({
  className,
  ...props
}: Classed<ComponentProps<typeof CommandGroupPrimitive>>) {
  return <CommandGroupPrimitive className={cn("flex flex-col gap-0.5", className)} {...props} />;
}

/** A group's name: small, quiet text over its items. */
function CommandGroupLabel({
  className,
  ...props
}: Classed<ComponentProps<typeof CommandGroupLabelPrimitive>>) {
  return (
    <CommandGroupLabelPrimitive
      className={cn("px-2 pt-2 pb-1 text-xs/4 font-medium text-muted-foreground", className)}
      {...props}
    />
  );
}

/** Shown while nothing matches, and announced then. Outside the list. */
function CommandEmpty({
  className,
  ...props
}: Classed<ComponentProps<typeof CommandEmptyPrimitive>>) {
  return (
    <CommandEmptyPrimitive
      className={cn("px-2 py-1.5 text-[13px]/4 text-muted-foreground", className)}
      {...props}
    />
  );
}

export {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandGroupLabel,
  CommandInput,
  CommandItem,
  CommandList,
};
