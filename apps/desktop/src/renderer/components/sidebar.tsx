/** The workspace's sidebar. It stays empty until there is a workspace to show. */
export function Sidebar() {
  return (
    <aside
      aria-label="Workspace"
      className="flex w-[264px] shrink-0 flex-col border-r border-sidebar-border bg-sidebar px-2 py-3.5"
    >
      <p className="px-2 text-sidebar-foreground">No workspace yet</p>
    </aside>
  );
}
