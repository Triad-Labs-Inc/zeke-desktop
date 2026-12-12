import { useLocalSearchParams } from "expo-router";
import { useMemo } from "react";
import { isCommentId } from "../../src/lib/docEditorBridge.ts";
import { type DocCommentFocus, DocEditorView } from "../../src/screens/DocEditorView.tsx";
import { useDocPushFocus } from "../../src/screens/usePushFocus.ts";

/**
 * A doc of the workspace the person is in. The root layout's guard keeps
 * this route to a signed-in person inside a workspace (`j1Router.ts`).
 * `commentId` (an Inbox item or a notification) opens that comment's
 * thread once the comments load, for someone who may comment; a later tap
 * on a comment of this doc changes it in place with a new `focusKey`
 * (`PushRouter`). While it is in front, the doc's own pushes show no banner.
 */
export default function DocScreen() {
  const { docId, commentId, focusKey } = useLocalSearchParams<{
    docId: string;
    commentId?: string;
    focusKey?: string;
  }>();
  useDocPushFocus(docId);
  const commentFocus = useMemo<DocCommentFocus | undefined>(
    () => (isCommentId(commentId) ? { commentId, tap: focusKey } : undefined),
    [commentId, focusKey],
  );
  return <DocEditorView key={docId} docId={docId} commentFocus={commentFocus} />;
}
