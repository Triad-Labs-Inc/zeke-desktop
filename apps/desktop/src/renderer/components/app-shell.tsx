import { useAccounts } from "../lib/useAccounts.ts";
import { useWorkspaces } from "../lib/useWorkspaces.ts";
import { MainArea } from "./main-area.tsx";
import { Rail } from "./rail.tsx";
import { Sidebar } from "./sidebar.tsx";

/** The window's frame: rail, sidebar and main area side by side, filling the window. */
export function AppShell() {
  const accounts = useAccounts();
  const workspaces = useWorkspaces();
  return (
    <div className="flex h-screen overflow-hidden">
      <Rail accounts={accounts} workspaces={workspaces} />
      <Sidebar workspaces={workspaces} />
      <MainArea accounts={accounts} workspaces={workspaces} />
    </div>
  );
}
