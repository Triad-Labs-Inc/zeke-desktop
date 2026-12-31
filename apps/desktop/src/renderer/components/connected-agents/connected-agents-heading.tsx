import type { ReactNode, RefObject } from "react";
import { settingsSectionOf } from "../../lib/settingsSections.ts";

/** The section's title, with its button on the right; the same while the rest loads. */
export function ConnectedAgentsHeading({
  accountEmail,
  titleId,
  title,
  children,
}: {
  accountEmail: string | null;
  titleId: string;
  title: RefObject<HTMLHeadingElement | null>;
  children?: ReactNode;
}) {
  const { label, description } = settingsSectionOf("connected-agents");
  return (
    <div className="flex items-center justify-between gap-4">
      <div className="flex min-w-0 flex-col gap-1">
        <h1
          ref={title}
          id={titleId}
          tabIndex={-1}
          className="font-display text-2xl font-bold outline-hidden"
        >
          {label}
        </h1>
        <p className="wrap-anywhere text-muted-foreground">
          {accountEmail === null ? description : `Agents outside Zeke that act as ${accountEmail}.`}
        </p>
      </div>
      {children}
    </div>
  );
}
