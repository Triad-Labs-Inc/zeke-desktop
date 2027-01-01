import { Fragment } from "react";
import type { FullAccessReach } from "../../lib/fullAccessApps.ts";

/**
 * "Linear, Notion and Sentry", with the rest counted from the fourth on. Each name stands alone:
 * one written from right to left would else change the order of those beside it.
 */
function Names({ names }: { readonly names: ReadonlyArray<string> }) {
  const shown = names.length > 3 ? names.slice(0, 2) : names;
  const more = names.length - shown.length;
  return (
    <>
      {shown.map((name, index) => (
        <Fragment key={name}>
          {index === 0 ? null : index === names.length - 1 ? " and " : ", "}
          <bdi>{name}</bdi>
        </Fragment>
      ))}
      {more === 0 ? null : ` and ${more} more`}
    </>
  );
}

/** What agents could do without asking, once Full access covers the apps. */
export function FullAccessReachWords({
  reach: { names, deletes, unknownNames },
}: {
  readonly reach: FullAccessReach;
}) {
  return (
    <>
      Agents could then {deletes ? "create, change and delete" : "create and change"} things in{" "}
      {names.length === 0 ? "your apps" : <Names names={names} />} without asking.{" "}
      {deletes || unknownNames.length === 0 ? null : (
        <>
          Zeke can’t tell which tools of <Names names={unknownNames} /> delete things, so agents may
          delete there too.{" "}
        </>
      )}
      What you blocked stays blocked.
    </>
  );
}
