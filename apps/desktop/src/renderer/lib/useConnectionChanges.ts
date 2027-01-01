import {
  type ConnectionAccessRule,
  type ConnectionToolGroup,
  connectionToolGroups,
  withGroupRule,
} from "@zeke/shared/connectionRules";
import { useCallback, useMemo, useRef, useState } from "react";
import type {
  ConnectionEncoded,
  ConnectionRuleChange,
  ConnectionsAnswer,
  ConnectionToolEncoded,
} from "../../connectionsIpc.ts";
import { answerOf, noAnswer } from "./connectionAnswers.ts";
import { useMounted } from "./useMounted.ts";
import { useWaiting } from "./useWaiting.ts";
import type { ConnectionsScope } from "./useConnections.ts";

/** `connection` with `change` made, as main makes it. */
export const withRuleChange = (
  connection: ConnectionEncoded,
  change: ConnectionRuleChange,
): ConnectionEncoded => {
  const { rules, tools, otherReviewedTools = [] } = connection;
  if (change.kind === "tool") {
    const { name } = change.tool;
    const found = tools.find((tool) => tool.name === name);
    const hasScoped =
      found !== undefined &&
      (otherReviewedTools.some((tool) => tool.name === name && tool.group !== found.group) ||
        connectionToolGroups.some(
          (group) =>
            rules.byGroup?.[group] !== undefined && Object.hasOwn(rules.byGroup[group], name),
        ));
    const nextRules = hasScoped
      ? {
          ...rules,
          byGroup: {
            ...rules.byGroup,
            [found.group]: { ...rules.byGroup?.[found.group], [name]: change.rule },
          },
        }
      : { ...rules, tools: { ...rules.tools, [name]: change.rule } };
    return {
      ...connection,
      rules: nextRules,
      tools: tools.map((tool) => (tool.name === name ? { ...tool, state: "known" } : tool)),
    };
  }
  return {
    ...connection,
    rules: withGroupRule(
      rules,
      [...tools.filter((tool) => tool.state === "known"), ...otherReviewedTools],
      change,
    ),
  };
};

const seen = ({ name, fingerprint }: ConnectionToolEncoded) => ({ name, fingerprint });

export interface ConnectionChanges {
  /** The connection as the person left it, main's answers to the last changes still to come. */
  readonly shown: ConnectionEncoded;
  /** Why the last change was not kept. */
  readonly notice: string | null;
  readonly change: (
    apply: (connection: ConnectionEncoded) => ConnectionEncoded,
    call: () => Promise<ConnectionsAnswer<ConnectionEncoded>>,
  ) => Promise<void>;
  readonly setGroup: (group: ConnectionToolGroup, rule: ConnectionAccessRule) => void;
  readonly setTool: (tool: ConnectionToolEncoded, rule: ConnectionAccessRule) => void;
  /** Whether main keeps all the changes under way, once it has answered them; `null` with none. */
  readonly saved: () => Promise<boolean> | null;
  /** For a change that shows only once it is saved; answers why it was not. */
  readonly save: (
    call: () => Promise<ConnectionsAnswer<ConnectionEncoded>>,
  ) => Promise<string | null>;
  /**
   * For what main is asked beside the choices, such as a yes. `call` answers why it was refused, or
   * `null`; that is the notice then, or is told late.
   */
  readonly act: (call: () => Promise<string | null>) => Promise<void>;
  /** Shows `message` as the notice, for a refusal that nothing else shows. */
  readonly say: (message: string | null) => void;
  /** Runs `call` after every call before it, so no answer is older than the one it follows. */
  readonly inTurn: <Value>(call: () => Promise<Value>) => Promise<Value>;
}

/**
 * Changes to one connection, shown at once and taken back when main refuses.
 * Main's answer is the whole connection, so what it kept is what shows.
 */
