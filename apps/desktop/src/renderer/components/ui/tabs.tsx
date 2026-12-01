import {
  Tabs as TabsPrimitive,
  TabsList as TabsListPrimitive,
  TabsPanel as TabsPanelPrimitive,
  TabsTab as TabsTabPrimitive,
} from "@ui-sdk/react/tabs";
import type { ComponentProps } from "react";
import { cn } from "../../lib/utils.ts";

// ui-sdk's parts set their own data-slot (tabs, tabs-list, tabs-tab,
// tabs-panel). The list is a tablist with one tab stop and arrow keys
// between its tabs; a selected tab and its panel carry `data-selected`.
// Drawn as Settings › Slack's tabs: an underline under the selected one.

type TabsProps<T extends string> = Omit<ComponentProps<typeof TabsPrimitive<T>>, "className"> & {
  className?: string;
};

/** ui-sdk's Tabs. */
function Tabs<T extends string = string>({ className, ...props }: TabsProps<T>) {
  return <TabsPrimitive<T> className={cn("flex flex-col gap-3.5", className)} {...props} />;
}

type TabsListProps = Omit<ComponentProps<typeof TabsListPrimitive>, "className"> & {
  className?: string;
};

/** The row of tabs. Name it with `aria-label`. */
function TabsList({ className, ...props }: TabsListProps) {
  return <TabsListPrimitive className={cn("flex items-center gap-5", className)} {...props} />;
}

type TabsTriggerProps = Omit<ComponentProps<typeof TabsTabPrimitive>, "className"> & {
  className?: string;
};

/** One tab: its text names it, with a count beside it if any. */
function TabsTrigger({ className, ...props }: TabsTriggerProps) {
  return (
    <TabsTabPrimitive
      className={cn(
        "inline-flex h-8 items-center gap-1.5 border-b-2 border-transparent text-sm/[18px] font-medium whitespace-nowrap text-muted-foreground",
        "hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
        "data-selected:border-foreground data-selected:font-semibold data-selected:text-foreground",
        "data-disabled:cursor-not-allowed data-disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
}

type TabsContentProps = Omit<ComponentProps<typeof TabsPanelPrimitive>, "className"> & {
  className?: string;
};

/**
 * The content of the tab with the same `value`. ui-sdk makes a panel a
 * tab stop (`bindTabStop`), so it shows the focus as the tabs do.
 */
function TabsContent({ className, ...props }: TabsContentProps) {
  return (
    <TabsPanelPrimitive
      className={cn(
        "rounded-xs focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
        className,
      )}
      {...props}
    />
  );
}

export { Tabs, TabsContent, TabsList, TabsTrigger };
