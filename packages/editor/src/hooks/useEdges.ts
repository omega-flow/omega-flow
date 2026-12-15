import { useMemo } from "react";
import type { Edge } from "@omega-flow/types";
import { useWorkflowEditorContext } from "../context/WorkflowEditorContext";
import { useTranslation } from "../i18n";
import type { TranslationFunction } from "../i18n/types";
import type {
  BadgeSource,
  NodeTypeDefinition,
  RunPathHighlight,
} from "../context/types";
import { resolveHandleLabel } from "../nodes/handles";
import { resolveBadge } from "../utils/runPath";

const labelBgStyle = {
  fill: "var(--of-edge-label-bg, #fff)",
  fillOpacity: 0.9,
};

const labelBgPadding: [number, number] = [4, 2];

/**
 * Names the branch an edge leaves from, e.g. the "False" output of a Condition
 * node, so a fork can be read off the canvas without tracing which dot each
 * line starts at. Branchless nodes stay unlabelled — a lone "Output" caption on
 * every edge would be noise.
 *
 * The label is derived for display only and never written back into the
 * workflow: `getWorkflow()` still serializes the untouched edges.
 */
function labelEdge(
  edge: Edge,
  nodeTypes: Map<string, NodeTypeDefinition>,
  nodeTypeById: Map<string, string | undefined>,
  t: TranslationFunction,
): Edge {
  // An edge that carries its own label was labelled deliberately; leave it.
  if (edge.label !== undefined || !edge.sourceHandle) return edge;

  const type = nodeTypeById.get(edge.source);
  const handles = type ? nodeTypes.get(type)?.sourceHandles : undefined;
  if (!handles || handles.length < 2) return edge;

  const handle = handles.find((h) => h.id === edge.sourceHandle);
  const label = handle && resolveHandleLabel(handle, t);
  if (!label) return edge;

  return {
    ...edge,
    label,
    labelStyle: {
      fill: handle.color ?? "var(--of-edge-label-color, #374151)",
      fontSize: "var(--of-edge-label-size, 11px)",
      fontWeight: "var(--of-font-weight-medium, 500)",
    },
    labelBgStyle,
    labelBgPadding,
    labelBgBorderRadius: 4,
  };
}

/**
 * Adds the view decorations of a read-only run view: an edge badge (painted
 * as the label, after the branch name if there is one) and the run path
 * (visited edges emphasised, the rest dimmed). Display only, like the
 * branch label.
 */
function decorateEdge(
  edge: Edge,
  edgeBadges: BadgeSource | undefined,
  highlight: RunPathHighlight | null | undefined,
  visited: Set<string> | null,
): Edge {
  let result = edge;
  const badge = resolveBadge(edgeBadges, edge.id);
  if (badge !== null && badge !== "") {
    const label =
      result.label !== undefined &&
      (typeof badge === "string" || typeof badge === "number") &&
      (typeof result.label === "string" || typeof result.label === "number")
        ? `${result.label} · ${badge}`
        : badge;
    result = {
      ...result,
      label,
      labelStyle: {
        fontSize: "var(--of-edge-label-size, 11px)",
        fontWeight: "var(--of-font-weight-semibold, 600)",
        fill: "var(--of-edge-label-color, #374151)",
        ...(result.labelStyle ?? {}),
      },
      labelBgStyle: result.labelBgStyle ?? labelBgStyle,
      labelBgPadding: result.labelBgPadding ?? labelBgPadding,
      labelBgBorderRadius: result.labelBgBorderRadius ?? 4,
    };
  }
  if (highlight && visited) {
    const isVisited = visited.has(edge.id);
    result = {
      ...result,
      animated: false,
      style: {
        ...(result.style ?? {}),
        ...(isVisited
          ? {
              stroke: "var(--of-path-color, #2563EB)",
              strokeWidth: "var(--of-path-edge-width, 2.5px)",
            }
          : { opacity: "var(--of-path-dimmed-opacity, 0.4)" }),
      },
      data: { ...(result.data ?? {}), visited: isVisited },
    };
  }
  return result;
}

/**
 * Hook for working with edges in the workflow.
 * Returns edges and handlers compatible with ReactFlow.
 */
export function useEdges() {
  const context = useWorkflowEditorContext();
  const t = useTranslation();

  const { edges, nodes, nodeTypes, edgeBadges, highlightPath } = context;

  const labelledEdges = useMemo(() => {
    const nodeTypeById = new Map(nodes.map((node) => [node.id, node.type]));
    const visited = highlightPath ? new Set(highlightPath.visitedEdgeIds) : null;
    return edges.map((edge) =>
      decorateEdge(
        labelEdge(edge, nodeTypes, nodeTypeById, t),
        edgeBadges,
        highlightPath,
        visited,
      ),
    );
  }, [edges, nodes, nodeTypes, t, edgeBadges, highlightPath]);

  return {
    edges: labelledEdges,
    onEdgesChange: context.onEdgesChange,
    onConnect: context.onConnect,
    addEdge: context.addEdge,
    removeEdge: context.removeEdge,
  };
}
