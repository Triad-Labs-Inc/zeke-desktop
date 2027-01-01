import { type ConnectionAccessRule, connectionRuleOf } from "@zeke/shared/connectionRules";
import { PlusIcon } from "lucide-react";
import type { ConnectionEncoded, ConnectionToolEncoded } from "../../../connectionsIpc.ts";
import { withHiddenShown } from "../../lib/shownText.ts";
import { AccessPicker } from "./access-picker.tsx";
import { ConnectionGroup, RowsCard } from "./connection-parts.tsx";

/**
 * Tools that are new, or not what they were (board 8). They are blocked until
 * the person presses any of the three, Block as well.
 */
export function NewTools({
  connection,
  tools,
  kinds,
  onChoose,
}: {
  connection: ConnectionEncoded;
  tools: ReadonlyArray<ConnectionToolEncoded>;
  /** What each was when it came here, which looking at it does not change. */
  kinds: ReadonlyMap<string, "new" | "changed">;
  onChoose: (tool: ConnectionToolEncoded, rule: ConnectionAccessRule) => void;
}) {
  const { name, rules } = connection;
  return (
    <ConnectionGroup title={`New from ${name}`}>
      <RowsCard className="border-control-border">
        <ul className="flex flex-col divide-y">
          {tools.map((tool) => {
            const isWaiting = tool.state !== "known";
            const title = withHiddenShown(tool.title);
            return (
              <li key={tool.name} className="flex items-center gap-3 py-3.5">
                <PlusIcon aria-hidden="true" className="size-4 shrink-0" />
                <div className="flex min-w-0 flex-1 flex-col text-detail leading-5 text-muted-foreground">
                  <span className="truncate text-sm font-medium text-foreground">
                    <bdi>{title}</bdi>
                  </span>
                  <span>
                    {kinds.get(tool.name) === "changed"
                      ? `Changed by ${name}.`
                      : `Added by ${name}.`}
                    {isWaiting ? " Blocked until you choose." : " You looked at it."}
                  </span>
                  {tool.description === "" ? null : (
                    <span className="line-clamp-3 wrap-anywhere">
                      <bdi>{withHiddenShown(tool.description)}</bdi>
                    </span>
                  )}
                </div>
                <AccessPicker
                  label={title}
                  value={isWaiting ? "block" : connectionRuleOf(rules, tool)}
                  onChoose={(rule) => onChoose(tool, rule)}
                />
              </li>
            );
          })}
        </ul>
      </RowsCard>
    </ConnectionGroup>
  );
}
