import type { Obs, TransitionGraph } from "./walk.ts";

/*
 * Strong bisimulation minimization via partition refinement: merges states only when both their
 * observable predicates and future `(action, next-block)` transitions match, preserving all
 * safety invariants, deadlock freedom, and fair-termination liveness properties.
 */

export const minimizeGraph = (graph: TransitionGraph): TransitionGraph => {
  const n = graph.states.length;
  if (n === 0) return graph;

  const initIds = new Map<string, number>();
  let block = new Int32Array(n);
  for (let i = 0; i < n; i += 1) {
    const key = JSON.stringify(graph.states[i]!);
    const id = initIds.get(key) ?? initIds.size;
    initIds.set(key, id);
    block[i] = id;
  }
  let blockCount = initIds.size;

  for (;;) {
    const nextIds = new Map<string, number>();
    const nextBlock = new Int32Array(n);
    for (let i = 0; i < n; i += 1) {
      const sigSet = new Set(graph.transitions[i]!.map(([a, t]) => `${a}:${block[t]}`));
      const sig = `${block[i]}|${[...sigSet].toSorted().join(",")}`;
      const id = nextIds.get(sig) ?? nextIds.size;
      nextIds.set(sig, id);
      nextBlock[i] = id;
    }
    block = nextBlock;
    if (nextIds.size === blockCount) break;
    blockCount = nextIds.size;
  }

  const rep = new Int32Array(blockCount).fill(-1);
  for (let i = 0; i < n; i += 1) if (rep[block[i]!] === -1) rep[block[i]!] = i;

  const order = new Int32Array(blockCount).fill(-1);
  const queue: Array<number> = [block[0]!];
  order[block[0]!] = 0;
  for (let head = 0; head < queue.length; head += 1) {
    for (const [, target] of graph.transitions[rep[queue[head]!]!]!) {
      const tb = block[target]!;
      if (order[tb] === -1) {
        order[tb] = queue.length;
        queue.push(tb);
      }
    }
  }

  const states: Array<Obs> = [];
  const transitions: Array<Array<readonly [number, number]>> = [];
  for (const b of queue) {
    const oldRep = rep[b]!;
    states.push(graph.states[oldRep]!);
    const seen = new Set<string>();
    const edges: Array<readonly [number, number]> = [];
    for (const [actId, target] of graph.transitions[oldRep]!) {
      const nb = order[block[target]!]!;
      const key = `${actId}:${nb}`;
      if (!seen.has(key)) {
        seen.add(key);
        edges.push([actId, nb]);
      }
    }
    edges.sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]));
    transitions.push(edges);
  }

  return { states, transitions, actions: graph.actions, meta: graph.meta };
};
