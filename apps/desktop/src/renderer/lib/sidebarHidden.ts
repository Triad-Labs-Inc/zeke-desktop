import { createContext } from "react";

/** Whether the sidebar's column is out of sight. What only it says must then show elsewhere. */
export const SidebarHiddenContext = createContext(false);

/** The title bar's button that brings the sidebar back: it has the focus when what had it is hidden. */
export const focusSidebarToggle = () => {
  document.querySelector<HTMLElement>("[data-sidebar-toggle]")?.focus();
};
