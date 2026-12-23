// esbuild bundles each stylesheet the page imports into its one `<style>`
// (`editor-web/build.js`); the import itself has no value.
declare module "*.css";

/** esbuild gives a font's file as its `data:` address (`build.js`). */
declare module "*.woff2" {
  const dataUrl: string;
  export default dataUrl;
}
