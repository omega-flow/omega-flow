import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ReactFlowProvider } from "@xyflow/react";
import type { Edge, Node, Workflow, WorkflowHistoryItem } from "@omega-flow/types";

import { WorkflowEditorProvider } from "../src/context/WorkflowEditorContext";
import { useWorkflowEditorContext } from "../src/context/WorkflowEditorContext";
import { TranslationProvider } from "../src/i18n";
import { useEdges } from "../src/hooks/useEdges";
import { useFlowProps } from "../src/hooks/useFlowProps";
import { BaseNodeView } from "../src/nodes/views/BaseNodeView";
import { NodesPanel } from "../src/components/NodesPanel";
import { pathFromHistory, resolveBadge } from "../src/utils/runPath";
import type {
  RunPathHighlight,
  WorkflowEditorContextValue,
  WorkflowEditorViewSettings,
} from "../src/context/types";

const pos = { x: 0, y: 0 };
const nodes: Node[] = [
  { id: "start", type: "Trigger", position: pos, data: {} },
  { id: "cond", type: "Condition", position: pos, data: {} },
  { id: "send", type: "Action", position: pos, data: {} },
  { id: "end", type: "Exit", position: pos, data: {} },
];
const edges: Edge[] = [
  { id: "e1", source: "start", target: "cond" },
  { id: "e2", source: "cond", target: "send", sourceHandle: "true" },
  { id: "e3", source: "cond", target: "end", sourceHandle: "false" },
  { id: "e4", source: "send", target: "end" },
];
const workflow: Workflow = {
  id: "w",
  name: "W",
  flow: { nodes, edges },
  options: { frequency: { type: "one_time" } },
};

function render(
  settings: WorkflowEditorViewSettings,
  children: React.ReactNode,
): string {
  return renderToStaticMarkup(
    <TranslationProvider>
      <WorkflowEditorProvider workflow={workflow} {...settings}>
        {children}
      </WorkflowEditorProvider>
    </TranslationProvider>,
  );
}

describe("pathFromHistory", () => {
  const history: WorkflowHistoryItem[] = [
    { time: 1, type: "started", fromNodeId: null, toNodeId: "start" },
    { time: 2, type: "step", fromNodeId: "start", toNodeId: "cond" },
    {
      time: 3,
      type: "step",
      fromNodeId: "cond",
      toNodeId: "send",
      outcome: { branch: "true" },
    },
    { time: 4, type: "outcome", fromNodeId: "send", toNodeId: "send", outcome: { result: "declined" } },
  ];

  it("marks visited nodes and edges and the node the run waits on", () => {
    expect(pathFromHistory(history, edges)).toEqual({
      visitedNodeIds: ["start", "cond", "send"],
      visitedEdgeIds: ["e1", "e2"],
      currentNodeId: "send",
    });
  });

  it("has no current node once the run completed", () => {
    const done = [
      ...history,
      { time: 5, type: "step", fromNodeId: "send", toNodeId: "end" },
      { time: 6, type: "completed", fromNodeId: "end", toNodeId: null },
    ] as WorkflowHistoryItem[];
    const path = pathFromHistory(done, edges);
    expect(path.currentNodeId).toBeNull();
    expect(path.visitedEdgeIds).toEqual(["e1", "e2", "e4"]);
  });

  it("picks the edge by the reported branch when two edges join the same nodes", () => {
    const parallel: Edge[] = [
      { id: "t", source: "cond", target: "end", sourceHandle: "true" },
      { id: "f", source: "cond", target: "end", sourceHandle: "false" },
    ];
    const path = pathFromHistory(
      [{ time: 1, type: "step", fromNodeId: "cond", toNodeId: "end", outcome: { branch: "false" } }],
      parallel,
    );
    expect(path.visitedEdgeIds).toEqual(["f"]);
  });

  it("lets the caller pin the current node (capped history)", () => {
    expect(pathFromHistory([], edges, "send").currentNodeId).toBe("send");
  });

  it("resolveBadge reads maps and functions, ignoring false/undefined", () => {
    expect(resolveBadge({ a: 3 }, "a")).toBe(3);
    expect(resolveBadge({ a: 3 }, "b")).toBeNull();
    expect(resolveBadge((id) => (id === "a" ? "x" : false), "b")).toBeNull();
    expect(resolveBadge(undefined, "a")).toBeNull();
  });
});

