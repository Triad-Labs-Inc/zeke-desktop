import type { ComponentProps, ReactNode } from "react";
import { cn } from "../lib/utils.ts";

const cardClass = "flex flex-col gap-3 rounded-[10px] border bg-card p-4";

/**
 * Shared Settings › Slack card primitives: a 1px hairline all round
 * (`rounded-[10px] border bg-card p-4`), never a coloured stripe on one
 * side, plus the responsive 2-column grid that lets a lone or trailing odd
 * card span both columns and hides completely when empty.
 */
export function SlackCard(
  props: ({ as?: "section" } & ComponentProps<"section">) | ({ as: "div" } & ComponentProps<"div">),
) {
  if (props.as === "div") {
    const { as: _as, className, children, ...rest } = props;
    return (
      <div className={cn(cardClass, className)} {...rest}>
        {children}
      </div>
    );
  }
  const { as: _as, className, children, ...rest } = props;
  return (
    <section className={cn(cardClass, className)} {...rest}>
      {children}
    </section>
  );
}

/**
 * Two-column grid of {@link SlackCard}s: pairs cards side by side once the
 * settings column itself has room (`@[640px]`), spans a lone or trailing odd
 * card across both columns, and collapses away when empty.
 */
export function SlackCardGrid({ children }: { children: ReactNode }) {
  return (
    <div className="@container [&:has(>div:empty)]:hidden">
      <div className="grid grid-cols-1 gap-3 @[640px]:grid-cols-2 @[640px]:[&>:last-child:nth-child(odd)]:col-span-2">
        {children}
      </div>
    </div>
  );
}

/** Consistent 36×36 bordered icon tile inside a {@link SlackCardHeader}. */
export function SlackCardIconTile({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "flex size-9 shrink-0 items-center justify-center rounded-lg border bg-background",
        className,
      )}
    >
      {children}
    </div>
  );
}

/**
 * Standard top row of a {@link SlackCard}: optional leading icon/avatar,
 * title/description body, and trailing status pill, switch, or button.
 */
export function SlackCardHeader({
  leading,
  trailing,
  className,
  children,
}: {
  leading?: ReactNode;
  trailing?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={cn("flex items-start gap-3", className)}>
      {leading}
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">{children}</div>
      {trailing}
    </div>
  );
}
