import type { Edge, WorkflowHistoryItem } from "@omega-flow/types";
import type { BadgeSource, RunPathHighlight } from "../context/types";
import type { ReactNode } from "react";

/**
 * Builds the {@link RunPathHighlight} of one run from its context history
 * (`Context.history`) and the workflow's edges.
 *
 * A `step` item marks both its nodes visited and the edge between them. When
 * several edges connect the same two nodes, the one whose `sourceHandle`
 * matches the step's reported `outcome.branch` is taken, otherwise all of
 * them. `currentNodeId` is the node the run waits on: the target of the last
 * `started` / `step` item, or `null` once the run `completed` / `ended`.
 *
 * Pass the context's `currentNodeId` as `currentNodeId` when the history was
 * capped (`Context.historyDropped`), since the start of the path may be gone.
 */
export function pathFromHistory(
  history: WorkflowHistoryItem[] | undefined,
  edges: Edge[],
  currentNodeId?: string | null
): RunPathHighlight {
  const nodes = new Set<string>();
  const edgeIds = new Set<string>();
  let current: string | null = null;

  for (const item of history ?? []) {
    if (item.fromNodeId) nodes.add(item.fromNodeId);
    if (item.toNodeId) nodes.add(item.toNodeId);
    switch (item.type) {
      case "started":
        current = item.toNodeId ?? null;
        break;
      case "step": {
        current = item.toNodeId ?? null;
        const candidates = edges.filter(
          (e) => e.source === item.fromNodeId && e.target === item.toNodeId
        );
        const branch = item.outcome?.branch;
        const byBranch =
          branch !== undefined
            ? candidates.filter((e) => e.sourceHandle === branch)
            : [];
        for (const e of byBranch.length ? byBranch : candidates) {
          edgeIds.add(e.id);
        }
        break;
      }
      case "completed":
      case "ended":
        current = null;
        break;
      default:
        break;
    }
  }

  if (currentNodeId !== undefined) {
    current = currentNodeId;
    if (current) nodes.add(current);
  }

  return {
    visitedNodeIds: [...nodes],
    visitedEdgeIds: [...edgeIds],
    currentNodeId: current,
  };
}

/** Resolves the badge content for an id from a {@link BadgeSource}. */
export function resolveBadge(
  source: BadgeSource | undefined,
  id: string
): ReactNode {
  if (!source) return null;
  const value = typeof source === "function" ? source(id) : source[id];
  return value === false || value === undefined ? null : value;
}
