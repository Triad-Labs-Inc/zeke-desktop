import { useLocalSearchParams } from "expo-router";
import { DocEditorView } from "../../src/screens/DocEditorView.tsx";
import { isCommentId } from "../../src/lib/docEditorBridge.ts";

/**
 * A doc of the workspace the person is in. The root layout's guard keeps
 * this route to a signed-in person inside a workspace (`j1Router.ts`).
 * `commentId` (an Inbox item or a notification) opens that comment's
 * thread once the comments load, for someone who may comment.
 */
export default function DocScreen() {
  const { docId, commentId } = useLocalSearchParams<{ docId: string; commentId?: string }>();
  return (
    <DocEditorView key={docId} docId={docId} {...(isCommentId(commentId) ? { commentId } : {})} />
  );
}
