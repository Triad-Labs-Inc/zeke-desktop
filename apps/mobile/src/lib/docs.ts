/** What a doc action answers: its value, or one calm sentence saying why not. */
export type DocsAnswer<A> =
  | { readonly status: "done"; readonly value: A }
  | { readonly status: "error"; readonly message: string };
