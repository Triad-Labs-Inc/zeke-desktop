import {
  checkGeneratedUi,
  type GeneratedUiComponentDefinition,
  generatedUiComponents,
  type GeneratedUiPropRule,
  type GeneratedUiSpec,
} from "@zeke/shared/generatedUi";
import { generatedUiGuideExamples } from "@zeke/shared/generatedUiGuide";
import { describe, expect, it } from "vitest";
import { catalogAccepts, catalogComponentNames } from "../src/renderer/lib/generatedUi/catalog.ts";

// The shared rules and json-render's catalog are two readers of one table.
// Each value below goes to both, and they must say the same.

const option = (label: string, previews: boolean) =>
  previews ? { label, preview: { kind: "text", text: "Hello" } } : { label };

const goodValue = (rule: GeneratedUiPropRule): unknown => {
  switch (rule.kind) {
    case "id":
      return "a";
    case "text":
      return "Words";
    case "number":
      return 1;
    case "boolean":
      return true;
    case "options":
      break;
  }
  return [option("x", rule.previews), option("y", rule.previews)];
};

const image = { kind: "image", fileId: "file_1", versionNumber: 1 };

/** Values at and past each edge of a rule. */
const triedValues = (rule: GeneratedUiPropRule): ReadonlyArray<unknown> => {
  const wrongKinds = [null, 7, "7", true, [], {}, { $state: "/a" }, { $template: "${/a}" }];
  switch (rule.kind) {
    case "id":
      return [...wrongKinds, "", "a-b_1", "1a", "a/b", "a b"];
    case "text":
      return [...wrongKinds, "", "  ", "x".repeat(rule.max), "x".repeat(rule.max + 1)];
    case "number":
      return [...wrongKinds, -2.5];
    case "boolean":
      return [...wrongKinds, false];
    case "options":
      break;
  }
  const first = option("x", rule.previews);
  const listOf = (count: number) =>
    Array.from({ length: count }, (_, index) => option(`o${index}`, rule.previews));
  const withFirst = (more: object) => [{ ...first, ...more }, option("y", rule.previews)];
  return [
    ...wrongKinds,
    listOf(rule.min),
    listOf(rule.min - 1),
    listOf(rule.max),
    listOf(rule.max + 1),
    withFirst({ note: "Why" }),
    withFirst({ note: "" }),
    withFirst({ note: "x".repeat(201) }),
    withFirst({ label: "x".repeat(201) }),
    withFirst({ href: "https://example.com" }),
    withFirst({ preview: undefined }),
    withFirst({ preview: { kind: "code", code: "x" } }),
    withFirst({ preview: { kind: "code", text: "x" } }),
    withFirst({ preview: { kind: "text", text: "x".repeat(401) } }),
    withFirst({ preview: { kind: "html", html: "x" } }),
    withFirst({ preview: image }),
    withFirst({ preview: { ...image, alt: "A page" } }),
    withFirst({ preview: { ...image, fileId: "https://example.com/a.png" } }),
    withFirst({ preview: { ...image, versionNumber: 1.5 } }),
    withFirst({ preview: { ...image, url: "https://example.com/a.png" } }),
  ];
};

const definitions: ReadonlyArray<[string, GeneratedUiComponentDefinition]> =
  Object.entries(generatedUiComponents);

const goodProps = ({ props }: GeneratedUiComponentDefinition) =>
  Object.fromEntries(
    Object.entries(props)
      // Left out: min against max is a rule between props, which only the shared rules have.
      .filter(([, rule]) => rule.kind !== "number")
      .map(([name, rule]) => [name, goodValue(rule)]),
  );

/** A layout as it arrives: read back from JSON, with nothing checked yet. */
const arrived = (value: unknown): GeneratedUiSpec =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the broken ones are what is tried
  JSON.parse(JSON.stringify(value)) as GeneratedUiSpec;

/** One component beside a question. */
const specWith = (
  type: string,
  { role }: Pick<GeneratedUiComponentDefinition, "role">,
  props: object,
) => {
  const other = {
    type: "TextField",
    props: { id: "other", label: "Q", optional: false },
    children: [],
  };
  return arrived({
    root: "root",
    elements:
      role === "layout"
        ? { root: { type, props, children: ["other"] }, other }
        : {
            root: { type: "Stack", props: {}, children: ["part", "other"] },
            part: { type, props, children: [] },
            other,
          },
  });
};

const bothSay = (spec: GeneratedUiSpec) => ({
  rules: checkGeneratedUi(spec).ok,
  catalog: catalogAccepts(spec),
});

describe("the catalog and the shared rules", () => {
  it("name the same components", () => {
    expect(catalogComponentNames).toEqual(definitions.map(([name]) => name));
    expect(bothSay(specWith("Button", { role: "content" }, {}))).toEqual({
      rules: false,
      catalog: false,
    });
  });

  it.each(definitions)("agree on %s, on every prop and at every limit", (type, definition) => {
    const props = goodProps(definition);
    expect(bothSay(specWith(type, definition, props))).toEqual({ rules: true, catalog: true });
    expect(bothSay(specWith(type, definition, { ...props, onPress: "send" }))).toEqual({
      rules: false,
      catalog: false,
    });
    for (const [name, rule] of Object.entries(definition.props)) {
      // A boolean left out takes its default, which the catalog then sees.
      const left = rule.kind === "boolean" ? [] : [undefined];
      for (const value of [...triedValues(rule), ...left]) {
        const { rules, catalog } = bothSay(specWith(type, definition, { ...props, [name]: value }));
        expect({ name, value, catalog }).toEqual({ name, value, catalog: rules });
      }
    }
  });

  it("both take the guide's examples, once checked", () => {
    for (const example of generatedUiGuideExamples) {
      const check = checkGeneratedUi(example);
      expect(check.ok && catalogAccepts(check.spec)).toBe(true);
    }
  });
});
