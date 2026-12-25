/** Reads a value out of parsed JSON, or undefined where the path does not exist. */
export const at = (value: unknown, ...keys: ReadonlyArray<string>): unknown =>
  keys.reduce<unknown>(
    (inner, key) =>
      typeof inner === "object" && inner !== null
        ? Object.getOwnPropertyDescriptor(inner, key)?.value
        : undefined,
    value,
  );

export const numberAt = (value: unknown, ...keys: ReadonlyArray<string>): number | null => {
  const found = at(value, ...keys);
  return typeof found === "number" ? found : null;
};

export const stringAt = (value: unknown, ...keys: ReadonlyArray<string>): string | null => {
  const found = at(value, ...keys);
  return typeof found === "string" ? found : null;
};
