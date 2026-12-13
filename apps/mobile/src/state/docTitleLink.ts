import { renamedTitle } from "../lib/docScreenModel.ts";
import type { Doc, DocDetails } from "../lib/wire.ts";
import type { DocServices } from "./docServices.ts";

/**
 * The doc screen's doc details and title, for `docEditorLink.ts`: the
 * phone's listing first, then the server's details, and the person's
 * renames, in plain TypeScript so Vitest checks it without React Native.
 *
 * One rename is with the server at a time; the latest title asked goes
 * next. Until the server has it, the title asked is what the page shows,
 * and details read before it never undo it.
 */
export const createDocTitleLink = (options: {
  readonly docId: string;
  readonly docs: Pick<DocServices, "listedDoc" | "docDetails" | "renameDoc">;
  /** Whether the person may rename the doc now: an editor of a doc that takes edits. */
  readonly canRename: () => boolean;
  /** A rename answered: `null` when it went (a problem shown before goes), else why it did not. */
  readonly setProblem: (problem: string | null) => void;
  /** Something the screen shows changed. */
  readonly changed: () => void;
}) => {
  const { docId, docs } = options;
  let doc: Doc | DocDetails | undefined;
  /** Counts renames asked: details asked before one never undo its title. */
  let renames = 0;
  /**
   * The title the person asked for last, until the server has it: it is
   * what the page shows, and what the next title is compared with, so
   * `A` → `B` → `A` sends `A` again after `B`.
   */
  let requestedTitle: string | undefined;
  /** Whether a rename is with the server: one at a time, the latest asked goes next. */
  let renaming = false;
  /** Counts details asked: an older answer never replaces a newer one's. */
  let detailsAsked = 0;
  let detailsShown = 0;

  /** Sends `title` to the server; once it answers, the title asked meanwhile, if any, follows. */
  const sendRename = (title: string) => {
    renaming = true;
    void docs.renameDoc(docId, title).then((result) => {
      renaming = false;
      const latest = requestedTitle;
      if (result.ok) {
        doc = result.value;
        options.setProblem(null);
      }
      if (latest !== undefined && latest !== title) {
        // The person asked for another title meanwhile: it is their last word,
        // sent unless the server already has it.
        if (latest === doc?.title) {
          requestedTitle = undefined;
        } else {
          sendRename(latest);
        }
        options.changed();
        return;
      }
      requestedTitle = undefined;
      if (!result.ok) {
        // The page shows the title it had.
        options.setProblem(result.problem);
      }
      options.changed();
    });
  };

  return {
    /** The doc's details as known now: its listing, then the server's; `undefined` until either. */
    doc: () => doc,

    /** The title the person asked for, until the server has it. */
    requestedTitle: () => requestedTitle,

    /** The title the person typed, once they finished: sent unless it changes nothing. */
    rename: (draft: string) => {
      const title = renamedTitle(draft, requestedTitle ?? doc?.title ?? "");
      if (title === undefined || !options.canRename()) {
        return;
      }
      renames += 1;
      requestedTitle = title;
      if (!renaming) {
        sendRename(title);
      }
      options.changed();
    },

    /** The phone's listing of the doc, shown until the server's details come. */
    readListed: (signal: AbortSignal) => {
      void docs.listedDoc(docId).then((listed) => {
        if (!signal.aborted && doc === undefined && listed !== undefined) {
          doc = listed;
          options.changed();
        }
      });
    },

    /**
     * Reads the doc's title, role and sharing from the server. A rename
     * asked since, or still with the server, is newer than these details'
     * title: the doc keeps the title the person asked for.
     */
    readDetails: (signal: AbortSignal) => {
      detailsAsked += 1;
      const asked = detailsAsked;
      const renamesAsked = renames;
      const renamingAsked = renaming;
      void docs.docDetails(docId).then((result) => {
        if (signal.aborted || !result.ok || asked < detailsShown) return;
        detailsShown = asked;
        const titleCurrent = renamesAsked === renames && !renamingAsked && !renaming;
        doc = titleCurrent
          ? result.value
          : { ...result.value, title: doc?.title ?? result.value.title };
        options.changed();
      });
    },
  };
};

export type DocTitleLink = ReturnType<typeof createDocTitleLink>;
