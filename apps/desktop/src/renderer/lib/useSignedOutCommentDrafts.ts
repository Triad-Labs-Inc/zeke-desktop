import type { AccountsViewEncoded } from "@zeke/shared";
import { useEffect } from "react";
import { keepAgentLineDraftsOf } from "./agentLineDrafts.ts";
import { keepCommentDraftsOf } from "./commentDrafts.ts";
import { keepQuestionDraftsOf } from "./studioQuestionDrafts.ts";
import { usableAccounts } from "./useAccounts.ts";

/** Forgets what someone wrote in comments, answers and the agent line and did not send, once their account signs out here. */
export function useSignedOutCommentDrafts(view: AccountsViewEncoded | undefined): void {
  useEffect(() => {
    if (view === undefined) return;
    const accountIds = usableAccounts(view).map(({ id }) => id);
    keepCommentDraftsOf(accountIds);
    keepQuestionDraftsOf(accountIds);
    keepAgentLineDraftsOf(accountIds);
  }, [view]);
}
