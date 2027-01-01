import type { StudioProvider } from "@zeke/shared";
import type { ThreadConnection } from "../../../studioIpc.ts";
import { PlugIcon, PlusIcon, TriangleAlertIcon } from "lucide-react";
import {
  type FocusEvent,
  type RefObject,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { canAgentUseConnectedApps } from "../../../studio/agentsWithApps.ts";
import { withHiddenShown } from "../../lib/shownText.ts";
import {
  appRowOf,
  isAppUsable,
  type StudioApps,
  StudioAppsContext,
  summaryIn,
  tooManyToolsIn,
} from "../../lib/studioApps.ts";
import { studioProviderLabels } from "../../lib/studioModels.ts";
import { useStudioStore } from "../../lib/studioStore.ts";
import { cn } from "../../lib/utils.ts";
import { useOwnCopies } from "../../lib/useOwnCopies.ts";
import { ConnectionMark } from "../connections/connection-mark.tsx";
import { RowWords } from "../connections/connection-parts.tsx";
import { OwnCopiesInThread } from "../connections/own-copies.tsx";
import { Button } from "../ui/button.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.tsx";
import { Switch } from "../ui/switch.tsx";
import { studioQuietTriggerClass } from "./studio-chat-layout.ts";

/** The message box's "2 apps": which of the person's apps the agents of this thread may use. */
export function StudioAppPicker({
  anchor,
}: {
  /** The message box, above which the apps show. */
  readonly anchor: HTMLElement | null;
}) {
  const apps = useContext(StudioAppsContext);
  return apps === null ? null : <Picker apps={apps} anchor={anchor} />;
}

function Picker({
  apps,
  anchor,
}: {
  readonly apps: StudioApps;
  readonly anchor: HTMLElement | null;
}) {
  const provider = useStudioStore((s) => s.selectedProvider);
  const [isOpen, setIsOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const { thread } = apps;
  const hasNone = thread?.isReadOnly === true || !canAgentUseConnectedApps(provider);
  const count = hasNone ? 0 : (thread?.connections.filter(isAppUsable).length ?? 0);
  const tooMany = hasNone ? null : tooManyToolsIn(thread?.connections ?? []);
  const words = count === 1 ? "app" : "apps";
  const Icon = tooMany === null ? PlugIcon : TriangleAlertIcon;

  return (
    <Popover
      open={isOpen}
      onOpenChange={(next) => {
        setIsOpen(next);
        if (next) void apps.reload();
      }}
    >
      <PopoverTrigger
        render={
          <button
            ref={trigger}
            type="button"
            aria-haspopup="dialog"
            aria-label={
              tooMany === null
                ? `Apps in this thread: ${count === 0 ? "none" : `${count} on`}`
                : "Apps in this thread: too many tools"
            }
            title="Apps in this thread"
            className={cn(
              studioQuietTriggerClass,
              "h-7 shrink-0 text-detail font-medium text-muted-foreground hover:text-foreground",
              isOpen && "bg-muted text-foreground",
            )}
          />
        }
      >
        <Icon aria-hidden="true" className="size-4 shrink-0" strokeWidth={1.75} />
        {count === 0 ? (
          <span className="@max-3xl:hidden">Apps</span>
        ) : (
          <span className="whitespace-nowrap">
            {count}
            <span className="@max-3xl:hidden"> {words}</span>
          </span>
        )}
      </PopoverTrigger>
      <PopoverContent
        aria-labelledby={titleId}
        side="top"
        align="start"
        anchor={anchor}
        className="flex max-h-[min(30rem,var(--available-height))] w-[min(25rem,var(--available-width))] flex-col rounded-xl px-3.5 py-2 shadow-lg"
      >
        {thread?.isReadOnly === true ? (
          <Heading
            id={titleId}
            title="No apps in this thread"
            detail="It only reads the code, so it can’t use your apps."
          />
        ) : !canAgentUseConnectedApps(provider) ? (
          <Heading
            id={titleId}
            title={`${studioProviderLabels[provider]} can’t use apps yet`}
            detail="Choose another agent for this thread to use them."
          />
        ) : (
          <>
            {tooMany === null ? (
              <Heading
                id={titleId}
                title="Apps in this thread"
                detail={
                  thread?.connections.length === 0
                    ? "You haven’t connected any yet. Agents can look things up there, and ask before they change something."
                    : "Turning one off here leaves your other threads as they are."
                }
              />
            ) : (
              <Heading
                id={titleId}
                title={`These apps offer ${tooMany} tools`}
                detail="A thread can hold 500, so agents get none for now. Turn off an app you don’t need here."
              />
            )}
            <Rows apps={apps} trigger={trigger} close={() => setIsOpen(false)} />
            <OwnCopiesNote apps={apps} provider={provider} />
            <div className="mt-1 border-t py-1.5">
              <Button
                type="button"
                variant="ghost"
                className="-mx-1.5 px-1.5 font-normal"
                onClick={() => {
                  setIsOpen(false);
                  apps.openSettings(null, trigger.current);
                }}
              >
                <PlusIcon aria-hidden="true" className="text-muted-foreground" />
                {thread?.connections.length === 0 ? "Connect an app" : "Connect another app"}
              </Button>
            </div>
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}

/**
 * Says so when the thread's agent also has one of these apps by itself, where turning it off
 * here changes nothing. Read only while the list is open.
 */
function OwnCopiesNote({
  apps: { scope, project, thread },
  provider,
}: {
  readonly apps: StudioApps;
  readonly provider: StudioProvider;
}) {
  const chatId = useStudioStore((s) => s.selectedChatId);
  const codebaseId = useStudioStore((s) => s.newChatCodebaseId);
  const projectId = project?.projectId ?? null;
  // Main looks only for those of this workspace, and the person can add one to it from elsewhere.
  const lookedFor = (thread?.connections ?? [])
    .flatMap((one) => (one.isOutsideWorkspace ? [] : [one.connectionId]))
    .toSorted()
    .join(" ");
  const place = useMemo(
    () =>
      lookedFor === ""
        ? null
        : chatId === null
          ? { kind: "new_thread" as const, provider, projectId, codebaseId }
          : { kind: "thread" as const, provider, chatId },
    [lookedFor, provider, chatId, projectId, codebaseId],
  );
  const copies = useOwnCopies(scope, place);
  const nameOf = (connectionId: string) =>
    thread?.connections.find((one) => one.connectionId === connectionId)?.name;
  return (
    <OwnCopiesInThread
      scope={scope}
      copies={copies.filter(({ connectionId }) => nameOf(connectionId) !== undefined)}
      nameOf={nameOf}
    />
  );
}

function Heading({
  id,
  title,
  detail,
}: {
  readonly id: string;
  readonly title: string;
  readonly detail: string;
}) {
  return (
    <div className="flex shrink-0 flex-col gap-0.5 py-2">
      <p id={id} className="text-sm font-semibold text-foreground">
        {title}
      </p>
      <p className="text-detail text-muted-foreground">{detail}</p>
    </div>
  );
}

/**
 * For a button that goes once its work is done: if it still had the focus then, that moves to what
 * took its place in `place`. The person may have gone elsewhere since, and is left there.
 */
const useFocusInPlace = (place: RefObject<HTMLElement | null>, isDone: boolean) => {
  const held = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (held.current === null || held.current.isConnected) return;
    if (!document.activeElement?.contains(place.current)) held.current = null;
    else if (isDone) {
      held.current = null;
      place.current?.querySelector<HTMLElement>("button, [role=switch]")?.focus();
    }
  });
  return {
    onFocus: ({ currentTarget }: FocusEvent<HTMLElement>) => {
      held.current = currentTarget;
    },
    onBlur: ({ relatedTarget }: FocusEvent<HTMLElement>) => {
      // Without one the window lost the focus, and the button gets it back with it.
      if (relatedTarget !== null) held.current = null;
    },
  };
};

function Rows({
  apps,
  trigger,
  close,
}: {
  readonly apps: StudioApps;
  readonly trigger: RefObject<HTMLButtonElement | null>;
  readonly close: () => void;
}) {
  const { thread, error } = apps;
  const list = useRef<HTMLDivElement>(null);
  const keepFocus = useFocusInPlace(list, thread !== undefined || error !== null);
  return (
    <div ref={list} className="contents">
      <p role="status" className="text-detail text-foreground empty:hidden">
        {error === null ? null : withHiddenShown(error)}
      </p>
      {error !== null && thread === undefined ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="my-2 self-start"
          {...keepFocus}
          onClick={() => void apps.reload()}
        >
          Try again
        </Button>
      ) : null}
      {thread === undefined ? (
        error === null ? (
          <p className="py-2 text-detail text-muted-foreground">Reading your apps…</p>
        ) : null
      ) : thread.connections.length === 0 ? null : (
        <ul className="-mx-3.5 min-h-0 flex-1 overflow-y-auto px-3.5">
          {thread.connections.map((app) => (
            <Row
              key={app.connectionId}
              app={app}
              apps={apps}
              isNameTaken={thread.connections.some(
                (other) => other !== app && other.name === app.name,
              )}
              trigger={trigger}
              close={close}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

function Row({
  app,
  apps,
  isNameTaken,
  trigger,
  close,
}: {
  readonly app: ThreadConnection;
  readonly apps: StudioApps;
  readonly isNameTaken: boolean;
  readonly trigger: RefObject<HTMLButtonElement | null>;
  readonly close: () => void;
}) {
  const waitsFor = apps.waitsForNextMessage(app.connectionId);
  const nameId = useId();
  const lineId = useId();
  const { line, toggle, action } = appRowOf(app, {
    summary: summaryIn(apps.overview, app.connectionId),
    projectName: apps.project?.name ?? null,
    isNameTaken,
    laterFor: waitsFor === null ? null : studioProviderLabels[waitsFor],
  });
  const row = useRef<HTMLLIElement>(null);
  const isBusy = apps.isBusy(app.connectionId);
  const keepFocus = useFocusInPlace(row, !isBusy);
  const button = (label: string, onPress: () => Promise<void> | void) => (
    <Button
      type="button"
      variant="outline"
      size="sm"
      disabled={isBusy}
      focusableWhenDisabled
      aria-describedby={`${nameId} ${lineId}`}
      {...keepFocus}
      onClick={onPress}
    >
      {label}
    </Button>
  );
  return (
    <li ref={row} className="flex min-h-14 items-center gap-3 py-2">
      <ConnectionMark appId={app.appId} size="small" />
      <RowWords
        title={<bdi>{app.name}</bdi>}
        titleId={nameId}
        detail={<bdi>{withHiddenShown(line)}</bdi>}
        detailId={lineId}
      />
      {action === null
        ? null
        : action === "add"
          ? button("Add here", () => apps.addHere(app))
          : action === "try_again"
            ? button("Try again", () => apps.tryAgain(app.connectionId))
            : action === "sign_in"
              ? button("Sign in", () => {
                  const opener = trigger.current;
                  close();
                  if (opener !== null) apps.signIn(app, opener);
                })
              : button(app.status === "needs_trust" ? "Check it" : "Change", () => {
                  close();
                  apps.openSettings(app.connectionId, trigger.current);
                })}
      {toggle === null ? null : (
        <Switch
          checked={app.isOn}
          unavailable={toggle === "locked"}
          aria-labelledby={nameId}
          aria-describedby={lineId}
          onCheckedChange={(isOn) => void apps.choose(app.connectionId, isOn)}
        />
      )}
    </li>
  );
}
