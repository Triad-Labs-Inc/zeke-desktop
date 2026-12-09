import { Tabs } from "expo-router";

/**
 * The workspace shell. It has one tab for now, so the tab bar is hidden;
 * the next PR adds the others.
 */
export default function WorkspaceTabs() {
  return <Tabs screenOptions={{ headerShown: false, tabBarStyle: { display: "none" } }} />;
}
