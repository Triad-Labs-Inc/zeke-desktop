import type { ConnectionAccessRule } from "@zeke/shared/connectionRules";
import { memo, useEffect, useRef, useState } from "react";
import type { ConnectionToolEncoded } from "../../../connectionsIpc.ts";
import { withHiddenShown } from "../../lib/shownText.ts";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import { AccessPicker } from "./access-picker.tsx";
import { RowWords } from "./connection-parts.tsx";

/**
 * Tools with a rule each: the first few, then all of them once asked for.
 * There can be 500, so what is off screen is not laid out, and a row draws
 * again only when something it shows is another.
 */
export function ToolList({
  id,
  tools,
  first,
  ruleOf,
  onChoose,
  isNested = false,
}: {
  id?: string;
  tools: ReadonlyArray<ConnectionToolEncoded>;
  /** How many show before "Show more". */
  first: number;
  ruleOf: (tool: ConnectionToolEncoded) => ConnectionAccessRule;
  /** Has to stay the same function for the rows to stay as they are. */
  onChoose: (tool: ConnectionToolEncoded, rule: ConnectionAccessRule) => void;
  /** Under the group they belong to. */
  isNested?: boolean;
}) {
  const [showsAll, setShowsAll] = useState(false);
  const list = useRef<HTMLUListElement>(null);
  // The button that had the focus goes; the first tool it brought takes it.
  useEffect(() => {
    if (showsAll) {
      list.current?.children[first]
        ?.querySelector<HTMLInputElement>("input:checked")
        ?.focus({ preventScroll: true });
    }
  }, [showsAll, first]);

  const shown = showsAll ? tools : tools.slice(0, first);
  const more = tools.length - shown.length;
  return (
    <div id={id} className={cn(isNested ? "pb-2 pl-7" : "divide-y")}>
      <ul ref={list} className={cn("flex flex-col", !isNested && "divide-y")}>
        {shown.map((tool) => (
          <ToolRow
            key={tool.name}
            tool={tool}
            rule={ruleOf(tool)}
            onChoose={onChoose}
            isNested={isNested}
          />
        ))}
      </ul>
      {more === 0 ? null : (
        <div className={isNested ? "py-2" : "py-3.5"}>
          <Button variant="link" size="inline" onClick={() => setShowsAll(true)}>
            Show {more} more
          </Button>
        </div>
      )}
    </div>
  );
}

const ToolRow = memo(
  function ToolRow({
    tool,
    rule,
    onChoose,
    isNested,
  }: {
    tool: ConnectionToolEncoded;
    rule: ConnectionAccessRule;
    onChoose: (tool: ConnectionToolEncoded, rule: ConnectionAccessRule) => void;
    isNested: boolean;
  }) {
    const title = withHiddenShown(tool.title);
    return (
      <li
        className={cn(
          "flex items-center gap-3 [contain-intrinsic-size:auto_56px] [content-visibility:auto]",
          isNested ? "py-2" : "py-3.5",
        )}
      >
        <RowWords
          title={<bdi>{title}</bdi>}
          {...(tool.description === ""
            ? {}
            : { detail: <bdi>{withHiddenShown(tool.description)}</bdi> })}
        />
        <AccessPicker label={title} value={rule} onChoose={(next) => onChoose(tool, next)} />
      </li>
    );
  },
  // Main answers each change with every tool anew; the fingerprint says whether one is another.
  (before, after) =>
    before.rule === after.rule &&
    before.onChoose === after.onChoose &&
    before.isNested === after.isNested &&
    before.tool.name === after.tool.name &&
    before.tool.title === after.tool.title &&
    before.tool.fingerprint === after.tool.fingerprint,
);
