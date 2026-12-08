import { type ComponentProps, type ReactNode, type Ref, useId } from "react";
import { cn } from "../lib/utils.ts";
import { sectionHeadingClass } from "./sidebar.tsx";

/** The rows of a Settings group: a 1px line between each two. */
const rowsClass = "flex flex-col divide-y";

/**
 * A group of Settings rows, under an optional label (such as
 * "Appearance"), which names the group for screen readers too. With
 * `listLabel`, the rows are a list of that name (such as the accounts),
 * and each row is an `li` (`<SettingsRow element="li">`).
 *
 * `headingLevel` makes the label an `h3`, for a group inside a part of a
 * page that has its own `h2` (an account's notifications). With
 * `labelId`, the caller names its one control after the label itself
 * (`aria-labelledby`, such as a radio group): the group is then no
 * labelled region, so the name is announced once, not twice. With
 * `headingRef`, the heading can take focus from code (`tabIndex={-1}`),
 * for when the row that had it goes.
 */
export function SettingsGroup({
  label,
  listLabel,
  headingLevel = 2,
  labelId: givenLabelId,
  headingRef,
  children,
}: {
  label?: string;
  listLabel?: string;
  headingLevel?: 2 | 3;
  labelId?: string;
  headingRef?: Ref<HTMLHeadingElement>;
  children: ReactNode;
}) {
  const ownLabelId = useId();
  const labelId = givenLabelId ?? ownLabelId;
  const Heading = headingLevel === 3 ? "h3" : "h2";
  const Wrapper = givenLabelId === undefined ? "section" : "div";
  return (
    <Wrapper
      aria-labelledby={label === undefined || givenLabelId !== undefined ? undefined : labelId}
      className="flex flex-col"
    >
      {label === undefined ? null : (
        <Heading
          ref={headingRef}
          id={labelId}
          tabIndex={headingRef === undefined ? undefined : -1}
          className={cn(
            sectionHeadingClass,
            "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
          )}
        >
          {label}
        </Heading>
      )}
      {listLabel === undefined ? (
        <div className={rowsClass}>{children}</div>
      ) : (
        <ul aria-label={listLabel} className={rowsClass}>
          {children}
        </ul>
      )}
    </Wrapper>
  );
}

/**
 * One Settings row: its title, with a quieter line under it, on the left,
 * and its control (`children`) on the right. `titleId` lets the control
 * name itself after the title (`aria-labelledby`), and `descriptionId`
 * describe itself with the line under it (`aria-describedby`). A row of
 * a list, such as an account, is an `li`.
 */
export function SettingsRow({
  titleId,
  descriptionId,
  title,
  description,
  element: Element = "div",
  children,
}: {
  titleId?: string;
  descriptionId?: string;
  title: ReactNode;
  description?: ReactNode;
  element?: "div" | "li";
  children?: ReactNode;
}) {
  return (
    <Element className="flex items-center gap-4 py-4">
      <div className="min-w-0 flex-1">
        <p id={titleId} className="truncate text-sm/5 font-medium">
          {title}
        </p>
        {description === undefined ? null : (
          <div id={descriptionId} className="text-[13px]/[18px] text-muted-foreground">
            {description}
          </div>
        )}
      </div>
      {children === undefined ? null : (
        <div className="flex shrink-0 items-center gap-3">{children}</div>
      )}
    </Element>
  );
}

const cardClass = "flex flex-col gap-3 rounded-[10px] border bg-card p-4";

/**
 * Shared 1px hairline card for Settings pages (`rounded-[10px] border bg-card p-4`),
 * never a coloured stripe on one side. Accepts `as: "div" | "section" | "li"`.
 * Use `className="gap-0 divide-y py-0"` when framing divided {@link SettingsRow}s.
 */
export function SettingsCard(
  props:
    | ({ as?: "div" } & ComponentProps<"div">)
    | ({ as: "section" } & ComponentProps<"section">)
    | ({ as: "li" } & ComponentProps<"li">),
) {
  if (props.as === "section") {
    const { as: _as, className, children, ...rest } = props;
    return (
      <section className={cn(cardClass, className)} {...rest}>
        {children}
      </section>
    );
  }
  if (props.as === "li") {
    const { as: _as, className, children, ...rest } = props;
    return (
      <li className={cn(cardClass, className)} {...rest}>
        {children}
      </li>
    );
  }
  const { as: _as, className, children, ...rest } = props;
  return (
    <div className={cn(cardClass, className)} {...rest}>
      {children}
    </div>
  );
}
