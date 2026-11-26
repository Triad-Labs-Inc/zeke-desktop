import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { followSystemAppearance } from "./lib/systemAppearance.ts";
import "./styles.css";

// Set the light or dark class before the first render, so the window never flashes the wrong theme.
followSystemAppearance();

const root = document.getElementById("root");
if (root === null) {
  throw new Error("The page has no #root element");
}

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
