import { Mark } from "@tiptap/core";

/**
 * Marks the text a comment is about. It carries only the comment's id:
 * the comment's text, author and replies live in Postgres, never in the
 * Yjs doc.
 *
 * `inclusive: false` so typing at either edge of the span does not pull
 * the new text into the comment; `excludes: ""` so comments can overlap
 * each other and sit beside bold, links and the rest.
 */
export const CommentMark = Mark.create({
  name: "comment",
  inclusive: false,
  excludes: "",

  addAttributes() {
    return {
      commentId: {
        default: null,
        parseHTML: (element) => element.getAttribute("data-comment-id"),
        renderHTML: (attributes: { commentId?: string | null }) =>
          attributes.commentId ? { "data-comment-id": attributes.commentId } : {},
      },
    };
  },

  parseHTML() {
    return [{ tag: "span[data-comment-id]" }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["span", HTMLAttributes, 0];
  },
});
