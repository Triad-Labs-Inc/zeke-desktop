import { buildEditorHtml } from "../editor-web/build.js";

/** Vitest's global setup: builds the doc editor's page, as Metro does when it starts. */
export default function setup() {
  buildEditorHtml();
}
