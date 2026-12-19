import { View } from "react-native";
import type { ViewFilter, ViewSort } from "../lib/sidebarModel.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";
import { AppText } from "../ui/AppText.tsx";
import { CompactSheet } from "../ui/CompactSheet.tsx";
import { SegmentedControl } from "../ui/SegmentedControl.tsx";

/** Home's View options: every row or only unread ones, and channels by name or by recent activity (direct messages stay newest first). */
export function ViewOptionsSheet({
  visible,
  filter,
  sort,
  onChangeFilter,
  onChangeSort,
  onClose,
}: {
  readonly visible: boolean;
  readonly filter: ViewFilter;
  readonly sort: ViewSort;
  readonly onChangeFilter: (filter: ViewFilter) => void;
  readonly onChangeSort: (sort: ViewSort) => void;
  readonly onClose: () => void;
}) {
  const { spacing } = useTheme();
  return (
    <CompactSheet visible={visible} title="View" onClose={onClose}>
      <View style={{ gap: spacing.sm }}>
        <AppText variant="footnote" color="secondary">
          Show
        </AppText>
        <SegmentedControl
          accessibilityLabel="Show"
          value={filter}
          onChange={onChangeFilter}
          options={[
            { value: "all", label: "All" },
            { value: "unreads", label: "Unreads only" },
          ]}
        />
      </View>
      <View style={{ gap: spacing.sm }}>
        <AppText variant="footnote" color="secondary">
          Sort channels
        </AppText>
        <SegmentedControl
          accessibilityLabel="Sort channels"
          value={sort}
          onChange={onChangeSort}
          options={[
            { value: "alphabetical", label: "A–Z" },
            { value: "recent", label: "Recent activity" },
          ]}
        />
      </View>
    </CompactSheet>
  );
}
