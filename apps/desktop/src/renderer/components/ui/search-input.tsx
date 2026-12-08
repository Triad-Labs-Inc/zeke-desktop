import { SearchIcon, XIcon } from "lucide-react";
import { type ComponentProps, useRef } from "react";
import { cn } from "../../lib/utils.ts";
import { Input } from "./input.tsx";

type SearchInputProps = Omit<
  ComponentProps<typeof Input>,
  "type" | "role" | "className" | "aria-label"
> & {
  /** Names the field, and is its placeholder too. */
  label: string;
  /** For the box around the field and its icon, such as its width. */
  className?: string;
  /** When given, shows a clear button while `value` is non-empty and clears on Escape. */
  onClear?: () => void;
};

/**
 * A search field with a magnifier in front: the text field with the
 * search role, not Chromium's search field, which adds a clear button of
 * its own drawn outside our tokens. Settings › Slack's tab rows and
 * Browse channels use it.
 */
function SearchInput({
  ref,
  label,
  className,
  onClear,
  onKeyDown,
  value,
  ...props
}: SearchInputProps) {
  const ownRef = useRef<HTMLInputElement>(null);
  const hasValue = typeof value === "string" ? value !== "" : false;
  const showClear = onClear !== undefined && hasValue;
  const assignRef = (node: HTMLInputElement | null) => {
    ownRef.current = node;
    if (typeof ref === "function") {
      ref(node);
    } else if (ref !== undefined && ref !== null) {
      ref.current = node;
    }
  };
  return (
    <div data-slot="search-input" className={cn("relative", className)}>
      <SearchIcon
        aria-hidden="true"
        className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
      />
      <Input
        ref={assignRef}
        type="text"
        role="searchbox"
        aria-label={label}
        placeholder={label}
        autoComplete="off"
        spellCheck={false}
        {...(value === undefined ? {} : { value })}
        onKeyDown={(event) => {
          onKeyDown?.(event);
          if (!event.defaultPrevented && event.key === "Escape" && showClear) {
            event.preventDefault();
            onClear();
          }
        }}
        className={cn("h-[30px] pl-8", onClear !== undefined && "pr-8")}
        {...props}
      />
      {showClear ? (
        <button
          type="button"
          aria-label="Clear search"
          onClick={() => {
            onClear();
            ownRef.current?.focus();
          }}
          className="absolute top-1/2 right-1.5 flex size-6 -translate-y-1/2 items-center justify-center rounded-[5px] text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
        >
          <XIcon aria-hidden="true" className="size-3.5" />
        </button>
      ) : null}
    </div>
  );
}

export { SearchInput };
