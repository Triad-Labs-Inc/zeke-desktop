import { MainArea } from "./main-area.tsx";
import { Rail } from "./rail.tsx";
import { Sidebar } from "./sidebar.tsx";

/** The window's frame: rail, sidebar and main area side by side, filling the window. */
export function AppShell() {
  return (
    <div className="flex h-screen overflow-hidden">
      <Rail />
      <Sidebar />
      <MainArea />
    </div>
  );
}
