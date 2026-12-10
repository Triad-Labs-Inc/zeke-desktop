import { StyleSheet } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { ThreadsListView } from "../src/screens/ThreadsListView.tsx";
import { useTheme } from "../src/theme/ThemeProvider.tsx";
import { ScreenHeader } from "../src/ui/ScreenHeader.tsx";

/** Threads, pushed from the pinned row on Home: the threads the person follows. */
export default function ThreadsScreen() {
  const { colors } = useTheme();
  return (
    <SafeAreaView style={[styles.fill, { backgroundColor: colors.surfacePaper }]}>
      <ScreenHeader title="Threads" />
      <ThreadsListView />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({ fill: { flex: 1 } });
