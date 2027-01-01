import type { ConnectionAccessRule } from "@zeke/shared/connectionRules";
import { GlobeIcon, KeyRoundIcon, LoaderIcon, TriangleAlertIcon } from "lucide-react";
import {
  type FormEvent,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import type {
  ConnectionEncoded,
  ConnectionToolEncoded,
  FoundApp,
} from "../../../connectionsIpc.ts";
import { type ConnectingStage, useConnecting } from "../../lib/useConnecting.ts";
import { answerOf, noAnswer } from "../../lib/connectionAnswers.ts";
import type { ConnectionsScope } from "../../lib/useConnections.ts";
import { withHiddenShown } from "../../lib/shownText.ts";
import { useMounted } from "../../lib/useMounted.ts";
import { Notice } from "../notice.tsx";
import { Button } from "../ui/button.tsx";
import { Input } from "../ui/input.tsx";
import { AccessPicker } from "./access-picker.tsx";
import { ConnectionMark } from "./connection-mark.tsx";
import {
  BackToConnections,
  ConnectionGroup,
  FactRow,
  QuietNotice,
  RowsCard,
  RowWords,
} from "./connection-parts.tsx";

/** How many of an app's tools show before "Show more". */
const firstTools = 20;
const maxNameLength = 100;

/**
 * What the person reads is also what is saved, so a name that hides something carries its marks
 * from here on. They can make it longer than a name may be.
 */
const nameFor = (given: string): string =>
  withHiddenShown(given)
    .slice(0, maxNameLength)
    .replace(/[\uD800-\uDBFF]$/u, "")
    .trim();

/** An app that isn't listed, by its link (board 5): found first, then added with its rules. */
export function AddLinkedApp({
  scope,
  titleId,
  title,
  onAdded,
  onBack,
}: {
  scope: ConnectionsScope;
  titleId: string;
  title: RefObject<HTMLHeadingElement | null>;
  onAdded: (connection: ConnectionEncoded) => void;
  onBack: () => void;
}) {
  const connecting = useConnecting(scope);
  const { stage, start, cancel } = connecting;
  const [link, setLink] = useState("");
  const [hasChecked, setHasChecked] = useState(false);
  const linkId = useId();
  const linkInput = useRef<HTMLInputElement>(null);

  // Each step takes the buttons of the one before away, also the one that had the focus.
  const previousKind = useRef(stage.kind);
  useEffect(() => {
    if (previousKind.current !== stage.kind && document.activeElement === document.body) {
      linkInput.current?.focus({ preventScroll: true });
    }
    previousKind.current = stage.kind;
  }, [stage.kind]);

  const check = () => {
    setHasChecked(true);
    return start({ kind: "link", url: link.trim() });
  };
  const progress = progressOf(stage);
  const said =
    stage.kind === "found"
      ? `Zeke found ${nameFor(stage.app.name)}.`
      : progress === null
        ? ""
        : `${progress.title}. ${progress.detail}`;
  const isBusy = stage.kind === "starting" || stage.kind === "browser";
  return (
    <div className="flex flex-col gap-7">
      <div className="flex flex-col gap-4">
        <BackToConnections onBack={onBack} />
        <div className="flex flex-col gap-1">
          <h1
            ref={title}
            id={titleId}
            tabIndex={-1}
            className="font-display text-2xl font-bold outline-hidden"
          >
            Add an app that isn’t listed
          </h1>
          <p className="text-muted-foreground">
            Paste the link from the app’s help page. It’s often called an MCP server link.
          </p>
        </div>
      </div>

      <form
        className="flex flex-col gap-2"
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          if (link.trim() !== "" && !isBusy) {
            void check();
          }
        }}
      >
        <label htmlFor={linkId} className="text-sm font-semibold">
          Link
        </label>
        <div className="flex items-center gap-2">
          <Input
            ref={linkInput}
            id={linkId}
            value={link}
            onValueChange={(next) => {
              setLink(next);
              // What was found belongs to the link before.
              if (stage.kind !== "idle") {
                cancel();
              }
            }}
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            maxLength={2_048}
            className="flex-1 font-mono text-xs"
          />
          <Button
            type="submit"
            variant="outline"
            disabled={link.trim() === "" || isBusy}
            focusableWhenDisabled
          >
            {hasChecked ? "Check again" : "Check"}
          </Button>
        </div>
      </form>

      <QuietNotice
        icon={TriangleAlertIcon}
        title="Only add an app you trust"
        detail="It sees whatever an agent sends it, and what it answers can steer the agent."
      />

      <span role="status" className="sr-only">
        {said}
      </span>
      <Progress stage={stage} connecting={connecting} onCheck={check} />
      {stage.kind === "found" ? (
        <Found
          key={stage.attemptId}
          scope={scope}
          attemptId={stage.attemptId}
          app={stage.app}
          onAdded={(connection) => {
            connecting.finish();
            onAdded(connection);
          }}
          onCancel={onBack}
        />
      ) : null}
    </div>
  );
}

