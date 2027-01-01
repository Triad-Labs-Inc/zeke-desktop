import { ChevronLeftIcon, ChevronRightIcon, type LucideIcon } from "lucide-react";
import { type ReactNode, type Ref, useId } from "react";
import { cn } from "../../lib/utils.ts";
import { SettingsCard } from "../settings-rows.tsx";

/** The pieces every page of Settings › Connections is made of. */

export function BackToConnections({ onBack }: { onBack: () => void }) {
  return <BackButton label="Back to Connections" text="Connections" onBack={onBack} />;
}

export function BackButton({
  label,
  text,
  disabled = false,
  onBack,
}: {
  /** Its name, where the text alone doesn't say that it goes back. */
  label?: string;
  text: string;
  disabled?: boolean;
  onBack: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      disabled={disabled}
      onClick={onBack}
      className="flex h-5 max-w-full items-center gap-1 self-start rounded-sm text-detail text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50"
    >
      <ChevronLeftIcon aria-hidden="true" className="size-4 shrink-0" />
      <span className="truncate">{text}</span>
    </button>
  );
}

/** A titled part of a page, which its title names. */
export function ConnectionGroup({
  title,
  aside,
  titleRef,
  className,
  isHeld,
  children,
}: {
  title: string;
  /** Quieter words at the title's other end. */
  aside?: string;
  /** So the title can take the focus from code, when what had it goes. */
  titleRef?: Ref<HTMLHeadingElement>;
  className?: string;
  /** Nothing in it can be changed, while what it says is being saved. */
  isHeld?: boolean;
  children: ReactNode;
}) {
  const titleId = useId();
  return (
    <section aria-labelledby={titleId} className={cn("flex flex-col gap-2", className)}>
      <div className="flex items-baseline justify-between gap-4">
        <h2
          ref={titleRef}
          id={titleId}
          tabIndex={titleRef === undefined ? undefined : -1}
          className="text-sm font-semibold outline-hidden"
        >
          {title}
        </h2>
        {aside === undefined ? null : (
          <span className="text-detail text-muted-foreground">{aside}</span>
        )}
      </div>
      {isHeld === undefined ? (
        children
      ) : (
        <fieldset disabled={isHeld} className="flex min-w-0 flex-col gap-2 disabled:opacity-60">
          {children}
        </fieldset>
      )}
    </section>
  );
}

/** A card of {@link ConnectionRow}s with a line between them. */
export function RowsCard({ className, children }: { className?: string; children: ReactNode }) {
  return <SettingsCard className={cn("gap-0 divide-y py-0", className)}>{children}</SettingsCard>;
}

/** Says how many apps a search finds, for whom can't see it. `null` while nothing is searched for. */
export function FoundCount({ count }: { count: number | null }) {
  return (
    <span role="status" className="sr-only">
      {count === null
        ? ""
        : count === 0
          ? "No apps found"
          : count === 1
            ? "1 app found"
            : `${count} apps found`}
    </span>
  );
}

/** The words of a row: its title over a quieter line. */
export function RowWords({
  title,
  titleId,
  detail,
  detailId,
  wraps = false,
  wrapsTitle = false,
}: {
  title: ReactNode;
  titleId?: string;
  detail?: ReactNode;
  detailId?: string;
  /** For a line that has to be read whole. */
  wraps?: boolean;
  wrapsTitle?: boolean;
}) {
  return (
    <span className="flex min-w-0 flex-1 flex-col">
      <span
        id={titleId}
        className={cn(
          "text-sm font-medium text-foreground",
          wrapsTitle ? "wrap-anywhere" : "truncate",
        )}
      >
        {title}
      </span>
      {detail === undefined ? null : (
        <span
          id={detailId}
          className={cn(
            "text-detail leading-5 text-muted-foreground",
            wraps ? "wrap-anywhere" : "truncate",
          )}
        >
          {detail}
        </span>
      )}
    </span>
  );
}

/** One thing to know, with its icon and what can be done about it. */
export function FactRow({
  icon: Icon,
  iconClass,
  title,
  detail,
  wrapsTitle = false,
  children,
}: {
  icon: LucideIcon;
  iconClass?: string;
  title: ReactNode;
  detail: ReactNode;
  /** For a title that names something of the person's, such as a path. */
  wrapsTitle?: boolean;
  children?: ReactNode;
}) {
  return (
    <div className="flex items-center gap-3 py-3.5">
      <Icon aria-hidden="true" className={cn("size-4 shrink-0 text-muted-foreground", iconClass)} />
      <RowWords title={title} detail={detail} wraps wrapsTitle={wrapsTitle} />
      {children}
    </div>
  );
}

/** A warning without a color of its own: its icon and its words carry it. */
export function QuietNotice(props: Omit<Parameters<typeof FactRow>[0], "iconClass" | "children">) {
  return (
    <div className="rounded-md bg-notice px-4">
      <FactRow {...props} iconClass="text-foreground" />
    </div>
  );
}

/** The row's own words, with a chevron, as the button that shows and hides what is under it. */
export function UnfoldingWords({
  isOpen,
  controls,
  onToggle,
  title,
  titleId,
  detail,
}: {
  isOpen: boolean;
  /** The id of what it shows. */
  controls: string;
  onToggle: () => void;
  title: string;
  titleId?: string;
  detail: string;
}) {
  return (
    <button
      type="button"
      aria-expanded={isOpen}
      aria-controls={isOpen ? controls : undefined}
      onClick={onToggle}
      className="group flex min-w-0 flex-1 items-center gap-3 rounded-sm text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
    >
      <ChevronRightIcon
        aria-hidden="true"
        className={cn(
          "size-4 shrink-0 text-muted-foreground transition-transform group-hover:text-foreground motion-reduce:transition-none",
          isOpen && "rotate-90",
        )}
      />
      <RowWords title={title} {...(titleId === undefined ? {} : { titleId })} detail={detail} />
    </button>
  );
}
