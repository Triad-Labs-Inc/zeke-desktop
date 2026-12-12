import { useLocalSearchParams } from "expo-router";
import { DocEditorView } from "../../src/screens/DocEditorView.tsx";

/**
 * A doc of the workspace the person is in. The root layout's guard keeps
 * this route to a signed-in person inside a workspace (`j1Router.ts`).
 */
export default function DocScreen() {
  const { docId } = useLocalSearchParams<{ docId: string }>();
  return <DocEditorView key={docId} docId={docId} />;
}
