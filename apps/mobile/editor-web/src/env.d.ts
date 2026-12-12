// esbuild bundles each stylesheet the page imports into its one `<style>`
// (`editor-web/build.js`); the import itself has no value.
declare module "*.css";