describe("read-only mode", () => {
  function captureContext(settings: WorkflowEditorViewSettings) {
    let ctx!: WorkflowEditorContextValue;
    let flowProps!: ReturnType<typeof useFlowProps>;
    function Probe() {
      ctx = useWorkflowEditorContext();
      flowProps = useFlowProps();
      return null;
    }
    render(settings, <Probe />);
    return { ctx, flowProps };
  }

  it("useFlowProps turns off drag, connect and delete", () => {
    expect(captureContext({ readOnly: true }).flowProps).toEqual({
      nodesDraggable: false,
      nodesConnectable: false,
      edgesReconnectable: false,
      deleteKeyCode: null,
    });
    expect(captureContext({}).flowProps).toEqual({});
  });

  it("exposes readOnly on the context", () => {
    expect(captureContext({ readOnly: true }).ctx.readOnly).toBe(true);
    expect(captureContext({}).ctx.readOnly).toBe(false);
  });

  it("hides the nodes panel", () => {
    const panel = (
      <ReactFlowProvider>
        <NodesPanel />
      </ReactFlowProvider>
    );
    expect(render({ readOnly: true }, panel)).toBe("");
    expect(render({}, panel)).not.toBe("");
  });
});

describe("badges and run path", () => {
  const highlight: RunPathHighlight = {
    visitedNodeIds: ["start", "cond", "send"],
    visitedEdgeIds: ["e1", "e2"],
    currentNodeId: "send",
  };

  function readEdges(settings: WorkflowEditorViewSettings): Edge[] {
    let captured: Edge[] = [];
    function Probe() {
      captured = useEdges().edges;
      return null;
    }
    render(settings, <Probe />);
    return captured;
  }

  it("paints edge badges as the label, after the branch name", () => {
    const out = readEdges({ edgeBadges: { e1: 12, e3: 4 } });
    expect(out.find((e) => e.id === "e1")!.label).toBe(12);
    expect(out.find((e) => e.id === "e3")!.label).toBe("False · 4");
    expect(out.find((e) => e.id === "e4")!.label).toBeUndefined();
  });

  it("emphasises visited edges and dims the rest", () => {
    const out = readEdges({ highlightPath: highlight });
    expect(out.find((e) => e.id === "e2")!.style).toMatchObject({
      stroke: "var(--of-path-color, #2563EB)",
    });
    expect(out.find((e) => e.id === "e3")!.style).toMatchObject({
      opacity: "var(--of-path-dimmed-opacity, 0.4)",
    });
  });

  const nodeMarkup = (id: string, settings: WorkflowEditorViewSettings) =>
    render(settings, <BaseNodeView id={id} data={{}} label="Node" />);

  it("shows a node badge", () => {
    const html = nodeMarkup("send", { nodeBadges: { send: 7 } });
    expect(html).toContain("data-node-badge");
    expect(html).toContain(">7<");
    expect(nodeMarkup("end", { nodeBadges: { send: 7 } })).not.toContain("data-node-badge");
  });

  it("marks the current, visited and dimmed nodes", () => {
    const current = nodeMarkup("send", { highlightPath: highlight });
    expect(current).toContain('data-path-state="current"');
    expect(current).toContain("Waiting here");
    expect(nodeMarkup("cond", { highlightPath: highlight })).toContain('data-path-state="visited"');
    expect(nodeMarkup("end", { highlightPath: highlight })).toContain('data-path-state="dimmed"');
    expect(nodeMarkup("end", {})).not.toContain("data-path-state");
  });

  it("renders standalone, outside the editor provider", () => {
    const html = renderToStaticMarkup(<BaseNodeView id="x" data={{}} label="Node" />);
    expect(html).toContain("Node");
  });
});
