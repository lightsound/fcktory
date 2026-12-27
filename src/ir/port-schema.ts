import { JsonSchema, Schema, SchemaRepresentation } from "effect";

/*
 * The one rule for port schemas: what compilePortSchema compiles. The
 * execution store and the MCP broker compile with it, and doctor refuses
 * before a run any port schema it cannot compile (portSchemaError).
 */

const VALID_JSON_TYPES = new Set([
  "null",
  "boolean",
  "object",
  "array",
  "number",
  "integer",
  "string",
]);

const SUBSCHEMA_OBJECTS = ["properties", "$defs", "definitions", "patternProperties"] as const;
const SUBSCHEMA_ARRAYS = ["allOf", "anyOf", "oneOf", "prefixItems"] as const;
const SUBSCHEMA_KEYS = ["additionalProperties", "items", "propertyNames"] as const;
const NUMERIC_KEYWORDS = [
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "minItems",
  "maxItems",
  "minProperties",
  "maxProperties",
] as const;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Only `#/$defs/Name` refs compile. A resolvable `#/definitions/Name` ref is refused here, in
 * the converter's own words, because the converter never looks inside definitions that
 * nothing refers to (fourth audit F1).
 */
const resolveRef = (ref: string, root: Record<string, unknown>): string | undefined => {
  for (const [prefix, containerKey] of [
    ["#/$defs/", "$defs"],
    ["#/definitions/", "definitions"],
  ] as const) {
    if (!ref.startsWith(prefix)) continue;
    const name = ref.slice(prefix.length);
    const container = root[containerKey];
    if (!(name.length > 0 && isPlainObject(container) && Object.hasOwn(container, name))) {
      return `unresolved $ref: ${ref}`;
    }
    return containerKey === "$defs"
      ? undefined
      : `Unsupported $ref ${JSON.stringify(ref)}. Use "#/$defs/Name".`;
  }
  return `unsupported $ref: ${ref}`;
};

const checkKeywords = (
  node: Record<string, unknown>,
  doc: Record<string, unknown>,
): string | undefined => {
  if (node.$dynamicRef !== undefined) return "unsupported JSON Schema keyword: $dynamicRef";
  if (node.$ref !== undefined) {
    if (typeof node.$ref !== "string") return "$ref must be a string";
    const refErr = resolveRef(node.$ref, doc);
    if (refErr !== undefined) return refErr;
  }
  if (
    node.required !== undefined &&
    (!Array.isArray(node.required) || !node.required.every((item) => typeof item === "string"))
  ) {
    return "required must be an array of strings";
  }
  if (node.enum !== undefined && (!Array.isArray(node.enum) || node.enum.length === 0)) {
    return "enum must be a non-empty array";
  }
  if (node.pattern !== undefined) {
    if (typeof node.pattern !== "string") return "pattern must be a string";
    try {
      new RegExp(node.pattern, "u");
    } catch {
      return `invalid pattern: ${node.pattern}`;
    }
  }
  for (const key of NUMERIC_KEYWORDS) {
    const value = node[key];
    if (value !== undefined && !Number.isFinite(value)) return `${key} must be a finite number`;
  }
  if (
    node.multipleOf !== undefined &&
    (!Number.isFinite(node.multipleOf) || (node.multipleOf as number) <= 0)
  ) {
    return "multipleOf must be a positive finite number";
  }
  if (node.uniqueItems !== undefined && typeof node.uniqueItems !== "boolean") {
    return "uniqueItems must be a boolean";
  }
  return undefined;
};

const checkSubschema = (node: unknown, root?: Record<string, unknown>): string | undefined => {
  if (!isPlainObject(node)) return "port schema must be an object";
  const doc = root ?? node;
  if (node.type !== undefined) {
    const types = Array.isArray(node.type) ? node.type : [node.type];
    if (types.length === 0 || !types.every((t) => VALID_JSON_TYPES.has(t as string))) {
      return `unsupported JSON Schema type: ${JSON.stringify(node.type)}`;
    }
  }
  const keywordErr = checkKeywords(node, doc);
  if (keywordErr !== undefined) return keywordErr;
  if (node.not !== undefined) {
    const err = checkSubschema(node.not, doc);
    if (err !== undefined) return err;
  }
  for (const key of SUBSCHEMA_OBJECTS) {
    const map = node[key];
    if (map === undefined) continue;
    if (!isPlainObject(map)) return `${key} must be an object`;
    for (const name of Object.keys(map).toSorted()) {
      const err = checkSubschema(map[name], doc);
      if (err !== undefined) return err;
    }
  }
  for (const key of SUBSCHEMA_ARRAYS) {
    const list = node[key];
    if (list === undefined) continue;
    if (!Array.isArray(list)) return `${key} must be an array`;
    for (const child of list) {
      const err = checkSubschema(child, doc);
      if (err !== undefined) return err;
    }
  }
  for (const key of SUBSCHEMA_KEYS) {
    const child = node[key];
    if (child !== undefined && typeof child !== "boolean") {
      const err = checkSubschema(child, doc);
      if (err !== undefined) return err;
    }
  }
  return undefined;
};

/**
 * A copy of a JSON value with every object's keys in code-unit order; arrays keep their order.
 * It walks with an explicit stack, so annotation data of any depth (`x-…`, `examples`) is copied
 * without overflowing the call stack (fourth audit F2).
 */
const canonicalKeys = (value: unknown): unknown => {
  const result: { value?: unknown } = {};
  const work: Array<{ readonly from: unknown; readonly put: (copy: unknown) => void }> = [
    { from: value, put: (copy) => (result.value = copy) },
  ];
  while (work.length > 0) {
    const { from, put } = work.pop()!;
    if (Array.isArray(from)) {
      const copy: Array<unknown> = Array.from({ length: from.length });
      put(copy);
      from.forEach((item, i) => work.push({ from: item, put: (c) => (copy[i] = c) }));
    } else if (isPlainObject(from)) {
      const copy: Record<string, unknown> = {};
      put(copy);
      for (const key of Object.keys(from).toSorted()) {
        // defineProperty keeps the key order and makes `__proto__` an own key, not the prototype.
        Object.defineProperty(copy, key, { value: undefined, enumerable: true, writable: true });
        work.push({ from: from[key], put: (c) => (copy[key] = c) });
      }
    } else {
      put(from);
    }
  }
  return result.value;
};

/**
 * Validates and compiles one port's Draft 2020-12 JSON Schema into an Effect codec. The
 * converter sees the keys in code-unit order, so which keyword it refuses first (and so the
 * reason) does not depend on the order the schema declares them in.
 */
export const compilePortSchema = (schema: unknown): Schema.Codec<unknown> => {
  const err = checkSubschema(schema);
  if (err !== undefined) throw new Error(err);
  return SchemaRepresentation.fromJsonSchemaDocument(
    JsonSchema.fromSchemaDraft2020_12(canonicalKeys(schema) as JsonSchema.JsonSchema),
    { patterns: "apply" },
  ) as Schema.Codec<unknown>;
};

/** Why `compilePortSchema` refuses `schema`, or undefined when it compiles. */
export const portSchemaError = (schema: unknown): string | undefined => {
  try {
    compilePortSchema(schema);
    return undefined;
  } catch (error) {
    return String(error);
  }
};
