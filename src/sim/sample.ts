/**
 * A value that fits a port's JSON Schema, for the simulator's AI to submit. A string
 * property named `value` carries the tree the AI worked on.
 */
export const sampleValueForSchema = (
  schema: Record<string, unknown>,
  root: Record<string, unknown>,
  treeSha: string,
  propName?: string,
): unknown => {
  if (typeof schema.$ref === "string") {
    const defs = root.$defs as Record<string, Record<string, unknown>>;
    return sampleValueForSchema(defs[schema.$ref.slice(8)]!, root, treeSha, propName);
  }
  if (Object.hasOwn(schema, "const")) return schema.const;
  if (Array.isArray(schema.enum)) return schema.enum[0];
  if (Array.isArray(schema.anyOf)) {
    const items = schema.anyOf as ReadonlyArray<Record<string, unknown>>;
    const branch = items.find((s) => s.type !== "null") ?? items[0]!;
    return sampleValueForSchema(branch, root, treeSha, propName);
  }
  const rawType = schema.type;
  const primaryType = Array.isArray(rawType)
    ? (rawType.find((t) => t !== "null") ?? rawType[0])
    : rawType;
  switch (primaryType) {
    case "object": {
      const props = schema.properties as Record<string, Record<string, unknown>>;
      return Object.fromEntries(
        Object.entries(props).map(([k, v]) => [k, sampleValueForSchema(v, root, treeSha, k)]),
      );
    }
    case "array":
      return Array.isArray(schema.prefixItems)
        ? (schema.prefixItems as ReadonlyArray<Record<string, unknown>>).map((item) =>
            sampleValueForSchema(item, root, treeSha),
          )
        : [];
    case "integer":
    case "number":
      return 1;
    case "boolean":
      return true;
    case "null":
      return null;
    default:
      return propName === "value" ? treeSha : "ok";
  }
};
