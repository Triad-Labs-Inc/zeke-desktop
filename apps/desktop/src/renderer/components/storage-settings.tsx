import { useEffect, useId } from "react";
import { useMainProcessView } from "../lib/useMainProcessView.ts";
import {
  getWorkspaceStorage,
  onWorkspaceStorageChanged,
  storageAmountsOf,
  storageLineOf,
  storagePercentOf,
  storageUsedWordsOf,
  workspaceStorageOf,
} from "../lib/workspaceStorage.ts";
import { SettingsCard, SettingsGroup } from "./settings-rows.tsx";
import { Progress } from "./ui/progress.tsx";

const refreshQuietly = () => {
  window.zeke.refreshWorkspaceStorage().catch((error: unknown) => {
    console.error("Could not read the workspace's storage again", error);
  });
};

/**
 * Settings › Messages' "Files" group, for owners and admins
 * (`canSeeStorage`; the server decides): how much of the workspace's file
 * storage its files hold, as a bar, "38.2 GB of 400 GB" and "9.6% used",
 * and how the pool is made, in a hairline card. While it is on screen the
 * main process reads the storage (`showWorkspaceStorage`), and again
 * whenever the window gets focus, so a person who deleted files elsewhere
 * sees it move.
 */
export function StorageSettings({
  accountId,
  workspaceId,
}: {
  accountId: string;
  workspaceId: string;
}) {
  const titleId = useId();
  const lineId = useId();
  const { view, act } = useMainProcessView(
    "workspace storage",
    getWorkspaceStorage,
    onWorkspaceStorageChanged,
  );

  useEffect(() => {
    void act(() => window.zeke.showWorkspaceStorage(true));
    window.addEventListener("focus", refreshQuietly);
    return () => {
      window.removeEventListener("focus", refreshQuietly);
      void window.zeke.showWorkspaceStorage(false).catch(() => {});
    };
  }, [act]);

  const ours = workspaceStorageOf(view, accountId, workspaceId);
  const storage = ours?.storage ?? null;
  const amounts = storage === null ? null : storageAmountsOf(storage);
  return (
    <SettingsGroup label="Files">
      <SettingsCard>
        <div className="flex items-baseline gap-4">
          <p id={titleId} className="min-w-0 flex-1 truncate text-sm/5 font-semibold">
            Workspace file storage
          </p>
          <p className="shrink-0 text-[13px]/[18px] text-muted-foreground">
            {amounts === null ? (
              ours?.status === "unreachable" ? (
                "Not available right now"
              ) : (
                "Loading…"
              )
            ) : (
              <>
                <span className="font-semibold text-foreground">{amounts.used}</span> of{" "}
                {amounts.limit}
              </>
            )}
          </p>
        </div>
        {storage === null || amounts === null ? null : (
          <>
            <Progress
              tone="meter"
              size="lg"
              value={storagePercentOf(storage)}
              aria-labelledby={titleId}
              aria-describedby={lineId}
              getValueLabel={() => `${amounts.used} of ${amounts.limit}`}
            />
            <div className="flex items-baseline gap-4 text-[13px]/[18px] text-muted-foreground">
              <p id={lineId} className="min-w-0 flex-1">
                {storageLineOf(storage)}
              </p>
              <p className="shrink-0">{storageUsedWordsOf(storage)}</p>
            </div>
          </>
        )}
      </SettingsCard>
    </SettingsGroup>
  );
}
