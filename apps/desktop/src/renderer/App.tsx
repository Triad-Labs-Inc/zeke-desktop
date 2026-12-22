import { AppErrorBoundary } from "./components/app-error-boundary.tsx";
import { AppShell } from "./components/app-shell.tsx";

export function App() {
  return (
    <AppErrorBoundary>
      <AppShell />
    </AppErrorBoundary>
  );
}
