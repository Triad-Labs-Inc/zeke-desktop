import type { AccountsViewEncoded } from "@zeke/shared";
import { useEffect } from "react";
import { keepCommentDraftsOf } from "./commentDrafts.ts";
import { keepQuestionDraftsOf } from "./studioQuestionDrafts.ts";
import { usableAccounts } from "./useAccounts.ts";

/** Forgets what someone wrote in comments and answers and did not send, once their account signs out here. */
export function useSignedOutCommentDrafts(view: AccountsViewEncoded | undefined): void {
  useEffect(() => {
    if (view === undefined) return;
    const accountIds = usableAccounts(view).map(({ id }) => id);
    keepCommentDraftsOf(accountIds);
    keepQuestionDraftsOf(accountIds);
  }, [view]);
}
