import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../styles.css";
import { AudienceView } from "./audience-view.tsx";
import { PresenterView } from "./presenter-view.tsx";

// Presenter view's two windows load this page, each with its own preload:
// the global it finds says which window it is.
const root = document.getElementById("root");
if (root === null) {
  throw new Error("The page has no #root element");
}

const presenter = window.zekePresenter;
const audience = window.zekeAudience;
if (presenter !== undefined) {
  document.title = "Presenter view";
}

createRoot(root).render(
  <StrictMode>
    {presenter !== undefined ? (
      <PresenterView api={presenter} />
    ) : audience !== undefined ? (
      <AudienceView api={audience} />
    ) : null}
  </StrictMode>,
);