/** What is going on with the link, or why it can't be added (board 11). */
const progressOf = (stage: ConnectingStage): { title: string; detail: string } | null => {
  switch (stage.kind) {
    case "idle":
    case "found":
    case "connected":
      return null;
    case "starting":
      return {
        title: "Looking at the link",
        detail: "If the app asks you to sign in, your browser opens.",
      };
    case "browser":
      return {
        title: "Finish in your browser",
        detail: "Sign in there and agree. Zeke carries on by itself.",
      };
    case "stopped":
      switch (stage.reason) {
        case "needs_key":
          return {
            title: "This app needs a pasted key",
            detail: "Zeke connects only to apps you can sign in to in a browser.",
          };
        case "nothing_answered":
          return {
            title: "Nothing answered there",
            detail: "Check the link, or connect to your company network first.",
          };
        case "declined":
          return {
            title: "This app isn’t added",
            detail: "It didn’t get your agreement. Nothing was saved.",
          };
        case "needs_admin":
          return {
            title: "This app isn’t added",
            detail: "Your company has to allow it first. Nothing was saved.",
          };
        case "failed":
          return {
            title: "This app isn’t added",
            detail: stage.message ?? "Something went wrong with it. Nothing was saved.",
          };
      }
  }
  return stage satisfies never;
};

function Progress({
  stage,
  connecting,
  onCheck,
}: {
  stage: ConnectingStage;
  connecting: ReturnType<typeof useConnecting>;
  onCheck: () => Promise<void>;
}) {
  const words = progressOf(stage);
  if (words === null) {
    return null;
  }
  if (stage.kind === "browser") {
    return <InBrowser {...words} connecting={connecting} />;
  }
  const isStarting = stage.kind === "starting";
  const needsKey = stage.kind === "stopped" && stage.reason === "needs_key";
  return (
    <RowsCard>
      <FactRow
        icon={isStarting ? LoaderIcon : needsKey ? KeyRoundIcon : TriangleAlertIcon}
        {...(isStarting ? { iconClass: "animate-spin motion-reduce:animate-none" } : {})}
        {...words}
      >
        {/* Two buttons and never one in turn: what still waits for a press of one would hold the other. */}
        {isStarting ? (
          <Button key="cancel" size="sm" variant="outline" onClick={connecting.cancel}>
            Cancel
          </Button>
        ) : needsKey ? null : (
          <Button key="check" size="sm" variant="outline" onClick={onCheck}>
            Check again
          </Button>
        )}
      </FactRow>
    </RowsCard>
  );
}

/** Apart, so why the page did not open again goes with the attempt it was about. */
function InBrowser({
  title,
  detail,
  connecting,
}: {
  title: string;
  detail: string;
  connecting: ReturnType<typeof useConnecting>;
}) {
  const [notice, setNotice] = useState<string | null>(null);
  return (
    <RowsCard>
      <FactRow
        icon={GlobeIcon}
        title={title}
        detail={notice === null ? detail : <span role="alert">{notice}</span>}
      >
        <Button size="sm" variant="outline" onClick={connecting.cancel}>
          Cancel
        </Button>
        <Button
          size="sm"
          variant="outline"
          onClick={async () => setNotice(await connecting.openAgain())}
        >
          Open the page again
        </Button>
      </FactRow>
    </RowsCard>
  );
}

