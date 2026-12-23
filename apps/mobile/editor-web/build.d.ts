/** The names the app imports its WebView pages by. */
export type EditorPageName = "virtual:doc-editor-html" | "virtual:board-editor-html";
export declare const editorPageNames: ReadonlyArray<EditorPageName>;
/** Builds the page of that name and writes its module; answers the file's path. */
export declare const buildEditorHtml: (name: EditorPageName) => string;
