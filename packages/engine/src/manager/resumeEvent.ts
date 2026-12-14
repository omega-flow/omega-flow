import { type Event, RESUME_EVENT_TYPE } from "@omega-flow/types";

/** The instance (and the node it is parked on) a resume event addresses. */
export interface ResumeEventTarget {
  domain: string;
  workflowId: string;
  subjectId: string;
  instanceId: string;
  /**
   * The node the instance must still be parked on. If it has moved on, the
   * event is dropped (`delivery.dropped`, `node_advanced`), so re-driving
   * the same instance twice is harmless.
   */
  nodeId: string;
}

/**
 * Build an instance-addressed `system:resume` event ({@link RESUME_EVENT_TYPE})
 * for `WorkflowManager.processEvent`.
 *
 * It takes the same path as a timeout or a subscription delivery: exactly
 * the addressed instance is loaded, the node it is parked on gets the event,
 * nothing is started and no other instance sees it. Typical use: re-drive
 * instances whose action node declined an event earlier (for example a send
 * that hit a usage limit) once the reason is gone; list them with
 * `listInstancesOnNode`.
 *
 * The parked node decides what to do with it: the built-in nodes do not
 * accept `system:resume`; a custom node that declined earlier accepts it.
 * While it runs, the resolution scope's `event` is this resume event, not the
 * event the node declined: templates that must survive a resume should read
 * `trigger.` (or node state), not `event.`.
 *
 * @param target - The instance and the node it is parked on
 * @param data - Optional payload (`event.data`); defaults to `{}`
 * @param options - Optional event `id` (default generated) and `time`
 *          (default now)
 */
export function createResumeEvent(
  target: ResumeEventTarget,
  data: Record<string, unknown> = {},
  options: { id?: string; time?: number } = {}
): Event {
  const time = options.time ?? Date.now();
  return {
    id:
      options.id ??
      `resume_${target.instanceId}_${time}_${Math.random().toString(36).slice(2, 8)}`,
    type: RESUME_EVENT_TYPE,
    time,
    domain: target.domain,
    subjectId: target.subjectId,
    delivery: {
      workflowId: target.workflowId,
      instanceId: target.instanceId,
      nodeId: target.nodeId,
      sourceSubjectId: target.subjectId,
    },
    data,
  };
}