function Found({
  scope: { accountId, workspaceId },
  attemptId,
  app,
  onAdded,
  onCancel,
}: {
  scope: ConnectionsScope;
  attemptId: string;
  app: FoundApp;
  onAdded: (connection: ConnectionEncoded) => void;
  onCancel: () => void;
}) {
  const foundName = nameFor(app.name);
  const [isAdding, setAdding] = useState(false);
  const [name, setName] = useState(foundName);
  const [isRenaming, setRenaming] = useState(false);
  const [rules, setRules] = useState<ReadonlyMap<string, ConnectionAccessRule>>(new Map());
  const [showsAll, setShowsAll] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const mounted = useMounted();
  const renameButton = useRef<HTMLButtonElement>(null);
  const setRule = useCallback(
    (tool: string, rule: ConnectionAccessRule) =>
      setRules((current) => new Map(current).set(tool, rule)),
    [],
  );

  const stopRenaming = (kept: string) => {
    setName(kept.trim() === "" ? foundName : kept.trim());
    setRenaming(false);
    requestAnimationFrame(() => renameButton.current?.focus());
  };
  const add = async () => {
    setNotice(null);
    setAdding(true);
    const answer = await answerOf(
      window.zeke.addLinkedApp(accountId, workspaceId, attemptId, {
        name: name.trim() === "" ? foundName : name.trim(),
        tools: app.tools.map((tool) => ({
          name: tool.name,
          fingerprint: tool.fingerprint,
          rule: rules.get(tool.name) ?? "ask",
        })),
      }),
      noAnswer.notSaved,
    );
    if (!mounted.current) {
      return;
    }
    setAdding(false);
    if (answer.status === "done") {
      onAdded(answer.value);
    } else {
      setNotice(
        "message" in answer ? answer.message : "Zeke could not add it. Check the link again.",
      );
    }
  };

  const shownTools = showsAll ? app.tools : app.tools.slice(0, firstTools);
  const more = app.tools.length - shownTools.length;
  return (
    <>
      <ConnectionGroup title="What Zeke found there" isHeld={isAdding}>
        <RowsCard>
          <div className="flex items-center gap-3 py-3.5">
            <ConnectionMark appId={null} />
            {isRenaming ? (
              <Input
                autoFocus
                aria-label="Name"
                value={name}
                maxLength={maxNameLength}
                onValueChange={setName}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    stopRenaming(name);
                  } else if (event.key === "Escape") {
                    event.preventDefault();
                    stopRenaming(foundName);
                  }
                }}
                className="flex-1"
              />
            ) : (
              <RowWords
                title={<bdi>{name}</bdi>}
                detail={
                  app.accountLabel === null ? (
                    app.host
                  ) : (
                    <>
                      {app.host} · signed in as <bdi>{withHiddenShown(app.accountLabel)}</bdi>
                    </>
                  )
                }
              />
            )}
            <Button
              ref={renameButton}
              variant="ghost"
              className="text-muted-foreground"
              onClick={() => (isRenaming ? stopRenaming(name) : setRenaming(true))}
            >
              {isRenaming ? "Done" : "Rename"}
            </Button>
          </div>
        </RowsCard>
      </ConnectionGroup>

      <ConnectionGroup title="What agents may do" isHeld={isAdding}>
        {app.tools.length === 0 ? (
          <p className="text-muted-foreground">This app has nothing for agents to use.</p>
        ) : (
          <>
            <RowsCard>
              <ul className="flex flex-col divide-y">
                {shownTools.map((tool) => (
                  <FoundTool
                    key={tool.name}
                    tool={tool}
                    rule={rules.get(tool.name) ?? "ask"}
                    onChoose={setRule}
                  />
                ))}
              </ul>
              {more === 0 ? null : (
                <div className="py-3.5">
                  <Button variant="link" size="inline" onClick={() => setShowsAll(true)}>
                    Show {more} more
                  </Button>
                </div>
              )}
            </RowsCard>
            <p className="text-detail leading-5 text-muted-foreground">
              Everything starts at Ask. This list comes from the app itself, and Zeke hasn’t checked
              it.
            </p>
          </>
        )}
      </ConnectionGroup>

      <Notice text={notice} />
      <div className="flex gap-2">
        <Button disabled={app.tools.length === 0} onClick={add}>
          Add app
        </Button>
        <Button variant="outline" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </>
  );
}

function FoundTool({
  tool,
  rule,
  onChoose,
}: {
  tool: ConnectionToolEncoded;
  rule: ConnectionAccessRule;
  onChoose: (tool: string, rule: ConnectionAccessRule) => void;
}) {
  const title = withHiddenShown(tool.title);
  return (
    <li className="flex items-center gap-3 py-3.5">
      <RowWords
        title={<bdi>{title}</bdi>}
        {...(tool.description === ""
          ? {}
          : { detail: <bdi>{withHiddenShown(tool.description)}</bdi> })}
      />
      <AccessPicker label={title} value={rule} onChoose={(next) => onChoose(tool.name, next)} />
    </li>
  );
}
