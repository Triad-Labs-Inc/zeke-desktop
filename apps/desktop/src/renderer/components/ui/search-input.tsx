import { SearchIcon } from "lucide-react";
import type { ComponentProps } from "react";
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
};

/**
 * A search field with a magnifier in front: the text field with the
 * search role, not Chromium's search field, which adds a clear button of
 * its own drawn outside our tokens. Settings › Slack's tab rows use it.
 */
function SearchInput({ label, className, ...props }: SearchInputProps) {
  return (
    <div data-slot="search-input" className={cn("relative", className)}>
      <SearchIcon
        aria-hidden="true"
        className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
      />
      <Input
        type="text"
        role="searchbox"
        aria-label={label}
        placeholder={label}
        autoComplete="off"
        spellCheck={false}
        className="h-[30px] pl-8"
        {...props}
      />
    </div>
  );
}

export { SearchInput };
