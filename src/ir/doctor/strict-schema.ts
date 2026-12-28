import { isPlainObject, isStringArray } from "./shape.ts";

const VALID_SCHEMA_TYPES = new Set([
  "object",
  "array",
  "string",
  "number",
  "integer",
  "boolean",
  "null",
]);

const REF_ALLOWED_KEYS = new Set([
  "$ref",
  "description",
  "title",
  "default",
  "examples",
  "$comment",
  "deprecated",
  "readOnly",
  "writeOnly",
  "$defs",
  "definitions",
  "$schema",
  "$id",
  "$anchor",
]);

const lookupRefTarget = (
  ref: string,
  root: Record<string, unknown>,
): { readonly target?: unknown; readonly error?: string } => {
  for (const [prefix, key] of [
    ["#/$defs/", "$defs"],
    ["#/definitions/", "definitions"],
  ] as const) {
    if (!ref.startsWith(prefix)) continue;
    const name = ref.slice(prefix.length);
    const defs = root[key];
    if (name.length > 0 && isPlainObject(defs) && Object.hasOwn(defs, name)) {
      return { target: defs[name] };
    }
    return { error: "unresolved $ref" };
  }
  return { error: "unresolved $ref" };
};

const checkDirectRefCycle = (
  startRef: string,
  root: Record<string, unknown>,
): string | undefined => {
  const visited = new Set<string>();
  let curRef: string | undefined = startRef;
  while (curRef !== undefined) {
    if (curRef === "#") return undefined;
    if (visited.has(curRef)) return "unconditional $ref cycle";
    visited.add(curRef);
    const resolved = lookupRefTarget(curRef, root);
    if (resolved.error !== undefined) return resolved.error;
    const nextRef = (resolved.target as { readonly $ref?: unknown } | null | undefined)?.$ref;
    curRef = typeof nextRef === "string" ? nextRef : undefined;
  }
  return undefined;
};

const checkStrictType = (typeVal: unknown): string | undefined => {
  if (typeof typeVal === "string") {
    return VALID_SCHEMA_TYPES.has(typeVal) ? undefined : `invalid schema type '${typeVal}'`;
  }
  if (Array.isArray(typeVal)) {
    if (typeVal.length === 0) return "type array must not be empty";
    if (!typeVal.every((t) => VALID_SCHEMA_TYPES.has(t as string))) {
      return "type array must contain valid JSON Schema types";
    }
    if (new Set(typeVal).size !== typeVal.length) {
      return "type array must not contain duplicates";
    }
    return undefined;
  }
  return "type must be a string or array of strings";
};

const checkStrictSubschema = (
  node: unknown,
  root: Record<string, unknown>,
  isRoot: boolean,
): string | undefined => {
  if (!isPlainObject(node)) return "schema must be an object";
  if (isRoot && node.type !== "object") return "root schema must have type: 'object'";
  if (node.patternProperties !== undefined) {
    return "patternProperties is not allowed in strict mode";
  }
  if (node.type !== undefined && node.anyOf !== undefined) {
    return "type and anyOf cannot be combined in strict mode";
  }
  if (node.oneOf !== undefined) return "oneOf is not allowed in strict mode";
  if (node.allOf !== undefined) return "allOf is not allowed in strict mode";
  if (node.not !== undefined) return "not is not allowed in strict mode";

  for (const key of ["$defs", "definitions"] as const) {
    const map = node[key];
    if (map === undefined) continue;
    if (!isPlainObject(map)) return `${key} must be an object`;
    for (const name of Object.keys(map).toSorted()) {
      const err = checkStrictSubschema(map[name], root, false);
      if (err !== undefined) return err;
    }
  }

  for (const key of ["anyOf", "prefixItems"] as const) {
    const list = node[key];
    if (list === undefined) continue;
    if (!Array.isArray(list)) return `${key} must be an array`;
    if (list.length === 0) return `${key} must not be empty`;
    for (const child of list) {
      const err = checkStrictSubschema(child, root, false);
      if (err !== undefined) return err;
    }
  }

  if (node.type !== undefined) {
    const typeErr = checkStrictType(node.type);
    if (typeErr !== undefined) return typeErr;
  }

  if (node.$ref !== undefined) {
    if (typeof node.$ref !== "string") return "unresolved $ref";
    for (const key of Object.keys(node).toSorted()) {
      if (!REF_ALLOWED_KEYS.has(key)) {
        return `$ref cannot coexist with sibling validation keyword '${key}'`;
      }
    }
    return checkDirectRefCycle(node.$ref, root);
  }

  const hasSpecifier =
    node.type !== undefined ||
    node.anyOf !== undefined ||
    Object.hasOwn(node, "enum") ||
    Object.hasOwn(node, "const");
  if (!hasSpecifier) {
    return "subschema must define type, anyOf, $ref, enum, or const";
  }

  if (Object.hasOwn(node, "enum")) {
    if (!Array.isArray(node.enum) || node.enum.length === 0) {
      return "enum must be a non-empty array";
    }
  }

  const isObjectSchema =
    node.type === "object" ||
    (Array.isArray(node.type) && node.type.includes("object")) ||
    node.properties !== undefined;
  if (isObjectSchema) {
    if (node.additionalProperties !== false) {
      return "object schema must set additionalProperties: false";
    }
    if (!isPlainObject(node.properties)) {
      return "properties must be an object";
    }
    if (node.required === undefined) return "object schema must define required";
    if (!isStringArray(node.required)) {
      return "required must be an array of strings";
    }
    const reqList = node.required;
    if (new Set(reqList).size !== reqList.length) {
      return "required must not contain duplicates";
    }
    const required = new Set(reqList);
    for (const propKey of Object.keys(node.properties).toSorted()) {
      const propSchema = node.properties[propKey];
      if (!required.has(propKey)) {
        return `property '${propKey}' must be listed in required`;
      }
      const err = checkStrictSubschema(propSchema, root, false);
      if (err !== undefined) return err;
    }
    for (const reqKey of reqList) {
      if (!Object.hasOwn(node.properties, reqKey)) {
        return `required key '${reqKey}' is not defined in properties`;
      }
    }
  } else if (node.additionalProperties !== undefined) {
    return "additionalProperties is only allowed on object schemas";
  }

  const isArraySchema =
    node.type === "array" ||
    (Array.isArray(node.type) && node.type.includes("array")) ||
    node.items !== undefined;
  if (isArraySchema) {
    if (node.items === undefined && node.prefixItems === undefined) {
      return "array schema must define items or prefixItems";
    }
    if (node.items !== undefined) {
      return checkStrictSubschema(node.items, root, false);
    }
  }

  return undefined;
};

/** Validates whether a JSON Schema satisfies OpenAI strict structured output rules. */
export const isStrictJsonSchema = (schema: unknown): string | undefined =>
  isPlainObject(schema) ? checkStrictSubschema(schema, schema, true) : "schema must be an object";
