import {
  type GeneratedUiComponentDefinition,
  generatedUiComponents,
  generatedUiOptionRules,
  generatedUiPreviewRules,
  type GeneratedUiPropRule,
  type GeneratedUiSpec,
} from "@zeke/shared/generatedUi";
import { defineCatalog, schema, z } from "./jsonRender.ts";

/**
 * json-render's catalog of the approved components, read off the table in
 * `@zeke/shared/generatedUi`. It has no actions: Send and Skip are the
 * form's own buttons, outside what json-render draws.
 */

const textSchema = (rule: { readonly max: number; readonly optional?: true }) => {
  const text = z.string().max(rule.max).regex(/\S/);
  return rule.optional === true ? text.optional() : text;
};

const previewSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("text"),
    text: textSchema(generatedUiPreviewRules.text.text),
  }),
  z.strictObject({
    kind: z.literal("code"),
    code: textSchema(generatedUiPreviewRules.code.code),
  }),
  z.strictObject({
    kind: z.literal("image"),
    fileId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
    versionNumber: z.int().min(1).max(999_999_999),
    alt: textSchema(generatedUiPreviewRules.image.alt),
  }),
]);

const optionShape = {
  label: textSchema(generatedUiOptionRules.label),
  note: textSchema(generatedUiOptionRules.note),
};

const propSchema = (rule: GeneratedUiPropRule) => {
  switch (rule.kind) {
    case "id":
      return z.string().regex(/^[A-Za-z][A-Za-z0-9_-]*$/);
    case "text":
      return textSchema(rule);
    case "number":
      return z.number().optional();
    case "boolean":
      return z.boolean();
    case "options":
      break;
  }
  return z
    .array(
      rule.previews
        ? z.strictObject({ ...optionShape, preview: previewSchema })
        : z.strictObject(optionShape),
    )
    .min(rule.min)
    .max(rule.max);
};

const componentSchema = (definition: GeneratedUiComponentDefinition) => ({
  props: z.strictObject(
    Object.fromEntries(
      Object.entries(definition.props).map(([name, rule]) => [name, propSchema(rule)]),
    ),
  ),
  slots: definition.role === "layout" ? ["default"] : [],
  description: definition.about,
});

const components = Object.fromEntries(
  Object.entries(generatedUiComponents).map(([name, definition]) => [
    name,
    componentSchema(definition),
  ]),
);

const catalog = defineCatalog(schema, { components, actions: {} });

/** The components json-render knows. */
export const catalogComponentNames: ReadonlyArray<string> = catalog.componentNames;

/**
 * Whether the catalog takes a checked layout too. json-render's own check
 * lets an expression such as `{ "$state": … }` stand in for any prop, so
 * each component's props are held to their schema here as well.
 */
export const catalogAccepts = (spec: GeneratedUiSpec): boolean =>
  catalog.validate(spec).success &&
  Object.values(spec.elements).every(
    ({ type, props }) => components[type]?.props.safeParse(props).success === true,
  );
