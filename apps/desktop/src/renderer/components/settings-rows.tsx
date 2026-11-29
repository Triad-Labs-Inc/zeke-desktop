import { type ReactNode, useId } from "react";
import { sectionHeadingClass } from "./sidebar.tsx";

/** The rows of a Settings group: a 1px line between each two. */
const rowsClass = "flex flex-col divide-y";

/**
 * A group of Settings rows, under an optional label (such as
 * "Appearance"), which names the group for screen readers too. With
 * `listLabel`, the rows are a list of that name (such as the accounts),
 * and each row is an `li` (`<SettingsRow element="li">`).
 */
export function SettingsGroup({
  label,
  listLabel,
  children,
}: {
  label?: string;
  listLabel?: string;
  children: ReactNode;
}) {
  const labelId = useId();
  return (
    <section aria-labelledby={label === undefined ? undefined : labelId} className="flex flex-col">
      {label === undefined ? null : (
        <h2 id={labelId} className={sectionHeadingClass}>
          {label}
        </h2>
      )}
      {listLabel === undefined ? (
        <div className={rowsClass}>{children}</div>
      ) : (
        <ul aria-label={listLabel} className={rowsClass}>
          {children}
        </ul>
      )}
    </section>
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
