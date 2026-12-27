import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import { BaseEdge, EdgeLabelRenderer, Handle, SolidFlow, useSolidFlow } from "@dschz/solid-flow";
import * as C from "../model/core.ts";
import * as F from "../model/flow.ts";
import { createFrames, onWindowResize } from "./lifecycle.ts";

interface FlowViewProps {
  readonly m: () => C.RunModel;
  readonly phone: () => boolean;
  readonly selectedNode: () => string | undefined;
  readonly onSelectNode: (nodeId: string | null) => void;
  readonly followSignal: () => number;
  readonly handMoved: () => boolean;
  readonly onHandMove: () => void;
}

const Badge = (p: { st: C.StepVisualState }) => (
  <span class={`badge s-${p.st}`}>
    <i>{C.ST[p.st].icon}</i>
    {C.ST[p.st].label}
  </span>
);

/**
 * M5 Stage 1 live workflow diagram (Solid 2.0 + @dschz/solid-flow):
 * - Graph nodes & edges are memoized strictly by GraphIR identity + phone orientation,
 *   so incoming SSE frames never recreate the graph DOM (RESULT.md phone fix).
 * - Camera only pans when the active step moves out of sight, and respects manual panning
 *   until the user presses "自動追従に戻す".
 */
export const FlowView = (props: FlowViewProps) => {
  const StepNode = (p: { id: string }) => {
    const s = createMemo(() => F.stepOf(props.m(), p.id));
    const node = () => props.m().g.nodes[p.id];
    const loopIds = () => Object.keys(props.m().g.loops);
    return (
      <div class={`step b-${s().st} ${props.selectedNode() === p.id ? "on" : ""}`}>
        <Handle type="target" position={props.phone() ? "top" : "left"} id="in" />
        <For each={loopIds()}>
          {(loopId) => (
            <Handle
              type="target"
              position={
                F.isInnerLoop(props.m().g, loopId)
                  ? props.phone()
                    ? "left"
                    : "top"
                  : props.phone()
                    ? "right"
                    : "bottom"
              }
              id={loopId}
            />
          )}
        </For>
        <div class="top">
          <b>{s().name}</b>
          <Show when={s().visits > 0}>
            <span class="cnt">{s().visits}回</span>
          </Show>
        </div>
        <Badge st={s().st} />
        <div class="ai">{s().ai}</div>
        <div class="ports">
          <For each={node() ? F.portsOf(node()!) : []}>
            {(port) => (
              <span class={s().port === port ? (C.isUnsuccessful(port) ? "took no" : "took") : ""}>
                {C.portLabel(port)}
                <Handle type="source" id={port} position={props.phone() ? "bottom" : "right"} />
              </span>
            )}
          </For>
        </div>
      </div>
    );
  };

  const FlowEdge = (p: {
    data: { e: C.GraphEdgeLike; lane: number; label: boolean };
    sourceX: number;
    sourceY: number;
    targetX: number;
    targetY: number;
  }) => {
    const e = () => p.data.e;
    const back = () => e().isBackEdge === true;
    const count = () => F.edgeCount(props.m(), e().id);
    const path = () =>
      back()
        ? F.backPath(props.phone(), p.data.lane, p.sourceX, p.sourceY, p.targetX, p.targetY)
        : F.fwdPath(props.phone(), p.sourceX, p.sourceY, p.targetX, p.targetY);
    const lines = createMemo(() =>
      back() && e().loopId !== undefined
        ? F.loopLines(props.m(), e().loopId!)
        : { n: 0, parts: [] as ReadonlyArray<string> },
    );
    return (
      <>
        <BaseEdge
          path={path()}
          markerEnd={`url(#${count() > 0 ? (back() ? "mk-no" : "mk-went") : "mk-idle"})`}
          class={`e ${back() ? "back" : ""} ${count() > 0 ? "went" : ""} ${
            F.isHotEdge(props.m(), e().id) ? "hot" : ""
          }`}
        />
        <Show when={p.data.label}>
          <EdgeLabelRenderer>
            <span
              class={`eback ${lines().n > 0 ? "went" : ""}`}
              style={{
                transform: props.phone()
                  ? `translate(-100%,-50%) translate(${p.data.lane - 3}px,${p.targetY + 62}px)`
                  : `translate(-50%,-50%) translate(${(p.sourceX + p.targetX) / 2}px,${p.data.lane}px)`,
              }}
            >
              {props.phone() ? (
                <For each={F.phoneLines(lines().parts)}>{(s) => <div>{s}</div>}</For>
              ) : (
                lines().parts.join("・")
              )}
            </span>
          </EdgeLabelRenderer>
        </Show>
        <Show when={!back() && count() > 1}>
          <EdgeLabelRenderer>
            <span
              class="ecount"
              style={{
                transform: `translate(-50%,-50%) translate(${(p.sourceX + p.targetX) / 2}px,${
                  (p.sourceY + p.targetY) / 2
                }px)`,
              }}
            >
              ×{count()}
            </span>
          </EdgeLabelRenderer>
        </Show>
      </>
    );
  };

  const nodeTypes = { step: StepNode };
  const edgeTypes = { line: FlowEdge };

  const Camera = (p: { pos: F.LayoutPos }) => {
    const { commands } = useSolidFlow();
    const [resizeTick, setResizeTick] = createSignal(0);
    onWindowResize(() => setResizeTick((n) => n + 1));
    const onFrame = createFrames();

    let first = true;
    let lastFollow = 0;
    const aim = createMemo(
      () => ({
        active: props.phone() ? (props.m().execs.at(-1)?.nodeId ?? "") : "",
        phone: props.phone(),
        t: resizeTick() + props.followSignal(),
        pos: p.pos,
      }),
      {
        equals: (a, b) =>
          a.active === b.active && a.phone === b.phone && a.t === b.t && a.pos === b.pos,
      },
    );

    createEffect(aim, ({ active, phone, pos, t }) => {
      const force = first || t !== lastFollow;
      first = false;
      lastFollow = t;
      if (!force && props.handMoved()) return;
      onFrame(() => {
        const el = document.querySelector(".canvas");
        if (!el) return;
        const w = el.clientWidth;
        const h = el.clientHeight;
        const { R, B } = F.graphBounds(pos);
        if (!phone) {
          const z = Math.min(1.15, (w - 48) / Math.max(1, R), (h - 68) / Math.max(1, B + 100));
          void commands.setViewport({
            x: (w - R * z) / 2,
            y: (h - (B + 20) * z) / 2,
            zoom: Math.max(0.35, z),
          });
          return;
        }
        const boxes = Object.values(pos);
        if (boxes.length === 0) return;
        const x0 = Math.min(...boxes.map((b) => b.x));
        const z = Math.min(1.1, (w - 16) / Math.max(1, R - x0 + 30));
        const H = (B + 16) * z;
        const a = pos[active] ?? boxes[0]!;
        const vp = document.querySelector(".solid-flow__viewport");
        if (!force && vp) {
          const cur = new DOMMatrix(getComputedStyle(vp).transform);
          const top = a.y * cur.d + cur.f;
          if (top >= 4 && top + a.h * cur.d <= h - 4) return;
        }
        void commands.setViewport(
          {
            x: 8 - x0 * z,
            y: H <= h ? (h - H) / 2 : Math.min(10, Math.max(h - H, h / 2 - (a.y + a.h / 2) * z)),
            zoom: Math.max(0.35, z),
          },
          { duration: 250 },
        );
      });
    });
    return null;
  };

  const Canvas = (p: { g: C.GraphLike; phone: boolean }) => {
    const pos = F.layoutGraph(p.g, p.phone);
    const nodes = Object.keys(p.g.nodes).map((nodeId) => ({
      id: nodeId,
      type: "step",
      position: { x: pos[nodeId]!.x, y: pos[nodeId]!.y },
      width: pos[nodeId]!.w,
      height: pos[nodeId]!.h,
      data: {},
    }));
    const edges = p.g.edges.map((e) => ({
      id: e.id,
      source: e.fromNodeId,
      sourceHandle: e.fromPort,
      target: e.toNodeId,
      targetHandle: e.isBackEdge && e.loopId !== undefined ? e.loopId : "in",
      type: "line",
      data: {
        e,
        lane: e.isBackEdge && e.loopId !== undefined ? F.backLane(p.g, pos, p.phone, e.loopId) : 0,
        label: F.holdsLoopLabel(p.g, e),
      },
    }));
    return (
      <div class="canvas" onWheel={() => props.onHandMove()} onTouchMove={() => props.onHandMove()}>
        <SolidFlow
          nodes={nodes as never}
          edges={edges as never}
          nodeTypes={nodeTypes as never}
          edgeTypes={edgeTypes as never}
          onNodeClick={({ node }: { node: { id: string } }) => props.onSelectNode(node.id)}
          onPaneClick={() => props.onSelectNode(null)}
          nodesDraggable={false}
          nodesConnectable={false}
          elementsSelectable={false}
          minZoom={0.3}
          maxZoom={2}
          zoomOnScroll={false}
          panOnScroll
          forceColorMode="light"
        >
          <Camera pos={pos} />
        </SolidFlow>
      </div>
    );
  };

  const shape = createMemo(
    () => ({
      g: props.m().g,
      digest: props.m().g.graphDigest ?? Object.keys(props.m().g.nodes).join(","),
      phone: props.phone(),
    }),
    { equals: (a, b) => a.digest === b.digest && a.phone === b.phone },
  );

  return (
    <Show when={shape()} keyed>
      {(s) => <Canvas g={s.g} phone={s.phone} />}
    </Show>
  );
};
