import { portSchemaError } from "../port-schema.ts";
import { portsOfNode } from "../ports.ts";
import type { NodeIR } from "../types.ts";
import type { Report } from "./shape.ts";
import { isStrictJsonSchema } from "./strict-schema.ts";

export const checkNodeFields = (
  validNodes: Readonly<Record<string, NodeIR>>,
  add: Report,
): void => {
  for (const node of Object.values(validNodes)) {
    const raw = node as unknown as Record<string, unknown>;
    if (raw.secrets !== undefined) {
      add({
        code: "FORBIDDEN_NODE_FIELD",
        message: `node '${node.id}' must not contain secrets`,
        nodeId: node.id,
      });
    }
    if (node.kind !== "ship" && raw.capabilities !== undefined) {
      add({
        code: "FORBIDDEN_NODE_FIELD",
        message: `non-ship node '${node.id}' must not contain capabilities`,
        nodeId: node.id,
      });
    }
    if (
      raw.showsChange !== undefined &&
      (node.kind !== "ai" || node.workspace !== "readonly" || raw.showsChange !== true)
    ) {
      add({
        code: "INVALID_SHOWS_CHANGE",
        message: `node '${node.id}' may set showsChange: true only on a readonly ai node`,
        nodeId: node.id,
      });
    }
    if (raw.webSearch !== undefined && (node.kind !== "ai" || raw.webSearch !== true)) {
      add({
        code: "INVALID_WEB_SEARCH",
        message: `node '${node.id}' may set webSearch: true only on an ai node`,
        nodeId: node.id,
      });
    }
    if (node.kind === "ai") {
      const inputErr = isStrictJsonSchema(node.inputJsonSchema);
      if (inputErr !== undefined) {
        add({
          code: "STRICT_SCHEMA_INCOMPATIBLE",
          message: `node '${node.id}' inputJsonSchema is not OpenAI strict compatible: ${inputErr}`,
          nodeId: node.id,
        });
      }
    }
    if (node.kind !== "tool") {
      for (const port of portsOfNode(node)) {
        const schema: unknown = (node.portJsonSchemas as Readonly<Record<string, unknown>>)[port];
        const portErr = isStrictJsonSchema(schema);
        if (portErr !== undefined) {
          add({
            code: "STRICT_SCHEMA_INCOMPATIBLE",
            message: `node '${node.id}' port '${port}' schema is not OpenAI strict compatible: ${portErr}`,
            nodeId: node.id,
            port,
          });
          continue;
        }
        const compileErr = portSchemaError(schema);
        if (compileErr !== undefined) {
          add({
            code: "STRICT_SCHEMA_INCOMPATIBLE",
            message: `node '${node.id}' port '${port}' schema cannot be compiled for submissions: ${compileErr}`,
            nodeId: node.id,
            port,
          });
        }
      }
    }
  }
};
