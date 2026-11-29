import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { followSystemAppearance } from "./lib/systemAppearance.ts";
import { followTitleBar } from "./lib/titleBar.ts";
import "./styles.css";

// Set the light or dark class before the first render, so the window never flashes the wrong theme.
followSystemAppearance();
// Mark the title bar before the first render too, so the strip for macOS's
// traffic lights is there from the first paint.
followTitleBar();

const root = document.getElementById("root");
if (root === null) {
  throw new Error("The page has no #root element");
}

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
