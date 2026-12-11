import type { Edge, Node } from "@xyflow/react";

/**
 * How often a workflow may start for one subject.
 *
 * - `one_time`: once per subject, ever (the default when `frequency` is absent).
 * - `every_rematch`: again after the previous instance completed; never two
 *   active instances at once.
 * - `every_match`: a new instance for every event that matches the start
 *   node, concurrent with any active ones (e.g. one instance per order).
 */
export type WorkflowFrequencyType = "one_time" | "every_rematch" | "every_match";

export interface WorkflowFrequency {
  type: WorkflowFrequencyType;
  /**
   * Minimum time in seconds between two starts for one subject
   * (`every_rematch` and `every_match`). `every_rematch` measures it from the
   * start of the most recent completed instance, `every_match` from the most
   * recent start of any instance, active or completed.
   */
  interval?: number;
}

export interface WorkflowOptions {
  frequency?: WorkflowFrequency;
  /**
   * Whether the workflow is active. Backward-compatible: `undefined` is treated
   * as enabled (existing workflows keep running); only `enabled === false`
   * disables it. The engine skips disabled workflows in `processEvent`.
   */
  enabled?: boolean;
  [key: string]: any;
}

export interface Workflow {
  id: string;
  name: string;
  flow: {
    nodes: Node[];
    edges: Edge[];
  };
  options: WorkflowOptions;
}

export enum WorkflowStatus {
  Idle = "idle",
  Waiting = "waiting",
  Processing = "processing",
  Transforming = "transforming",
  Completed = "completed",
}

// Workflow schema definition
export const WorkflowSchema = {
  type: "object",
  required: ["id", "flow", "options"],
  properties: {
    id: { type: "string" },
    flow: {
      type: "object",
      required: ["nodes", "edges"],
      properties: {
        nodes: {
          type: "array",
          minItems: 1,
        },
        edges: {
          type: "array",
          minItems: 0,
        },
      },
    },
    options: {
      type: "object",
      properties: {
        enabled: { type: "boolean" },
        frequency: {
          type: "object",
          required: ["type"],
          properties: {
            type: { enum: ["one_time", "every_rematch", "every_match"] },
            interval: { type: "number", minimum: 0 },
          },
        },
      },
    },
  },
};
