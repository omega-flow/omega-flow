import type { NodeChange } from "@xyflow/react";

/**
 * Whether a ReactFlow node change is an edit of the workflow (and so makes
 * the editor dirty) rather than view bookkeeping.
 *
 * - `position` and `remove` are edits.
 * - `dimensions` changes are emitted whenever ReactFlow measures nodes, e.g.
 *   right after a workflow is opened; they are an edit only while the user
 *   resizes a node (`resizing: true`).
 * - Everything else (`select`, …) is not.
 */
export function isEditNodeChange(change: NodeChange): boolean {
  switch (change.type) {
    case "position":
    case "remove":
      return true;
    case "dimensions":
      return change.resizing === true;
    default:
      return false;
  }
}