export function useConnectionChanges({
  scope,
  connection,
  onSaved,
  onEnded,
  onRefusedLate,
}: {
  scope: ConnectionsScope;
  /** As main last answered. */
  connection: ConnectionEncoded;
  onSaved: (connection: ConnectionEncoded) => void;
  /** It is not connected any more. */
  onEnded: () => void;
  /** Main refused a change after what shows it was left. */
  onRefusedLate: (message: string) => void;
}): ConnectionChanges {
  const [pending, setPending] = useState<
    ReadonlyArray<(connection: ConnectionEncoded) => ConnectionEncoded>
  >([]);
  const [notice, setNotice] = useState<string | null>(null);
  const mounted = useMounted();
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const lastChange = useRef<Promise<unknown>>(Promise.resolve());
  const refusals = useRef(0);
  const underWay = useRef(0);

  const inTurn = useCallback(<Value>(call: () => Promise<Value>): Promise<Value> => {
    const next = queue.current.then(call);
    queue.current = next.catch(() => undefined);
    return next;
  }, []);

  const counted = useCallback(
    <Value>(call: () => Promise<Value>, isRefused: (answer: Value) => boolean) => {
      underWay.current += 1;
      const asked = inTurn(async () => {
        const answer = await call();
        underWay.current -= 1;
        if (isRefused(answer)) {
          refusals.current += 1;
        }
        return answer;
      });
      lastChange.current = asked;
      return asked;
    },
    [inTurn],
  );
  const ask = useCallback(
    (call: () => Promise<ConnectionsAnswer<ConnectionEncoded>>) =>
      counted(
        () => answerOf(call(), noAnswer.notSaved),
        ({ status }) => status !== "done",
      ),
    [counted],
  );
  const act = useCallback<ConnectionChanges["act"]>(
    async (call) => {
      setNotice(null);
      const refused = await counted(call, (said) => said !== null);
      if (refused === null) {
        return;
      }
      if (mounted.current) {
        setNotice(refused);
      } else {
        onRefusedLate(refused);
      }
    },
    [counted, mounted, onRefusedLate],
  );

  const change = useCallback<ConnectionChanges["change"]>(
    async (apply, call) => {
      setNotice(null);
      setPending((current) => [...current, apply]);
      const answer = await ask(call);
      if (!mounted.current) {
        if ("message" in answer) {
          onRefusedLate(answer.message);
        }
        return;
      }
      setPending((current) => current.filter((one) => one !== apply));
      switch (answer.status) {
        case "done":
          onSaved(answer.value);
          return;
        case "changed":
          onSaved(answer.connection);
          setNotice(answer.message);
          return;
        case "error":
          setNotice(answer.message);
          return;
        case "ended":
        case "off":
          onEnded();
          return;
      }
      answer satisfies never;
    },
    [ask, mounted, onEnded, onRefusedLate, onSaved],
  );

  const save = useCallback<ConnectionChanges["save"]>(
    async (call) => {
      const answer = await ask(call);
      if ("message" in answer) {
        if (!mounted.current) {
          onRefusedLate(answer.message);
        }
        return answer.message;
      }
      if (mounted.current) {
        if (answer.status === "done") {
          onSaved(answer.value);
        } else {
          onEnded();
        }
      }
      return null;
    },
    [ask, mounted, onEnded, onRefusedLate, onSaved],
  );

  const saved = useCallback(() => {
    if (underWay.current === 0) {
      return null;
    }
    const before = refusals.current;
    const wait = async () => {
      while (underWay.current > 0) {
        await lastChange.current;
      }
      return refusals.current === before;
    };
    return wait();
  }, []);

  const shown = useMemo(
    () => pending.reduce((current, apply) => apply(current), connection),
    [pending, connection],
  );
  const { accountId, workspaceId } = scope;
  const { connectionId } = connection;
  const setRule = useCallback(
    (rule: ConnectionRuleChange) =>
      void change(
        (current) => withRuleChange(current, rule),
        () => window.zeke.setConnectionRule(accountId, workspaceId, connectionId, rule),
      ),
    [change, accountId, workspaceId, connectionId],
  );
  const setTool = useCallback(
    (tool: ConnectionToolEncoded, rule: ConnectionAccessRule) =>
      setRule({ kind: "tool", tool: seen(tool), rule }),
    [setRule],
  );
  const shownTools = shown.tools;
  const setGroup = useCallback(
    (group: ConnectionToolGroup, rule: ConnectionAccessRule) =>
      setRule({
        kind: "group",
        group,
        rule,
        seen: shownTools.filter((tool) => tool.group === group).map(seen),
      }),
    [setRule, shownTools],
  );

  return {
    shown,
    notice,
    change,
    setGroup,
    setTool,
    saved,
    save,
    act,
    say: setNotice,
    inTurn,
  };
}

/**
 * Leaves once main kept what is under way, and stays when it refused some of it, for the person to
 * read why. While it waits another press does nothing; once that is `slow`, one leaves all the same.
 */
export function useLeaveOnceSaved(saved: ConnectionChanges["saved"], onLeave: () => void) {
  const { waiting, now, during } = useWaiting();
  const mounted = useMounted();
  const leave = useCallback(async () => {
    if (now.current === "saving") {
      return;
    }
    const keeps = now.current === "slow" ? null : saved();
    if (keeps === null || ((await during(keeps)) && mounted.current)) {
      onLeave();
    }
  }, [saved, now, during, mounted, onLeave]);
  return { waiting, leave };
}
