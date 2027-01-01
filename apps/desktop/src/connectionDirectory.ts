import type { ConnectionToolGroup } from "@zeke/shared/connectionRules";

/**
 * The apps Zeke lists in Settings › Connections: how to reach each, and what
 * Zeke knows of its tools. Plain data, for main and the window alike. Zeke
 * sorts each tool itself; an app's own hints never do.
 */

export interface DirectoryTool {
  /** The app's own name for it. */
  readonly name: string;
  /** What people read. */
  readonly title: string;
  readonly group: ConnectionToolGroup;
}

export const directoryCategories = [
  "Plan and write",
  "Build and fix",
  "Customers",
  "Meetings and research",
] as const;
export type DirectoryCategory = (typeof directoryCategories)[number];

export interface DirectoryApp {
  readonly appId: string;
  readonly name: string;
  readonly maker: string;
  readonly url: string;
  /** Only a ready app is shown: its sign-in and tools were tried with Zeke. */
  readonly isReady: boolean;
  /** The month Zeke tried it, such as "December 2026". */
  readonly checkedIn: string;
  readonly category: DirectoryCategory;
  /** The line under its name in the list. */
  readonly summary: string;
  /** What an agent gets from it, in a sentence. */
  readonly about: string;
  /** One thing agents read there, with its article: "A design". */
  readonly thing: string;
  /** What each group's tools are about, such as "issues, projects and comments". */
  readonly topics: Readonly<Partial<Record<ConnectionToolGroup, string>>>;
  readonly tryAsking: ReadonlyArray<string>;
  /** The app itself can refuse changes, so the person may choose "Look up only". */
  readonly canLimitToReading: boolean;
  readonly tools: ReadonlyArray<DirectoryTool>;
}

const sorted = (
  group: ConnectionToolGroup,
  titles: Readonly<Record<string, string>>,
): ReadonlyArray<DirectoryTool> =>
  Object.entries(titles).map(([name, title]) => ({ name, title, group }));

const paper: DirectoryApp = {
  appId: "paper",
  name: "Paper",
  maker: "Paper",
  url: "https://mcp.paper.design",
  isReady: true,
  checkedIn: "December 2026",
  category: "Plan and write",
  summary: "Read and draw designs",
  about:
    "Your agents can read the exact sizes, colors and words of a design, and draw new screens beside it.",
  thing: "A design",
  topics: {
    read: "files, designs, styles, images and comments",
    delete: "layers, files and folders",
  },
  tryAsking: [
    "“Build the settings screen from this design.”",
    "“Draw a dark version of this page.”",
  ],
  canLimitToReading: false,
  tools: [
    ...sorted("read", {
      list_resources: "List files and folders",
      get_basic_info: "Look over a file",
      get_selection: "See what is selected",
      get_children: "List the layers inside a layer",
      get_tree_summary: "Read how layers are nested",
      get_node_info: "Read a layer’s details",
      find_nodes: "Find layers",
      get_screenshot: "Take a picture of a layer",
      get_computed_styles: "Read a layer’s styles",
      get_fill_image: "Read an image",
      get_font_family_info: "Look up a font",
      get_tokens: "Read design tokens",
      get_jsx: "Read a design as code",
      get_jsx_component: "Read a component’s code",
      export: "Export images and video",
      export_combined_pdf: "Export a PDF",
      export_jsx: "Export a design as code",
      export_jsx_component: "Export a component as code",
      get_guide: "Read Paper’s guides",
      list_comment_threads: "List comments",
      get_comment_thread: "Read a comment thread",
      list_comment_thread_authors: "List who commented",
    }),
    ...sorted("write", {
      write_jsx: "Draw on a page",
      update_styles: "Change styles",
      set_text_content: "Change text",
      create_artboard: "Create an artboard",
      create_page: "Create a page",
      create_file: "Create a file",
      create_folder: "Create a folder",
      open_file: "Open a file",
      duplicate_nodes: "Duplicate layers",
      move_nodes: "Move layers",
      rename_nodes: "Rename layers",
      arrange_pages: "Arrange pages",
      update_pages: "Rename pages",
      move_resources: "Move files and folders",
      rename_resource: "Rename a file or folder",
      unarchive_resources: "Restore files and folders",
      write_jsx_component: "Write a component",
      update_props: "Change a component’s settings",
      reset_instance: "Reset a component’s changes",
      set_component_link: "Link a component to code",
      create_tokens: "Create design tokens",
      set_tokens: "Change design tokens",
      set_comment_thread_status: "Resolve or reopen a comment",
      finish_working_on_nodes: "Say that it is done drawing",
    }),
    ...sorted("delete", {
      delete_nodes: "Delete layers",
      archive_resources: "Archive files and folders",
    }),
  ],
};

export const connectionDirectory: ReadonlyArray<DirectoryApp> = [paper];

export const readyApps: ReadonlyArray<DirectoryApp> = connectionDirectory.filter(
  (app) => app.isReady,
);
