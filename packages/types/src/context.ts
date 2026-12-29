import type { Event } from "./event";

export interface NodeState {
  [key: string]: any;
}

/**
 * An active event subscription recorded on the Context.
 *
 * The Context is the source of truth for which subscriptions a workflow
 * instance currently holds in the SubscriptionStore: when the instance
 * advances past (or completes on) the node that declared a subscription,
 * the WorkflowManager deletes exactly these entries from the store.
 */
export interface ContextSubscription {
  /** Event type the instance is waiting for (e.g. `product.update`) */
  eventType: string;
  /**
   * Subject id of the source event the instance is waiting for
   * (e.g. `product:456`), or `"*"` for a wildcard subscription that matches
   * any subject in the event type's space.
   */
  matchSubjectId: string;
  /** Id of the parked node that declared the subscription */
  nodeId: string;
}

/** Identity of an event: its `id` together with its `time`. */
export interface EventRef {
  id: string;
  time: number;
}

/**
 * What a node did with the event it accepted (or declined), as reported by
 * the node itself via `NodeModel.reportOutcome`. Recorded on the history item
 * of the transition out of that node, or on an `outcome` item when the node
 * reported an outcome but the instance stayed on it.
 *
 * Every field is optional and generic; hosts may report their own `result`
 * values and small `data`.
 */
export interface NodeOutcome {
  /**
   * The output the node chose: the source handle of the edge it followed
   * (`"true"` / `"false"` for a Condition, `"trigger"` / `"timeout"` for a
   * TriggerOrTimeout), when the node has more than one.
   */
  branch?: string;
  /**
   * Result of the node's work, e.g. for an action: `done`, `failed`,
   * `skipped` (nothing to do), `declined` (did not accept the event now and
   * waits on the node to be retried). Hosts may use other values.
   */
  result?: "done" | "failed" | "skipped" | "declined" | (string & {});
  /** Short machine-readable reason for the result (e.g. `limit_reached`) */
  reason?: string;
  /** Small host-specific details. Keep it small: it is stored per step. */
  data?: Record<string, unknown>;
}

export interface WorkflowHistoryItem {
  time: number;
  /**
   * - `started`: the start node accepted the trigger event.
   * - `step`: the instance moved from `fromNodeId` to `toNodeId`.
   * - `completed`: the instance ran off the end of the graph at `fromNodeId`.
   * - `ended`: the instance was ended without running to the end of the
   *   graph — its node was deleted (`reason: "orphaned"`), one event drove it
   *   through too many transitions (`reason: "step_limit"`, a cycle that never
   *   parks), or the host ended it.
   * - `outcome`: the node at `fromNodeId` reported an outcome (e.g. a
   *   declined action) but the instance stayed on it.
   */
  type: "started" | "step" | "completed" | "ended" | "outcome";
  fromNodeId?: string | null;
  toNodeId?: string | null;
  /** Why the instance was ended (`type: "ended"` only) */
  reason?: string;
  /** Id of the event processed when this item was recorded */
  eventId?: string;
  /** Type of the event processed when this item was recorded */
  eventType?: string;
  /** What the node at `fromNodeId` reported doing (see {@link NodeOutcome}) */
  outcome?: NodeOutcome;
}

export interface Context {
  workflowId: string;
  instanceId: string;
  currentNodeId: string | null;
  nodeState: NodeState;
  history: WorkflowHistoryItem[];
  isCompleted?: boolean;
  startedAt: number;
  /**
   * Optimistic-lock version, managed by persistent WorkflowMemory backends
   * (e.g. DynamoDBWorkflowMemory). Round-tripped through the engine so a
   * conditional write can detect concurrent modification. Absent / `undefined`
   * for in-memory usage and for never-yet-persisted instances.
   */
  version?: number;
  /**
   * The event that started this workflow instance. Captured when the start
   * node fires, so later nodes can resolve values from it (e.g. a
   * cross-subject subscription's `match.subjectId` template like
   * `product:{{trigger.payload.products[0].product_id}}`).
   */
  triggerEvent?: Event;
  /**
   * Active event subscriptions held by this instance in the
   * SubscriptionStore. Managed by the WorkflowManager (registered when the
   * instance parks on a node that declares one, deleted when it advances).
   */
  subscriptions?: ContextSubscription[];
  /**
   * Set when the instance was ended (`isCompleted: true`) without running to
   * the end of the graph: `"orphaned"` when the node it was parked on no
   * longer exists, `"step_limit"` when one event drove it through more than
   * `maxStepsPerEvent` transitions, otherwise the reason the host passed when
   * ending it.
   */
  endReason?: string;
  /**
   * How many history items were dropped because the history reached the
   * host's cap (`WorkflowManagerConfig.maxHistoryItems`). The first
   * (`started`) item is always kept; the oldest items after it are dropped.
   * Absent when nothing was dropped.
   */
  historyDropped?: number;
  /**
   * The last event of its subject this instance was given, saved together
   * with what the event did. Managed by the WorkflowManager: when the same
   * event is delivered again, the instance is skipped. Events addressed to
   * the instance (`event.delivery`) are not recorded here.
   */
  lastEvent?: EventRef;
  /**
   * Like {@link lastEvent}, for the last subscription delivery (an event of
   * another subject) this instance was given.
   */
  lastDelivery?: EventRef;
  /**
   * The event this instance is part way through: a node asked for it to be
   * delivered again (`RetryableError`), and the progress made before that
   * node is saved. When the event comes back, the instance goes on from
   * `currentNodeId`. Managed by the WorkflowManager; absent otherwise.
   */
  pendingEvent?: EventRef;
}

const EventRefSchema = {
  type: "object",
  required: ["id", "time"],
  properties: {
    id: { type: "string" },
    time: { type: "number" },
  },
};

// Context schema definition
export const ContextSchema = {
  type: "object",
  required: [
    "workflowId",
    "instanceId",
    "currentNodeId",
    "nodeState",
    "history",
    "startedAt",
  ],
  properties: {
    workflowId: { type: "string" },
    instanceId: { type: "string" },
    currentNodeId: { type: ["string", "null"] },
    nodeState: { type: "object" },
    history: {
      type: "array",
      items: {
        type: "object",
        required: ["time", "type"],
        properties: {
          time: { type: "number" },
          type: { type: "string" },
          fromNodeId: { type: ["string", "null"] },
          toNodeId: { type: ["string", "null"] },
          reason: { type: "string" },
          eventId: { type: "string" },
          eventType: { type: "string" },
          outcome: { type: "object" },
        },
      },
    },
    historyDropped: { type: "number" },
    isCompleted: { type: "boolean" },
    startedAt: { type: "number" },
    version: { type: "number" },
    lastEvent: EventRefSchema,
    lastDelivery: EventRefSchema,
    pendingEvent: EventRefSchema,
    triggerEvent: {
      type: "object",
      required: ["id", "time", "type"],
      properties: {
        id: { type: "string" },
        time: { type: "number" },
        type: { type: "string" },
        data: {},
      },
    },
    subscriptions: {
      type: "array",
      items: {
        type: "object",
        required: ["eventType", "matchSubjectId", "nodeId"],
        properties: {
          eventType: { type: "string" },
          matchSubjectId: { type: "string" },
          nodeId: { type: "string" },
        },
      },
    },
  },
};
