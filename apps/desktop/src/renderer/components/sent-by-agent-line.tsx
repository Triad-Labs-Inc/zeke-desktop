/** Below a message's text: the agent that sent it as its author (`sentByAgent.ts` in `@zeke/shared`). */
export function SentByAgentLine({ agent }: { agent: string }) {
  return (
    <p data-sent-by-agent="" className="mt-0.5 text-xs text-muted-foreground">
      Sent by <bdi>{agent}</bdi>
    </p>
  );
}
