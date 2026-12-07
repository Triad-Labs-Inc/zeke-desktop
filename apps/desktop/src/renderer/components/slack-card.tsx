import { type ComponentProps, type ReactNode, type Ref, useId } from "react";
import { cn } from "../lib/utils.ts";
import { StatusDot } from "./ui/status-dot.tsx";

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

/**
 * Classes for a `Table` framed edge to edge inside
 * `<SlackCard as="div" className="gap-0 overflow-hidden p-0">`: the first
 * and last columns keep the card's 16-pixel inset, and the header row
 * (give it `bg-sidebar/60`) is a little taller.
 */
export const slackCardTableClass =
  "[&_td:first-child]:pl-4 [&_td:last-child]:pr-4 [&_th:first-child]:pl-4 [&_th:last-child]:pr-4 [&_th]:h-9";

const recoveryToneClass = {
  // The danger pill's tint: muted grey reads under 4.5:1 on it in light,
  // so the description takes the foreground colour.
  error: "border-destructive/20 bg-pill-danger",
  warning: "bg-thread-tint",
} as const;

/**
 * Something to put right inside a Slack card, such as a personal Slack
 * login Slack ended or permissions Zeke Sync still needs: a 1px hairline
 * tinted box (never a coloured stripe on one side) with a dot and title,
 * what happened in plain words, its actions, and anything under them
 * (a folded "Have a code?", the wait for the browser). `error` is the
 * danger pill's tint, `warning` the thread tint.
 */
export function SlackRecoveryCard({
  tone,
  title,
  description,
  actions,
  headingRef,
  className,
  children,
  ...rest
}: {
  tone: "error" | "warning";
  title: string;
  description: ReactNode;
  actions?: ReactNode;
  /** The title's heading, for a caller that moves the focus to it. */
  headingRef?: Ref<HTMLHeadingElement>;
  className?: string;
  children?: ReactNode;
} & Omit<ComponentProps<"div">, "title" | "children" | "className">) {
  const titleId = useId();
  return (
    <div
      role="group"
      aria-labelledby={titleId}
      data-recovery={tone}
      // Muted text reads at AA on the light thread tint (styles.css).
      {...(tone === "warning" ? { "data-on-tint": "" } : {})}
      className={cn(
        "flex flex-col gap-3 rounded-[10px] border p-4",
        recoveryToneClass[tone],
        className,
      )}
      {...rest}
    >
      <div className="flex flex-col gap-1">
        <h3
          id={titleId}
          ref={headingRef}
          tabIndex={headingRef === undefined ? undefined : -1}
          className={cn(
            "flex items-center gap-[7px] text-[13px]/[18px] font-medium outline-none",
            tone === "error" ? "text-pill-danger-foreground" : "text-foreground",
          )}
        >
          <StatusDot variant={tone === "error" ? "attention" : "working"} />
          {title}
        </h3>
        <div
          className={cn(
            "text-[13px]/[18px]",
            tone === "error" ? "text-foreground" : "text-muted-foreground",
          )}
        >
          {description}
        </div>
      </div>
      {actions === undefined ? null : (
        <div className="flex flex-wrap items-center gap-2">{actions}</div>
      )}
      {children}
    </div>
  );
}
