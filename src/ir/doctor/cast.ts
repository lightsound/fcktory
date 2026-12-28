import { reviewPairs } from "../independence.ts";
import type { CliKind, EdgeIR, NodeIR, RepoPolicy, RoleBinding, Vendor } from "../types.ts";
import { isPlainObject, type Report, type Shaped } from "./shape.ts";

const VENDOR_CLI: Readonly<Record<Vendor, CliKind>> = {
  anthropic: "claude",
  openai: "codex",
  google: "agy",
  cognition: "devin",
};

const flattenBindings = (
  binding?: RoleBinding,
  visited: Set<RoleBinding> = new Set(),
): ReadonlyArray<RoleBinding> => {
  if (!isPlainObject(binding) || visited.has(binding as unknown as RoleBinding)) return [];
  visited.add(binding);
  return [binding, ...flattenBindings(binding.fallback, visited)];
};

export const checkCast = (
  safeCast: Readonly<Record<string, RoleBinding>>,
  safePolicy: RepoPolicy,
  add: Report,
): void => {
  const subAccountsByVendor = new Map<Vendor, Set<string>>();
  const disallowed = new Set<Vendor>(
    Array.isArray(safePolicy.disallowVendors) ? safePolicy.disallowVendors : undefined,
  );

  for (const [role, rootBinding] of Object.entries(safeCast)) {
    for (const binding of flattenBindings(rootBinding)) {
      if (VENDOR_CLI[binding.vendor] !== binding.cli) {
        add({
          code: "VENDOR_CLI_MISMATCH",
          message: `role '${role}' pairs vendor '${binding.vendor}' with cli '${binding.cli}'`,
        });
      }
      if (binding.authProfile === "subscription") {
        const accounts = subAccountsByVendor.get(binding.vendor) ?? new Set<string>();
        accounts.add(binding.accountId);
        subAccountsByVendor.set(binding.vendor, accounts);
        if (safePolicy.visibility === "public" && safePolicy.startedBy !== "owner") {
          add({
            code: "PUBLIC_REPO_SUBSCRIPTION_FORBIDDEN",
            message: `role '${role}' uses subscription authProfile on a public repo; if you, its owner, start this run yourself on your own machine, say so with policy.startedBy "owner"`,
          });
        }
      }
      if (safePolicy.requireZdr === true && binding.zdrVerified !== true) {
        add({
          code: "ZDR_REQUIRED",
          message: `role '${role}' (${binding.vendor}) lacks zdrVerified: true`,
        });
      }
      if (disallowed.has(binding.vendor)) {
        add({
          code: "DISALLOWED_VENDOR",
          message: `role '${role}' uses disallowed vendor '${binding.vendor}'`,
        });
      }
    }
  }

  for (const [vendor, accounts] of subAccountsByVendor) {
    if (accounts.size > 1) {
      add({
        code: "MULTIPLE_SUBSCRIPTION_ACCOUNTS",
        message: `vendor '${vendor}' has ${accounts.size} subscription accounts (1 vendor = 1 account)`,
      });
    }
  }
};

/** Every AI has a role in the cast, and no review shares a vendor with what it reviews. */
export const checkReviewers = (
  { validNodes, validEdges, validLoops, validPars, validMaps }: Shaped,
  validBackEdges: ReadonlyArray<EdgeIR>,
  safeCast: Readonly<Record<string, RoleBinding>>,
  safePolicy: RepoPolicy,
  add: Report,
): void => {
  const aiNodes = Object.values(validNodes).filter(
    (n): n is Extract<NodeIR, { readonly kind: "ai" }> => n.kind === "ai",
  );
  for (const node of aiNodes) {
    if (!Object.hasOwn(safeCast, node.role)) {
      add({
        code: "UNBOUND_ROLE",
        message: `ai node '${node.id}' references unbound role '${node.role}'`,
        nodeId: node.id,
      });
    }
  }

  // Only the exact word loosens it: anything else asks for another vendor (m4-quota-switch.md §4).
  if (safePolicy.reviewIndependence !== "context") {
    const usable = validEdges.filter((e) => !e.isBackEdge || validBackEdges.includes(e));
    const around = {
      loops: Object.values(validLoops),
      pars: Object.values(validPars),
      maps: Object.values(validMaps),
    };
    for (const { producer, reviewer, inTurn, leftBy } of reviewPairs(aiNodes, usable, around)) {
      const makers = new Set(flattenBindings(safeCast[producer.role]).map((b) => b.vendor));
      const overlap = flattenBindings(safeCast[reviewer.role]).find((b) => makers.has(b.vendor));
      if (overlap !== undefined) {
        const maker = `'${producer.id}' (${producer.role})`;
        const council = `${reviewer.station === "council_room" ? "council" : "review"} '${reviewer.id}' (${reviewer.role})`;
        const part = (kind: "par" | "map") => (kind === "par" ? "branch" : "item");
        const how =
          inTurn !== undefined
            ? `${council} runs after ${maker} in ${inTurn.kind} '${inTurn.id}' (maxConcurrent 1: a later ${part(inTurn.kind)} reviews the files earlier ones wrote), and they `
            : leftBy !== undefined
              ? `${council} runs once ${leftBy.kind} '${leftBy.id}' is left by ${leftBy.kind === "par" ? "a" : "an"} ${part(leftBy.kind)} beside ${maker} and ${producer.workspace === "write_exclusive" ? "reviews the files it wrote" : "reads the answer it submitted"}, and they `
              : `upstream ${maker} and ${council} `;
        add({
          code: "VENDOR_INDEPENDENCE_VIOLATION",
          message: `${how}share vendor '${overlap.vendor}'`,
          nodeId: reviewer.id,
        });
      }
    }
  }
};
