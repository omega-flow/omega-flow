# Run View (read-only editor)

The editor can show a workflow instead of editing it: read-only mode, badges
with numbers on nodes and edges, and the path one run took.

```tsx
import {
  WorkflowEditor,
  DetailPanel,
  useNodes,
  useEdges,
  useFlowProps,
  pathFromHistory,
} from "@omega-flow/editor";
import { ReactFlow } from "@xyflow/react";

function RunCanvas() {
  const { nodes, onNodesChange } = useNodes();
  const { edges, onEdgesChange } = useEdges();
  const flowProps = useFlowProps(); // drag / connect / delete off when read-only
  return (
    <ReactFlow
      nodes={nodes}
      edges={edges}
      nodeTypes={reactFlowNodeTypes}
      onNodesChange={onNodesChange}
      onEdgesChange={onEdgesChange}
      {...flowProps}
    />
  );
}

<WorkflowEditor
  workflow={workflow}
  readOnly
  highlightPath={pathFromHistory(context.history, workflow.flow.edges)}
  nodeBadges={{ "wait-1": 12 }}          // e.g. instances waiting on the node
  edgeBadges={(edgeId) => passed[edgeId]} // e.g. instances that took the edge
>
  <RunCanvas />
  <DetailPanel />
</WorkflowEditor>
```

## `readOnly`

- Nodes cannot be moved, connected, added or deleted; edge and node edits from
  ReactFlow are ignored and the workflow never becomes dirty.
- Selecting a node still works: `DetailPanel` shows its configuration with the
  controls disabled and without rename / delete.
- `NodesPanel` renders nothing; `ControlPanel` hides the save button;
  `OptionsPanel` shows its values disabled.
- Spread `useFlowProps()` into `<ReactFlow>` so the canvas itself stops
  offering drag, connect and the delete key. In edit mode it returns `{}`.

## Badges

`nodeBadges` and `edgeBadges` take either a map from id to content or a
function `(id) => content`. `null`, `undefined` and `false` show no badge.

- Node badges render as a small pill on the node's top-right corner
  (`BaseNodeView`, so custom views built on it get them too).
- Edge badges are painted as the edge label, after the branch name when the
  edge has one (`False · 4`).

## `highlightPath`

```typescript
interface RunPathHighlight {
  visitedNodeIds: string[];
  visitedEdgeIds: string[];
  currentNodeId: string | null; // node the run waits on; null once it ended
}
```

Visited nodes get a ring, the current node a stronger ring and a
"Waiting here" marker (translation key `nodes.run.current`), the rest is
dimmed. Visited edges are drawn in the path color, the rest dimmed.

`pathFromHistory(history, edges, currentNodeId?)` builds it from a context's
[history](./run-history). When two edges join the same nodes (both branches of
a condition), the one matching the step's reported `outcome.branch` is used.
Pass the context's `currentNodeId` when the history was capped.

## Theme variables

| Variable | Default | Used for |
|----------|---------|----------|
| `--of-path-color` | `#2563EB` | Visited nodes and edges |
| `--of-path-current-color` | `#D97706` | Current node ring and marker |
| `--of-path-dimmed-opacity` | `0.4` | Nodes and edges off the path |
| `--of-path-edge-width` | `2.5px` | Visited edge stroke |
| `--of-badge-bg` | `#111827` | Badge background |
| `--of-badge-color` | `#FFFFFF` | Badge text |
| `--of-badge-font-size` | `10px` | Badge text size |
