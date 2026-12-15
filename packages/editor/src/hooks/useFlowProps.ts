import { useMemo } from "react";
import { useWorkflowEditorContext } from "../context/WorkflowEditorContext";

/**
 * Interaction props for `<ReactFlow>` that follow the editor's mode.
 * In read-only mode nodes cannot be dragged or connected, edges cannot be
 * reconnected and the delete key does nothing; selection still works so the
 * detail panel can show a node. In edit mode it returns an empty object, so
 * it is always safe to spread:
 *
 * ```tsx
 * const flowProps = useFlowProps();
 * <ReactFlow nodes={nodes} edges={edges} {...flowProps} />
 * ```
 */
export function useFlowProps(): {
  nodesDraggable?: boolean;
  nodesConnectable?: boolean;
  edgesReconnectable?: boolean;
  deleteKeyCode?: null;
} {
  const { readOnly } = useWorkflowEditorContext();
  return useMemo(
    () =>
      readOnly
        ? {
            nodesDraggable: false,
            nodesConnectable: false,
            edgesReconnectable: false,
            deleteKeyCode: null,
          }
        : {},
    [readOnly]
  );
}
