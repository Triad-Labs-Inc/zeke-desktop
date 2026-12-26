import { zipOf } from "../src/main/studio/studioPptxPostProcess.ts";

/** What a small Word file has beside its text, as Word lays it out. */
export interface WordFileParts {
  readonly styles?: string;
  readonly numbering?: string;
  readonly header?: string;
  readonly footer?: string;
  /** Where each link goes, by its id. */
  readonly links?: Readonly<Record<string, string>>;
  /** Each picture's file name and bytes, by its id. */
  readonly pictures?: Readonly<Record<string, readonly [string, Uint8Array]>>;
  readonly files?: ReadonlyArray<readonly [string, Uint8Array]>;
}

const namespaces = ["w", "r", "wp", "a", "pic", "mc", "wps", "v", "m", "c", "w14"]
  .map((name) => `xmlns:${name}="urn:${name}"`)
  .join(" ");
const encode = (text: string) => new TextEncoder().encode(text);
const types = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

/** A Word file with `body` as its text: the XML Word writes, not this app's writer's. */
export const wordFile = (body: string, parts: WordFileParts = {}): Promise<Uint8Array> => {
  const { styles, numbering, header, footer, links = {}, pictures = {}, files = [] } = parts;
  const beside = { styles, numbering, header, footer };
  const roots = { styles: "styles", numbering: "numbering", header: "hdr", footer: "ftr" };
  const names = ["styles", "numbering", "header", "footer"] as const;
  const present = names.filter((name) => beside[name] !== undefined);
  const relationships = [
    ...present.map(
      (name) => `<Relationship Id="${name}" Type="${types}/${name}" Target="${name}.xml"/>`,
    ),
    ...Object.entries(links).map(
      ([id, target]) =>
        `<Relationship Id="${id}" Type="${types}/hyperlink" Target="${target}" TargetMode="External"/>`,
    ),
    ...Object.entries(pictures).map(
      ([id, [name]]) => `<Relationship Id="${id}" Type="${types}/image" Target="media/${name}"/>`,
    ),
  ];
  return zipOf([
    [
      "_rels/.rels",
      encode(
        `<Relationships><Relationship Id="main" Type="${types}/officeDocument" Target="word/document.xml"/></Relationships>`,
      ),
    ],
    [
      "word/document.xml",
      encode(
        `<?xml version="1.0"?><w:document ${namespaces}><w:body>${body}</w:body></w:document>`,
      ),
    ],
    [
      "word/_rels/document.xml.rels",
      encode(`<Relationships>${relationships.join("")}</Relationships>`),
    ],
    ...present.map(
      (name) =>
        [
          `word/${name}.xml`,
          encode(`<w:${roots[name]} ${namespaces}>${beside[name] ?? ""}</w:${roots[name]}>`),
        ] as const,
    ),
    ...Object.values(pictures).map(([name, bytes]) => [`word/media/${name}`, bytes] as const),
    ...files,
  ]);
};
