import React from "react";
import { ReactFlowProvider } from "@xyflow/react";
import { WorkflowEditorProvider } from "../context/WorkflowEditorContext";
import { TranslationProvider } from "../i18n";
import type { WorkflowEditorProps } from "../context/types";

/**
 * Main wrapper component for the workflow editor.
 * Provides context, state management, and translation for all child components.
 *
 * @example
 * ```tsx
 * <WorkflowEditor workflow={workflow} onWorkflowChange={handleChange}>
 *   <ReactFlow nodes={nodes} edges={edges} ...>
 *     <Panel position="top-left"><NodesPanel /></Panel>
 *   </ReactFlow>
 * </WorkflowEditor>
 * ```
 */
export function WorkflowEditor({
  children,
  workflow,
  nodeTypes,
  onWorkflowChange,
  onDirtyChange,
  translationFn,
  translations,
  readOnly,
  nodeBadges,
  edgeBadges,
  highlightPath,
}: WorkflowEditorProps) {
  return (
    <ReactFlowProvider>
      <TranslationProvider
        translationFn={translationFn}
        translations={translations}
      >
        <WorkflowEditorProvider
          workflow={workflow}
          nodeTypes={nodeTypes}
          onWorkflowChange={onWorkflowChange}
          onDirtyChange={onDirtyChange}
          readOnly={readOnly}
          nodeBadges={nodeBadges}
          edgeBadges={edgeBadges}
          highlightPath={highlightPath}
        >
          {children}
        </WorkflowEditorProvider>
      </TranslationProvider>
    </ReactFlowProvider>
  );
}
