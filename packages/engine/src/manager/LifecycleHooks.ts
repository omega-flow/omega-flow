import type { Context, Event, NodeOutcome, Workflow } from "@omega-flow/types";

/**
 * Fields every lifecycle hook payload carries: which instance, of which
 * workflow, under which domain and subject, and the event being processed.
 */
export interface InstanceHookBase {
  /** Domain the instance runs under */
  domain: string;
  /** Subject the instance lives under */
  subjectId: string;
  /** Workflow definition id */
  workflowId: string;
  /** The workflow instance */
  instanceId: string;
  /**
   * The event being processed when the hook fires. For `onInstanceEnded`
   * after `WorkflowManager.endInstance` this is a synthetic
   * `system:end_instance` event.
   */
  event: Event;
}

/**
 * Payload of {@link LifecycleHooks.beforeStartInstance}: the start node has
 * accepted the event and the workflow's frequency allows a new instance, but
 * nothing past the start node has run yet and nothing is persisted.
 */
export interface BeforeStartInstancePayload extends InstanceHookBase {
  /** The workflow definition about to start */
  workflow: Workflow;
  /** The start node that accepted the event */
  startNodeId: string;
}

/**
 * What {@link LifecycleHooks.beforeStartInstance} returns. `undefined`,
 * `true` or `{ allow: true }` lets the start go on; `false` or
 * `{ allow: false, reason }` refuses it. A refusal without a reason is
 * logged with `reason: "start_refused"`.
 */
export type StartDecision =
  | void
  | boolean
  | { allow: true }
  | { allow: false; reason?: string };

/** Payload of {@link LifecycleHooks.onInstanceStarted}. */
export interface InstanceStartedPayload extends InstanceHookBase {
  /** When the instance started (epoch ms), as stored in `context.startedAt` */
  startedAt: number;
  /** The start node that accepted the event */
  startNodeId: string;
}

/** Payload of {@link LifecycleHooks.onStep}: one transition along an edge. */
export interface InstanceStepPayload extends InstanceHookBase {
  /** Node the instance left */
  fromNodeId: string;
  /** Node the instance moved to */
  toNodeId: string;
  /** Type of the node the instance left (e.g. `Condition`) */
  fromNodeType?: string;
  /** Type of the node the instance moved to */
  toNodeType?: string;
  /**
   * Id of the edge that was taken: the only edge connecting the two nodes,
   * or, when several do (e.g. both branches of a condition point at the same
   * node), the one whose `sourceHandle` is `outcome.branch`. Absent when that
   * does not single out one edge.
   */
  edgeId?: string;
  /** Source handle of that edge (e.g. `"true"` / `"false"` of a condition) */
  sourceHandle?: string;
  /**
   * True when this run had not been on `toNodeId` before this step, so a
   * host can count "runs that passed a node" once per run even when the run
   * loops. Judged from the kept history: once `context.historyDropped > 0`
   * a node seen only in dropped items counts as entered again.
   */
  firstEntry: boolean;
  /**
   * True when this run had not taken `edgeId` before (false without an
   * `edgeId`). Same caveat on a capped history as `firstEntry`.
   */
  firstEdgeUse: boolean;
  /** When the transition happened (epoch ms), as recorded in the history */
  time: number;
  /** What the node the instance left reported doing (see `NodeOutcome`) */
  outcome?: NodeOutcome;
}

/**
 * Why an instance ended: `"completed"` when it ran to the end of the graph
 * (an Exit node, or a node with no next node), otherwise its
 * `context.endReason` (`"orphaned"`, or the reason passed to
 * `WorkflowManager.endInstance`, default `"ended_by_host"`).
 */
export type InstanceEndReason = "completed" | (string & {});

/** Payload of {@link LifecycleHooks.onInstanceEnded}. */
export interface InstanceEndedPayload extends InstanceHookBase {
  /** See {@link InstanceEndReason} */
  reason: InstanceEndReason;
  /** The node the instance was on when it ended */
  lastNodeId: string | null;
  /** When the instance started (epoch ms) */
  startedAt: number;
  /** When the instance ended (epoch ms), as recorded in the history */
  endedAt: number;
  /** What the last node reported doing, for a `completed` end */
  outcome?: NodeOutcome;
  /** The final, persisted context */
  context: Context;
}

/**
 * Instance lifecycle hooks (`WorkflowManagerConfig.lifecycleHooks`).
 *
 * `beforeStartInstance` is a gate: it runs inside event processing, after the
 * start node accepted the event and before anything else runs, and may refuse
 * the start. A refused start is logged as `instance.skipped` with the hook's
 * reason and leaves no context. If it throws, the error propagates like a
 * node error (`instance.error`, then `workflow.error`) and nothing is
 * persisted.
 *
 * The other three are notifications. They fire after the context is
 * persisted, in history order (`onInstanceStarted`, then `onStep` per
 * transition, then `onInstanceEnded`), and are awaited one by one. A hook
 * that throws is logged as `hook.failed` and does not undo or stop the
 * processing: the context is already saved.
 *
 * What fires when:
 * - a new instance: `beforeStartInstance`, then `onInstanceStarted` (even if
 *   the instance also ends during the same event), its steps and, if it ends,
 *   `onInstanceEnded`;
 * - a resume (a later event, a timeout, a subscription delivery, an
 *   instance-addressed `system:resume`): `onStep` per transition and
 *   `onInstanceEnded` if it ends. Never `onInstanceStarted`;
 * - `endInstance` / `endInstancesOnNode` and orphaned instances:
 *   `onInstanceEnded` only.
 */
export interface LifecycleHooks {
  /** Gate for new instances; see {@link LifecycleHooks} */
  beforeStartInstance?: (
    payload: BeforeStartInstancePayload
  ) => StartDecision | Promise<StartDecision>;
  /** A new instance was created and persisted */
  onInstanceStarted?: (payload: InstanceStartedPayload) => void | Promise<void>;
  /** An instance moved along an edge (persisted) */
  onStep?: (payload: InstanceStepPayload) => void | Promise<void>;
  /** An instance ended (persisted) */
  onInstanceEnded?: (payload: InstanceEndedPayload) => void | Promise<void>;
}

/**
 * Normalize a {@link StartDecision} to a refusal reason, or `null` when the
 * start is allowed.
 */
export function startRefusalReason(decision: StartDecision): string | null {
  if (decision === false) {
    return "start_refused";
  }
  if (decision && typeof decision === "object" && decision.allow === false) {
    return decision.reason || "start_refused";
  }
  return null;
}
