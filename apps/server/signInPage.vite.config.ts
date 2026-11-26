import { defineConfig } from "vite";

/**
 * THROWAWAY first-days check: bundles the desktop sign-in page's browser
 * script (`src/checks/auth/signInPage/desktopSignInScript.ts`) into one file.
 * The Worker serves `out/sign-in-page` as static assets (see `Server.ts`), so
 * run `pnpm --filter @zeke/server build` before `alchemy dev` or `alchemy plan`.
 */
export default defineConfig({
  // The bundle runs in a browser; nothing here reads public files.
  publicDir: false,
  build: {
    outDir: "out/sign-in-page",
    emptyOutDir: true,
    // Readable output, so the served script can be inspected.
    minify: false,
    rolldownOptions: {
      input: "src/checks/auth/signInPage/desktopSignInScript.ts",
      output: { entryFileNames: "desktop-sign-in.js" },
    },
  },
});
