import { type SQLWrapper, sql } from "drizzle-orm";
import { slackAccounts } from "../schema.ts";

/**
 * The Slack user id of a person's own connected Slack account of one Slack
 * workspace, as a subquery of at most one row (`slack_accounts`' unique
 * key on the workspace and person): `workspaceId`, `teamId` and `userId`
 * are columns of the outer statement or bound values. Auto-sync's rules
 * (`slackAutoSync.ts`), its members (`slackAutoSyncMembers.ts`), who would
 * newly see a held channel (`slackAutoSyncRows.ts`) and the connecting
 * person kept by a finish (`slackConnections.ts`) all ask it this one way.
 */
export const connectedSlackUserOf = (input: {
  readonly workspaceId: SQLWrapper;
  readonly teamId: SQLWrapper;
  readonly userId: SQLWrapper;
}) => sql<string | null>`(select ${slackAccounts.slackUserId} from ${slackAccounts}
  where ${slackAccounts.workspaceId} = ${input.workspaceId}
    and ${slackAccounts.userId} = ${input.userId}
    and ${slackAccounts.status} = 'connected'
    and ${slackAccounts.slackTeamId} = ${input.teamId})`;
