import type { MarkType, NodeType, Schema } from "@tiptap/pm/model";

/** A JSON value whose object keys are sorted, so two can be deep-compared. */
export type SchemaDescriptionValue =
  | string
  | number
  | boolean
  | null
  | readonly SchemaDescriptionValue[]
  | { readonly [key: string]: SchemaDescriptionValue };

export type SchemaDescription = {
  readonly topNode: string;
  readonly nodes: readonly { readonly name: string; readonly spec: SchemaDescriptionValue }[];
  readonly marks: readonly {
    readonly name: string;
    readonly inclusive: boolean;
    readonly excludes: readonly string[];
    readonly spec: SchemaDescriptionValue;
  }[];
};

// Functions (parse and render hooks) cannot be compared; their presence
// can. Keys are sorted, `undefined` dropped.
const normalize = (value: unknown): SchemaDescriptionValue => {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value === "function") {
    return "[function]";
  }
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(normalize);
  }
  if (typeof value === "object") {
    const entries = Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return Object.fromEntries(entries.map(([key, entry]) => [key, normalize(entry)]));
  }
  // A bigint or a symbol: neither belongs in a schema spec.
  return typeof value === "bigint" ? value.toString() : "[symbol]";
};

const byName = <T extends { name: string }>(left: T, right: T) =>
  left.name < right.name ? -1 : left.name > right.name ? 1 : 0;

const describeNode = (type: NodeType) => ({ name: type.name, spec: normalize(type.spec) });

const describeMark = (type: MarkType, schema: Schema) => ({
  name: type.name,
  inclusive: type.spec.inclusive ?? true,
  excludes: Object.values(schema.marks)
    .filter((other) => type.excludes(other))
    .map((other) => other.name)
    .toSorted(),
  spec: normalize(type.spec),
});

/**
 * A comparable picture of `schema`: every node and mark by name, with its
 * whole spec (content, groups, attributes and their defaults, `inclusive`,
 * `excludes`). Two schemas that describe equal read and write the same docs.
 */
export const describeSchema = (schema: Schema): SchemaDescription => ({
  topNode: schema.topNodeType.name,
  nodes: Object.values(schema.nodes).map(describeNode).toSorted(byName),
  marks: Object.values(schema.marks)
    .map((type) => describeMark(type, schema))
    .toSorted(byName),
});
