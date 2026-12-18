/**
 * Main reads prose docs with @zeke/doc-format, whose node schema also
 * parses pasted HTML (in the window only). Main type-checks those sources
 * without the DOM library, whose `WebSocket` and `Response` would clash
 * with Node's, so this declares the members its parsers touch.
 */
interface HTMLElement {
  getAttribute(qualifiedName: string): string | null;
  readonly style?: { readonly textAlign?: string };
}
