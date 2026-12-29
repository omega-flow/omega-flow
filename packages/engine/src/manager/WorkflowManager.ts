import {
  type Event,
  type Workflow,
  type Context,
  type ContextSubscription,
  type EventRef,
  type WorkflowHistoryItem,
  WorkflowStatus,
  TIMEOUT_EVENT_TYPE,
  RESUME_EVENT_TYPE,
} from "@omega-flow/types";
import type { WorkflowStore } from "./WorkflowStore";
import {
  type ContextPage,
  type ContextQuery,
  type SubjectContext,
  type WorkflowMemory,
  matchesContextQuery,
  pageContexts,
} from "./WorkflowMemory";
import {
  type InstanceHookBase,
  type LifecycleHooks,
  startRefusalReason,
} from "./LifecycleHooks";
import type { WorkflowScheduler } from "./WorkflowScheduler";
import {
  createDeliveryEvent,
  type Subscription,
  type SubscriptionStore,
} from "./SubscriptionStore";
import { ProcessEventError, type ProcessEventFailure } from "./ProcessEventError";
import { startedInstanceId } from "./instanceId";
import WorkflowModel from "../engine/WorkflowModel";
import { infrastructure, isRetryable, isRetryRequest } from "../engine/retryable";
import type NodeModel from "../engine/NodeModel";
import { type Logger, defaultLogger } from "../engine/Logger";
import type { ScopeExtensions } from "../engine/scopeExtensions";
import type {
  NodeServices,
  NodeServicesContext,
  NodeServicesExtension,
} from "../engine/NodeServices";

/** Default subscription TTL safety net when a node gives no ttlSeconds hint. */
const DEFAULT_SUBSCRIPTION_TTL_SECONDS = 90 * 24 * 60 * 60; // 90 days

/** Flatten an unknown thrown value into something a JSON logger can carry. */
function errorMeta(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    return { name: error.name, message: error.message, stack: error.stack };
  }
  return { message: String(error) };
}

/** Whether `ref` names this very event (see `Context.lastEvent`). */
function isSameEvent(ref: EventRef | undefined, event: Event): boolean {
  return ref !== undefined && ref.id === event.id && ref.time === event.time;
}

/** What `WorkflowManagerConfig.isRetryableError` is told about an error. */
export interface RetryableErrorInfo {
  event: Event;
  workflowId: string;
  /** The engine's own answer */
  retryable: boolean;
}

/**
 * Constructor type for a NodeModel subclass.
 * Re-exported from `@omega-flow/engine` as `NodeModelClass`.
 */
export type NodeModelClass = typeof NodeModel;

/**
 * Map of node type names to their NodeModel classes.
 * Re-exported from `@omega-flow/engine` as `NodeModelRegistry`.
 */
export type NodeModelRegistry = Record<string, NodeModelClass>;

/**
 * Configuration options for WorkflowManager.
 */
export interface WorkflowManagerConfig {
  /** Storage backend for workflow definitions */
  workflowStore: WorkflowStore;
  /** Storage backend for workflow execution contexts */
  workflowMemory: WorkflowMemory;
  /** Scheduler for time-based workflow events */
  workflowScheduler: WorkflowScheduler;
  /** Map of node type names to their NodeModel classes */
  nodeModels: NodeModelRegistry;
  /**
   * Storage backend for cross-subject event subscriptions.
   * Optional — when absent, event subscriptions are disabled and the manager
   * behaves exactly as before (zero behavior change for existing setups).
   */
  subscriptionStore?: SubscriptionStore;
  /**
   * Function to derive domain and subject ID from an event that does not
   * carry them explicitly.
   *
   * Routing precedence: when an event has top-level `domain` and `subjectId`
   * (explicit envelope routing — e.g. set at ingest, or on delivery copies
   * created by the engine), those always win and this function is not called.
   * The extractor is the fallback for events that arrive without explicit
   * routing (e.g. raw webhooks). Optional — a host that sets the envelope
   * fields on every event needs no extractor; routing an event that has
   * neither is an error.
   *
   * @param event - The incoming event
   * @returns Tuple of [domain, subjectId]
   */
  eventExtractor?: (event: Event) => [string, string];
  /**
   * Where the engine writes its lifecycle output (`instance.started`,
   * `delivery.dropped`, `workflow.error`, …).
   *
   * Pass a function to resolve a logger per event — useful when a single
   * long-lived manager serves many tenants and each line should already carry
   * the tenant/correlation fields.
   *
   * Optional. The default logger is silent at debug/info level and writes
   * warnings and errors to the console, matching the engine's behaviour
   * before loggers were configurable.
   */
  logger?: Logger | ((event: Event) => Logger);
  /**
   * Extra services merged into every node's `this.services`, on top of the
   * engine-owned `scheduler`, `logger` and `instance`.
   *
   * This is the supported way to give custom nodes access to host resources
   * (API clients, credentials, per-request context). Pass a function to build
   * them per event; it is called once per workflow the event is routed to.
   *
   * The engine-owned keys always win, so a host cannot accidentally replace
   * the scheduler or the instance descriptor.
   */
  nodeServices?:
    | NodeServicesExtension
    | ((context: NodeServicesContext) => NodeServicesExtension);
  /**
   * Host namespaces added to the resolution scope of every node, next to the
   * engine-owned `event`, `trigger` and `state`. They are usable wherever
   * dynamic values are: condition facts (`order.sum`) and values, action
   * params and subscription match templates (`{{order.order_id}}`).
   *
   * A function value is a **lazy loader** called only when a node references
   * the namespace, at most once per event per instance, and may be async
   * (e.g. an API fetch). Any other value is used as is. Pass a function for
   * the whole option to build the namespaces per event, like `nodeServices`.
   *
   * `event`, `trigger` and `state` cannot be overridden: such keys are
   * dropped with a `scope.extension.reserved` warning.
   *
   * @example
   * ```typescript
   * scopeExtensions: ({ domain }) => ({
   *   shop: { domain },
   *   order: async ({ event, triggerEvent }) =>
   *     api.getOrder(event.data.order_id ?? triggerEvent?.data.order_id),
   * })
   * ```
   */
  scopeExtensions?:
    | ScopeExtensions
    | ((context: NodeServicesContext) => ScopeExtensions);
  /**
   * Instance lifecycle hooks: `beforeStartInstance` (may refuse a start),
   * `onInstanceStarted`, `onStep` and `onInstanceEnded`. See
   * {@link LifecycleHooks} for when each fires and what it receives.
   *
   * Pass a function to resolve the hooks per event, like `nodeServices`; it
   * is called once per workflow the event is routed to (and once per
   * instance ended through `endInstance`, with a synthetic
   * `system:end_instance` event).
   *
   * @example
   * ```typescript
   * lifecycleHooks: ({ domain }) => ({
   *   beforeStartInstance: async () =>
   *     (await usage.tryCountStart(domain))
   *       ? undefined
   *       : { allow: false, reason: "limit_reached" },
   *   onStep: ({ workflowId, toNodeId }) => stats.add(workflowId, toNodeId),
   * })
   * ```
   */
  lifecycleHooks?:
    | LifecycleHooks
    | ((context: NodeServicesContext) => LifecycleHooks);
  /**
   * Cap on the number of history items kept per instance. A long-running
   * instance (e.g. a loop, or a node that reports many `outcome` items) would
   * otherwise grow its context without bound, and persistent backends have
   * item size limits (DynamoDB: 400 KB). When the cap is reached the first
   * (`started`) item is kept and the oldest items after it are dropped;
   * `context.historyDropped` counts them. Unset or `0`: no cap (default).
   */
  maxHistoryItems?: number;
  /**
   * Cap on the transitions one event may drive one instance through. A graph
   * drawn with a cycle that never parks (e.g. a node that accepts the event
   * being processed leads back into the cycle) would otherwise loop forever
   * inside `processEvent`. When the cap is reached the instance is ended
   * where it stands (`endReason: "step_limit"`, an `ended` history item,
   * `onInstanceEnded` with `reason: "step_limit"`) and an
   * `instance.step_limit` error is logged; `processEvent` returns normally.
   * Default `100`; `0` turns the guard off.
   */
  maxStepsPerEvent?: number;
  /**
   * Decide whether an error that stopped one workflow makes `processEvent`
   * reject (after the other workflows were handled), so that the transport
   * delivers the event again. Without it `info.retryable` decides:
   *
   * - true for failures of the memory, the subscription store and the
   *   scheduler, and for a throwing `beforeStartInstance`;
   * - false for errors thrown by nodes and by invalid definitions, which
   *   would fail the same way again;
   * - an error with a boolean `retryable` property says it itself (see
   *   `RetryableError`).
   *
   * Return `false` always to only log errors, as before 0.11.0: the event is
   * then lost for the failed workflow. Events addressed to one instance
   * (`event.delivery`) are not affected; their errors always propagate.
   */
  isRetryableError?: (error: unknown, info: RetryableErrorInfo) => boolean;
}

/**
 * One delivery scheduled by `processEvent` for a matched subscription.
 * The delivery copy travels through the configured `workflowScheduler`
 * (delay 0) and resumes the target instance when it comes back through
 * `processEvent`.
 */
export interface ScheduledDelivery {
  /** Schedule id returned by the workflowScheduler */
  scheduleId: string;
  /** Workflow of the subscribing instance */
  workflowId: string;
  /** Subject the subscribing instance lives under (e.g. `client:5`) */
  subjectId: string;
  /** The subscribing workflow instance */
  instanceId: string;
  /** The parked node that declared the subscription */
  nodeId: string;
  /** The subscription's match subject id (`"*"` for wildcard) */
  matchSubjectId: string;
}

/**
 * One workflow instance as listed by the instance-management API
 * (`listInstancesOnNode`, `endInstancesOnNode`).
 */
export interface InstanceRef {
  domain: string;
  workflowId: string;
  /** Subject the instance lives under */
  subjectId: string;
  instanceId: string;
  /** Node the instance is parked on */
  currentNodeId: string | null;
  /** When the instance started (epoch ms) */
  startedAt: number;
}

/** Options for ending instances through the host API. */
export interface EndInstanceOptions {
  /**
   * Recorded as `context.endReason` and on the `ended` history item.
   * Default `"ended_by_host"`.
   */
  reason?: string;
}

/** `endReason` of an instance whose current node no longer exists. */
const ORPHANED_REASON = "orphaned";

/**
 * The edge a `step` history item took: the only edge joining its two nodes,
 * or, when several do, the one whose `sourceHandle` is the step's reported
 * `outcome.branch` (the rule of the editor's `pathFromHistory`). Undefined
 * when that does not single one out.
 */
function stepEdge(
  workflowDef: Workflow,
  item: WorkflowHistoryItem
): Workflow["flow"]["edges"][number] | undefined {
  const edges = workflowDef.flow.edges.filter(
    (e) => e.source === item.fromNodeId && e.target === item.toNodeId
  );
  if (edges.length <= 1) {
    return edges[0];
  }
  const branch = item.outcome?.branch;
  if (branch === undefined) {
    return undefined;
  }
  const byBranch = edges.filter((e) => e.sourceHandle === branch);
  return byBranch.length === 1 ? byBranch[0] : undefined;
}

/**
 * Result of `processEvent`.
 */
export interface ProcessEventResult {
  /**
   * Present only when the event was a delivery copy (`event.delivery`):
   * true if the target instance was resumed, false if the delivery was
   * dropped (instance gone / completed / no longer parked on the node).
   */
  delivered?: boolean;
  /**
   * Deliveries scheduled for subscriptions matched by this event
   * (always empty for delivery copies — no fan-out of copies).
   */
  deliveries: ScheduledDelivery[];
}

/**
 * Orchestrates multiple workflows across multiple subjects and domains.
 *
 * WorkflowManager is the top-level coordinator that:
 * - Routes incoming events to the appropriate workflow instances
 * - Manages workflow lifecycle (start, resume, complete)
 * - Handles state persistence via WorkflowMemory
 * - Enforces workflow frequency rules (one_time, every_rematch, every_match)
 *
 * Each combination of (domain, workflowId, subjectId) can have multiple
 * workflow instances depending on the frequency configuration.
 *
 * @example
 * ```typescript
 * const manager = new WorkflowManager({
 *   workflowStore: new InMemoryWorkflowStore([...]),
 *   workflowMemory: new InMemoryWorkflowMemory(),
 *   workflowScheduler: new InMemoryWorkflowScheduler(),
 *   nodeModels: { Trigger: TriggerModel, Action: ActionModel, Exit: ExitModel },
 *   // fallback for events without top-level domain/subjectId:
 *   eventExtractor: (event) => [event.data.domain, event.data.userId],
 * });
 *
 * // The single entry point for every incoming message — including delivery
 * // copies relayed by the scheduler for cross-subject subscriptions.
 * await manager.processEvent({ id, type: 'user_signup', time: Date.now(), data: {...} });
 * ```
 */
export class WorkflowManager {
  /** Storage backend for workflow definitions */
  private workflowStore: WorkflowStore;
  /** Storage backend for workflow execution contexts */
  private workflowMemory: WorkflowMemory;
  /** Scheduler for time-based workflow events */
  private workflowScheduler: WorkflowScheduler;
  /** Map of node type names to their NodeModel classes */
  private nodeModels: NodeModelRegistry;
  /** Optional storage backend for cross-subject event subscriptions */
  private subscriptionStore?: SubscriptionStore;
  /** Fallback for events without explicit envelope routing */
  private eventExtractor?: (event: Event) => [string, string];
  /** Where lifecycle output goes, or a factory resolving one per event */
  private logger: Logger | ((event: Event) => Logger);
  /** Host-provided additions to every node's services */
  private nodeServices?:
    | NodeServicesExtension
    | ((context: NodeServicesContext) => NodeServicesExtension);
  /** Host-provided namespaces of the resolution scope */
  private scopeExtensions?:
    | ScopeExtensions
    | ((context: NodeServicesContext) => ScopeExtensions);
  /** Host lifecycle hooks, or a factory resolving them per event */
  private lifecycleHooks?:
    | LifecycleHooks
    | ((context: NodeServicesContext) => LifecycleHooks);
  /** See {@link WorkflowManagerConfig.maxHistoryItems} */
  private maxHistoryItems?: number;
  /** See {@link WorkflowManagerConfig.maxStepsPerEvent} */
  private maxStepsPerEvent?: number;
  /** See {@link WorkflowManagerConfig.isRetryableError} */
  private isRetryableError?: WorkflowManagerConfig["isRetryableError"];

  /**
   * Creates a new WorkflowManager instance.
   * @param config - Configuration options including storage backends and node models
   */
  constructor(config: WorkflowManagerConfig) {
    this.workflowStore = config.workflowStore;
    this.workflowMemory = config.workflowMemory;
    this.workflowScheduler = config.workflowScheduler;
    this.nodeModels = config.nodeModels;
    this.subscriptionStore = config.subscriptionStore;
    this.eventExtractor = config.eventExtractor;
    this.logger = config.logger ?? defaultLogger;
    this.nodeServices = config.nodeServices;
    this.scopeExtensions = config.scopeExtensions;
    this.lifecycleHooks = config.lifecycleHooks;
    this.maxHistoryItems = config.maxHistoryItems;
    this.maxStepsPerEvent = config.maxStepsPerEvent;
    this.isRetryableError = config.isRetryableError;
  }

  /**
   * Build one workflow run's model: host services and scope extensions
   * resolved for this event, engine-owned keys on top.
   */
  private createWorkflowModel(
    workflowDef: Workflow,
    context: NodeServicesContext,
    logger: Logger,
    hooks: LifecycleHooks = {}
  ): WorkflowModel {
    const scopeExtensions =
      typeof this.scopeExtensions === "function"
        ? this.scopeExtensions(context)
        : this.scopeExtensions;
    const beforeStart = hooks.beforeStartInstance;
    const model: WorkflowModel = new WorkflowModel(
      workflowDef,
      this.nodeModels,
      this.buildNodeServices(context, logger),
      {
        scopeExtensions,
        ...(this.maxHistoryItems ? { maxHistoryItems: this.maxHistoryItems } : {}),
        ...(this.maxStepsPerEvent !== undefined
          ? { maxStepsPerEvent: this.maxStepsPerEvent }
          : {}),
        ...(beforeStart
          ? {
              startGate: async (event: Event) =>
                startRefusalReason(
                  await infrastructure(() =>
                    beforeStart({
                      domain: context.domain,
                      subjectId: context.subjectId,
                      workflowId: context.workflowId,
                      instanceId: model.instanceId,
                      event,
                      workflow: workflowDef,
                      startNodeId: model.getStartNode()?.getId() ?? "",
                    })
                  )
                ),
            }
          : {}),
      }
    );
    return model;
  }

  /** Resolve the lifecycle hooks for one event and workflow. */
  private resolveHooks(context: NodeServicesContext): LifecycleHooks {
    const hooks =
      typeof this.lifecycleHooks === "function"
        ? this.lifecycleHooks(context)
        : this.lifecycleHooks;
    return hooks ?? {};
  }

  /** Run one notification hook; a throw is logged and swallowed. */
  private async callHook<P extends InstanceHookBase>(
    name: "onInstanceStarted" | "onStep" | "onInstanceEnded",
    hook: ((payload: P) => void | Promise<void>) | undefined,
    payload: P,
    logger: Logger
  ): Promise<void> {
    if (!hook) {
      return;
    }
    try {
      await hook(payload);
    } catch (error) {
      logger.warn("hook.failed", {
        hook: name,
        domain: payload.domain,
        subjectId: payload.subjectId,
        workflowId: payload.workflowId,
        instanceId: payload.instanceId,
        eventId: payload.event.id,
        eventType: payload.event.type,
        error: errorMeta(error),
      });
    }
  }

  /**
   * Fire the notification hooks for what one event did to an instance: the
   * history items it appended (`historyFrom` = items recorded before it,
   * dropped ones included), in order. Called
   * after the context is persisted.
   */
  private async emitLifecycle(
    hooks: LifecycleHooks,
    workflowDef: Workflow,
    context: Context,
    historyFrom: number,
    base: Omit<InstanceHookBase, "instanceId">,
    logger: Logger
  ): Promise<void> {
    if (!hooks.onInstanceStarted && !hooks.onStep && !hooks.onInstanceEnded) {
      return;
    }
    const nodeType = (id: string | null | undefined) =>
      workflowDef.flow.nodes.find((n) => n.id === id)?.type;
    const payloadBase = { ...base, instanceId: context.instanceId };

    // historyFrom counts every item recorded before this event, dropped ones
    // included, so the new items are found even after the cap dropped some.
    const history = context.history ?? [];
    const newCount =
      history.length + (context.historyDropped ?? 0) - historyFrom;
    const firstNew = Math.max(0, history.length - newCount);
    // Nodes entered and edges taken by the kept history before the item at
    // hand, so onStep can say whether this run is there for the first time.
    const seenNodes = new Set<string>();
    const seenEdges = new Set<string>();
    const edgeOfStep = (item: WorkflowHistoryItem) =>
      stepEdge(workflowDef, item);
    const markSeen = (item: WorkflowHistoryItem) => {
      if (item.fromNodeId) seenNodes.add(item.fromNodeId);
      if (item.toNodeId) seenNodes.add(item.toNodeId);
      if (item.type === "step") {
        const edge = edgeOfStep(item);
        if (edge) seenEdges.add(edge.id);
      }
    };
    for (const item of history.slice(0, firstNew)) {
      markSeen(item);
    }
    for (const item of history.slice(firstNew)) {
      if (item.type === "started") {
        await this.callHook(
          "onInstanceStarted",
          hooks.onInstanceStarted,
          {
            ...payloadBase,
            startedAt: context.startedAt,
            startNodeId: item.toNodeId ?? "",
          },
          logger
        );
      } else if (item.type === "step" && item.fromNodeId && item.toNodeId) {
        const edge = edgeOfStep(item);
        // fromNodeId counts as entered: a capped history may have lost the
        // item that brought the run there.
        seenNodes.add(item.fromNodeId);
        const firstEntry = !seenNodes.has(item.toNodeId);
        const firstEdgeUse = edge ? !seenEdges.has(edge.id) : false;
        await this.callHook(
          "onStep",
          hooks.onStep,
          {
            ...payloadBase,
            fromNodeId: item.fromNodeId,
            toNodeId: item.toNodeId,
            fromNodeType: nodeType(item.fromNodeId),
            toNodeType: nodeType(item.toNodeId),
            ...(edge ? { edgeId: edge.id } : {}),
            ...(edge?.sourceHandle ? { sourceHandle: edge.sourceHandle } : {}),
            firstEntry,
            firstEdgeUse,
            time: item.time,
            ...(item.outcome ? { outcome: item.outcome } : {}),
          },
          logger
        );
      } else if (item.type === "completed" || item.type === "ended") {
        await this.callHook(
          "onInstanceEnded",
          hooks.onInstanceEnded,
          {
            ...payloadBase,
            reason:
              item.type === "completed"
                ? "completed"
                : (context.endReason ?? item.reason ?? "ended"),
            lastNodeId: item.fromNodeId ?? null,
            startedAt: context.startedAt,
            endedAt: item.time,
            ...(item.outcome ? { outcome: item.outcome } : {}),
            context,
          },
          logger
        );
      }
      markSeen(item);
    }
  }

  /**
   * Resolve the logger for one event. With a factory logger this is where a
   * host's per-event child logger (already carrying its correlation fields)
   * enters the engine.
   */
  private resolveLogger(event: Event): Logger {
    return typeof this.logger === "function" ? this.logger(event) : this.logger;
  }

  /**
   * Build the services object handed to every node of one workflow run:
   * the host's additions first, then the engine-owned keys, which win.
   * `instanceId` is filled in by the WorkflowModel once it starts.
   */
  private buildNodeServices(
    context: NodeServicesContext,
    logger: Logger
  ): NodeServices {
    const extension =
      typeof this.nodeServices === "function"
        ? this.nodeServices(context)
        : this.nodeServices;
    return {
      ...extension,
      scheduler: this.workflowScheduler,
      logger,
      instance: {
        domain: context.domain,
        subjectId: context.subjectId,
        workflowId: context.workflowId,
        instanceId: "",
      },
    };
  }

  /**
   * Resolve an event's routing. Explicit envelope fields (`event.domain` +
   * `event.subjectId`) always win; the configured `eventExtractor` is the
   * fallback for events that don't carry them. This precedence is what makes
   * engine-created delivery copies self-routing under any host configuration.
   */
  private resolveRouting(event: Event): [string, string] {
    if (event.domain != null && event.subjectId != null) {
      return [event.domain, event.subjectId];
    }
    if (this.eventExtractor) {
      return this.eventExtractor(event);
    }
    throw new Error(
      `Cannot route event ${event.id} (${event.type}): it carries no domain/subjectId and no eventExtractor is configured`
    );
  }

  /**
   * Process an event — the single entry point for every incoming message.
   *
   * - A delivery copy (`event.delivery` present) is routed straight to
   *   the targeted resume (`deliverEvent`) of exactly one instance; normal
   *   matching never runs for it. Scheduled timeouts (`system:timeout`)
   *   carry the same addressing and take the same path.
   * - Any other event is routed to the workflows of its subject as before;
   *   afterwards, if a subscriptionStore is configured, subscriptions
   *   matching the event are looked up and one delivery copy per subscriber
   *   is scheduled through the workflowScheduler (delay 0) — the copy comes
   *   back through `processEvent` in the subscriber's own ordering scope.
   *
   * When a workflow fails for a retryable reason (see
   * {@link WorkflowManagerConfig.isRetryableError}), the others are still
   * handled and then the call rejects with a {@link ProcessEventError}. Hand
   * the same event (same `id` and `time`) to `processEvent` again: instances
   * that already handled it are skipped, it does not start a second one, and
   * an instance whose node threw a `RetryableError` goes on from that node.
   *
   * @param event - The event to process
   * @returns What happened: `delivered` for delivery copies, `deliveries`
   *          scheduled for matched subscriptions
   */
  async processEvent(event: Event): Promise<ProcessEventResult> {
    const logger = this.resolveLogger(event);
    const delivery = event.delivery;
    if (delivery) {
      const [domain, subjectId] = this.resolveRouting(event);
      const delivered = await this.deliverEvent(
        domain,
        delivery.workflowId,
        subjectId,
        delivery.instanceId,
        event,
        logger
      );
      return { delivered, deliveries: [] };
    }

    // Extract domain and subject ID from the event
    const [domain, subjectId] = this.resolveRouting(event);

    // Get all workflow definitions for this domain
    const workflows = await this.workflowStore.getAllWorkflows(domain);

    const failures: ProcessEventFailure[] = [];

    // Process each workflow that should handle this event
    for (const workflowDef of workflows) {
      // Skip disabled workflows. Backward-compatible: only an explicit
      // `enabled === false` disables; `undefined` keeps existing workflows
      // running. This is a hard off — neither new instances are started nor
      // active ones resumed; their contexts are preserved and resume if the
      // workflow is re-enabled.
      if (workflowDef.options.enabled === false) {
        logger.debug("instance.skipped", {
          domain,
          subjectId,
          workflowId: workflowDef.id,
          eventId: event.id,
          eventType: event.type,
          reason: "workflow_disabled",
        });
        continue;
      }

      try {
        await this.processWorkflowForEvent(
          workflowDef,
          event,
          domain,
          subjectId,
          logger
        );
      } catch (error) {
        const retryable = this.willRetry(error, event, workflowDef.id);
        logger.error("workflow.error", {
          domain,
          subjectId,
          workflowId: workflowDef.id,
          eventId: event.id,
          eventType: event.type,
          retryable,
          error: errorMeta(error),
        });
        // Continue processing other workflows even if one fails
        if (retryable) {
          failures.push({ workflowId: workflowDef.id, error });
        }
      }
    }

    // Cross-subject subscriptions: schedule one delivery copy per subscriber.
    // Errors propagate — an at-least-once transport retries the whole
    // message; duplicate schedules are absorbed by transport dedup and
    // deliverEvent's idempotency.
    const deliveries = await this.scheduleDeliveries(event, logger);

    if (failures.length > 0) {
      throw new ProcessEventError(event, failures);
    }
    return { deliveries };
  }

  /** The engine's verdict on an error, or the host's (`isRetryableError`). */
  private willRetry(error: unknown, event: Event, workflowId: string): boolean {
    const retryable = isRetryable(error);
    return this.isRetryableError
      ? this.isRetryableError(error, { event, workflowId, retryable })
      : retryable;
  }

  /**
   * Save an instance whose node asked for a redelivery (`RetryableError`),
   * parked on that node with `pendingEvent` set, so the redelivery does not
   * repeat the nodes before it. Does nothing for other errors, nor before the
   * instance has started. A failure to save is only logged: the event comes
   * back anyway and then repeats the whole attempt.
   */
  private async saveProgress(
    workflow: WorkflowModel,
    workflowDef: Workflow,
    error: unknown,
    historyFrom: number,
    base: Omit<InstanceHookBase, "instanceId">,
    hooks: LifecycleHooks,
    logger: Logger
  ): Promise<void> {
    const { domain, subjectId, workflowId, event } = base;
    if (!isRetryRequest(error) || !workflow.triggerEvent) {
      return;
    }
    const meta = {
      domain,
      subjectId,
      workflowId,
      instanceId: workflow.instanceId,
      nodeId: workflow.currentNode?.getId(),
      eventId: event.id,
      eventType: event.type,
    };
    workflow.pendingEvent = { id: event.id, time: event.time };
    try {
      await this.persistInstance(workflow, domain, workflowId, subjectId, logger);
    } catch (saveError) {
      logger.warn("instance.progress_not_saved", {
        ...meta,
        error: errorMeta(saveError),
      });
      return;
    }
    logger.info("instance.pending_retry", meta);
    await this.emitLifecycle(
      hooks,
      workflowDef,
      workflow.getContext(),
      historyFrom,
      base,
      logger
    );
  }

  /**
   * Match an event against registered subscriptions and schedule one
   * delivery copy per subscriber through the workflowScheduler (delay 0).
   * No-op (empty result) when subscriptions are off or nothing matches.
   */
  private async scheduleDeliveries(
    event: Event,
    logger: Logger
  ): Promise<ScheduledDelivery[]> {
    const matches = await this.matchSubscriptions(event);
    const deliveries: ScheduledDelivery[] = [];

    for (const subscription of matches) {
      const deliveryEvent = this.createDeliveryEvent(event, subscription);
      const scheduleId = await this.workflowScheduler.schedule(
        deliveryEvent,
        0
      );
      deliveries.push({
        scheduleId,
        workflowId: subscription.workflowId,
        subjectId: subscription.subjectId,
        instanceId: subscription.instanceId,
        nodeId: subscription.nodeId,
        matchSubjectId: subscription.matchSubjectId,
      });
      logger.info("subscription.matched", {
        domain: subscription.domain,
        subjectId: subscription.subjectId,
        workflowId: subscription.workflowId,
        instanceId: subscription.instanceId,
        nodeId: subscription.nodeId,
        eventId: event.id,
        eventType: event.type,
        matchSubjectId: subscription.matchSubjectId,
        scheduleId,
      });
    }

    return deliveries;
  }

  /**
   * Process a specific workflow definition for an event
   * @param workflowDef - The workflow definition
   * @param event - The event to process
   * @param domain - The domain identifier
   * @param subjectId - The subject ID extracted from the event
   */
  private async processWorkflowForEvent(
    workflowDef: Workflow,
    event: Event,
    domain: string,
    subjectId: string,
    logger: Logger
  ): Promise<void> {
    // Load all existing contexts for this workflow and subject
    const contexts = await infrastructure(() =>
      this.workflowMemory.getContexts(domain, workflowDef.id, subjectId)
    );

    // Separate the instances that were active when this event first arrived
    // from the completed ones. An instance this event already completed (an
    // earlier delivery of it) was active then, and the frequency rules must
    // see it that way or a redelivery could start another instance.
    const wasActive = (ctx: Context) =>
      !ctx.isCompleted || isSameEvent(ctx.lastEvent, event);
    const activeContexts = contexts.filter(wasActive);
    const completedContexts = contexts.filter((ctx) => !wasActive(ctx));

    // Process all active instances with this event. One that asks for a retry
    // does not keep the event from the others, nor from starting a new one.
    let retryRequest: { error: unknown } | undefined;
    for (const context of activeContexts) {
      if (isSameEvent(context.lastEvent, event)) {
        this.logAlreadyProcessed(
          workflowDef.id,
          context.instanceId,
          event,
          domain,
          subjectId,
          logger
        );
        continue;
      }
      try {
        await this.resumeWorkflowInstance(
          workflowDef,
          context,
          event,
          domain,
          subjectId,
          logger
        );
      } catch (error) {
        if (!isRetryRequest(error)) {
          throw error;
        }
        retryRequest ??= { error };
      }
    }

    await this.startInstanceForEvent(
      workflowDef,
      event,
      domain,
      subjectId,
      contexts,
      activeContexts,
      completedContexts,
      logger
    );
    if (retryRequest) {
      throw retryRequest.error;
    }
  }

  /**
   * Start a new instance on an event, if it is not one an earlier delivery of
   * the event started and the frequency rules allow it.
   */
  private async startInstanceForEvent(
    workflowDef: Workflow,
    event: Event,
    domain: string,
    subjectId: string,
    contexts: Context[],
    activeContexts: Context[],
    completedContexts: Context[],
    logger: Logger
  ): Promise<void> {
    // A timeout is engine-authored and belongs to the instance that
    // scheduled it; it never starts a workflow. (Addressed timeouts never get
    // here — they take the delivery path; this covers unaddressed ones
    // scheduled before 0.4.0.)
    if (event.type === TIMEOUT_EVENT_TYPE) {
      return;
    }

    // An earlier delivery of this event already started its instance.
    const instanceId = startedInstanceId(
      domain,
      workflowDef.id,
      subjectId,
      event
    );
    const started = contexts.find((ctx) => ctx.instanceId === instanceId);
    if (started) {
      // Unless it was skipped or resumed with this event just now.
      if (
        !isSameEvent(started.lastEvent, event) &&
        !isSameEvent(started.pendingEvent, event)
      ) {
        this.logAlreadyProcessed(workflowDef.id, instanceId, event, domain, subjectId, logger);
      }
      return;
    }

    // Check if we should start a new instance based on frequency
    const canStartNew = this.canStartNewInstance(
      workflowDef,
      activeContexts,
      completedContexts
    );

    if (canStartNew) {
      await this.tryStartNewWorkflowInstance(
        workflowDef,
        instanceId,
        event,
        domain,
        subjectId,
        logger
      );
    } else if (activeContexts.length === 0) {
      logger.debug("instance.skipped", {
        domain,
        subjectId,
        workflowId: workflowDef.id,
        eventId: event.id,
        eventType: event.type,
        reason: "frequency",
      });
    }
  }

  private logAlreadyProcessed(
    workflowId: string,
    instanceId: string,
    event: Event,
    domain: string,
    subjectId: string,
    logger: Logger
  ): void {
    logger.info("instance.skipped", {
      domain,
      subjectId,
      workflowId,
      instanceId,
      eventId: event.id,
      eventType: event.type,
      reason: "already_processed",
    });
  }

  /**
   * Check if a new workflow instance can be started based on frequency option
   * @param workflowDef - The workflow definition
   * @param activeContexts - Currently active workflow instances
   * @param completedContexts - Completed workflow instances
   * @returns true if a new instance can be started
   */
  private canStartNewInstance(
    workflowDef: Workflow,
    activeContexts: Context[],
    completedContexts: Context[]
  ): boolean {
    const frequency = workflowDef.options.frequency;

    if (!frequency) {
      // No frequency specified - default to one_time behavior
      return activeContexts.length === 0 && completedContexts.length === 0;
    }

    if (frequency.type === "one_time") {
      // Can only start if no instances exist at all
      return activeContexts.length === 0 && completedContexts.length === 0;
    }

    if (frequency.type === "every_rematch") {
      // Can't start if there's already an active instance
      if (activeContexts.length > 0) {
        return false;
      }

      // Check interval since last completed instance
      if (frequency.interval && completedContexts.length > 0) {
        const mostRecentCompleted = completedContexts.reduce((latest, ctx) =>
          ctx.startedAt > latest.startedAt ? ctx : latest
        );

        const intervalMs = frequency.interval * 1000;
        const timeSinceLastStart = Date.now() - mostRecentCompleted.startedAt;

        return timeSinceLastStart >= intervalMs;
      }

      // No interval restriction or no completed instances - can start
      return true;
    }

    if (frequency.type === "every_match") {
      // Every matching event starts its own instance, concurrent with the
      // active ones. The interval is measured from the most recent start of
      // any instance, active or completed.
      if (frequency.interval) {
        const all = [...activeContexts, ...completedContexts];
        if (all.length > 0) {
          const lastStartedAt = Math.max(...all.map((ctx) => ctx.startedAt));
          return Date.now() - lastStartedAt >= frequency.interval * 1000;
        }
      }
      return true;
    }

    // Unknown frequency type - default to not starting
    return false;
  }

  /**
   * Try to start a new workflow instance for a subject
   * Only saves context if the workflow actually started (start node accepted the event)
   * @param workflowDef - The workflow definition
   * @param instanceId - Id of the new instance (see `startedInstanceId`)
   * @param event - The triggering event
   * @param domain - The domain identifier
   * @param subjectId - The subject ID
   */
  private async tryStartNewWorkflowInstance(
    workflowDef: Workflow,
    instanceId: string,
    event: Event,
    domain: string,
    subjectId: string,
    logger: Logger
  ): Promise<void> {
    const servicesContext = { event, domain, subjectId, workflowId: workflowDef.id };
    const hooks = this.resolveHooks(servicesContext);
    const workflow = this.createWorkflowModel(
      workflowDef,
      servicesContext,
      logger,
      hooks
    );
    workflow.instanceId = instanceId;
    workflow.start();

    const startNode = workflow.getStartNode();

    try {
      await workflow.acceptEvent(event);
    } catch (error) {
      logger.error("instance.error", {
        domain,
        subjectId,
        workflowId: workflowDef.id,
        instanceId: workflow.instanceId,
        eventId: event.id,
        eventType: event.type,
        phase: "start",
        error: errorMeta(error),
      });
      if (this.willRetry(error, event, workflowDef.id)) {
        await this.saveProgress(
          workflow,
          workflowDef,
          error,
          0,
          { domain, subjectId, workflowId: workflowDef.id, event },
          hooks,
          logger
        );
      }
      throw error;
    }

    // The host's beforeStartInstance hook refused the start: nothing past
    // the start node ran and nothing is persisted.
    if (workflow.startRefusal !== undefined) {
      logger.info("instance.skipped", {
        domain,
        subjectId,
        workflowId: workflowDef.id,
        eventId: event.id,
        eventType: event.type,
        reason: workflow.startRefusal,
        refusedBy: "beforeStartInstance",
      });
      return;
    }

    // If workflow is still waiting on the start node, it wasn't triggered by this event
    if (
      workflow.getStatus() === WorkflowStatus.Waiting &&
      workflow.getCurrentNode()?.equals(startNode)
    ) {
      return;
    }

    workflow.lastEvent = { id: event.id, time: event.time };
    await this.persistInstance(
      workflow,
      domain,
      workflowDef.id,
      subjectId,
      logger
    );
    await this.emitLifecycle(
      hooks,
      workflowDef,
      workflow.getContext(),
      0,
      { domain, subjectId, workflowId: workflowDef.id, event },
      logger
    );
  }

  /**
   * Resume an existing workflow instance and process an event
   * @param workflowDef - The workflow definition
   * @param context - The existing context
   * @param event - The event to process
   * @param domain - The domain identifier
   * @param subjectId - The subject ID
   */
  private async resumeWorkflowInstance(
    workflowDef: Workflow,
    context: Context,
    event: Event,
    domain: string,
    subjectId: string,
    logger: Logger
  ): Promise<void> {
    const servicesContext = { event, domain, subjectId, workflowId: workflowDef.id };
    const hooks = this.resolveHooks(servicesContext);
    const lastEvent = { id: event.id, time: event.time };
    if (this.isOrphaned(workflowDef, context)) {
      await this.endOrphanedInstance(
        domain,
        subjectId,
        { ...context, lastEvent },
        event,
        logger,
        hooks
      );
      return;
    }

    const historyFrom =
      (context.history?.length ?? 0) + (context.historyDropped ?? 0);
    const workflow = this.createWorkflowModel(
      workflowDef,
      servicesContext,
      logger,
      hooks
    );
    workflow.setContext(context);
    workflow.start();

    try {
      await workflow.acceptEvent(event);
    } catch (error) {
      logger.error("instance.error", {
        domain,
        subjectId,
        workflowId: workflowDef.id,
        instanceId: context.instanceId,
        nodeId: context.currentNodeId,
        eventId: event.id,
        eventType: event.type,
        phase: "resume",
        error: errorMeta(error),
      });
      if (this.willRetry(error, event, workflowDef.id)) {
        await this.saveProgress(
          workflow,
          workflowDef,
          error,
          historyFrom,
          { domain, subjectId, workflowId: workflowDef.id, event },
          hooks,
          logger
        );
      }
      throw error;
    }

    workflow.lastEvent = lastEvent;
    this.settlePending(workflow, context, event);
    await this.persistInstance(
      workflow,
      domain,
      workflowDef.id,
      subjectId,
      logger
    );
    await this.emitLifecycle(
      hooks,
      workflowDef,
      workflow.getContext(),
      historyFrom,
      { domain, subjectId, workflowId: workflowDef.id, event },
      logger
    );
  }

  /**
   * Persist a workflow instance and synchronize its event subscriptions.
   *
   * Without a subscriptionStore this is a plain saveContext. With one, the
   * parked node's declared subscription (via `NodeModel.getSubscription`) is
   * diffed against the subscriptions recorded on the context:
   * - new subscriptions are registered BEFORE the context is saved — a crash
   *   in between leaves an orphan subscription (harmless: dropped on delivery
   *   and TTL-cleaned), never a parked instance nobody can resume;
   * - stale subscriptions (node advanced, instance completed, timeout fired)
   *   are deleted AFTER the save, for the same reason; a failure to delete
   *   them is only logged (their deliveries are dropped, TTL removes them).
   *
   * @param workflow - The workflow model after event processing
   * @param domain - The domain identifier
   * @param workflowId - The workflow definition id
   * @param subjectId - The subject the instance lives under
   */
  private async persistInstance(
    workflow: WorkflowModel,
    domain: string,
    workflowId: string,
    subjectId: string,
    logger: Logger
  ): Promise<void> {
    const context = workflow.getContext();

    if (!this.subscriptionStore) {
      await infrastructure(() =>
        this.workflowMemory.saveContext(domain, workflowId, subjectId, context)
      );
      return;
    }

    const previous = context.subscriptions ?? [];
    const desired: ContextSubscription[] = [];
    let ttlSeconds: number | undefined;

    if (!context.isCompleted && context.currentNodeId) {
      const node = workflow.getNode(context.currentNodeId);
      const request = node ? await node.getSubscription(context) : null;
      if (request) {
        desired.push({
          eventType: request.eventType,
          matchSubjectId: request.matchSubjectId,
          nodeId: context.currentNodeId,
        });
        ttlSeconds = request.ttlSeconds;
      }
    }

    const sameSubscription = (a: ContextSubscription, b: ContextSubscription) =>
      a.eventType === b.eventType &&
      a.matchSubjectId === b.matchSubjectId &&
      a.nodeId === b.nodeId;

    const toAdd = desired.filter(
      (d) => !previous.some((p) => sameSubscription(p, d))
    );
    const toRemove = previous.filter(
      (p) => !desired.some((d) => sameSubscription(p, d))
    );

    const subscriptionStore = this.subscriptionStore;
    for (const sub of toAdd) {
      logger.info("subscription.registered", {
        domain,
        subjectId,
        workflowId,
        instanceId: context.instanceId,
        nodeId: sub.nodeId,
        eventType: sub.eventType,
        matchSubjectId: sub.matchSubjectId,
      });
      await infrastructure(() =>
        subscriptionStore.put({
          domain,
          eventType: sub.eventType,
          matchSubjectId: sub.matchSubjectId,
          workflowId,
          subjectId,
          instanceId: context.instanceId,
          nodeId: sub.nodeId,
          createdAt: Date.now(),
          ttl:
            Math.floor(Date.now() / 1000) +
            (ttlSeconds ?? DEFAULT_SUBSCRIPTION_TTL_SECONDS),
        })
      );
    }

    // Remove the key entirely when empty: assigning `undefined` breaks
    // storage backends that reject undefined values (e.g. DynamoDB marshalling).
    if (desired.length > 0) {
      context.subscriptions = desired;
    } else {
      delete context.subscriptions;
    }
    await infrastructure(() =>
      this.workflowMemory.saveContext(domain, workflowId, subjectId, context)
    );

    if (toRemove.length > 0) {
      for (const sub of toRemove) {
        logger.info("subscription.removed", {
          domain,
          subjectId,
          workflowId,
          instanceId: context.instanceId,
          nodeId: sub.nodeId,
          eventType: sub.eventType,
          matchSubjectId: sub.matchSubjectId,
        });
      }
      // Best effort, like in endContext: the context is saved, so failing now
      // would only lose the lifecycle hooks (a retry skips the instance).
      try {
        await subscriptionStore.delete(
          toRemove.map((sub) => ({
            domain,
            eventType: sub.eventType,
            matchSubjectId: sub.matchSubjectId,
            workflowId,
            subjectId,
            instanceId: context.instanceId,
            nodeId: sub.nodeId,
          }))
        );
      } catch (error) {
        logger.warn("subscription.cleanup_failed", {
          domain,
          subjectId,
          workflowId,
          instanceId: context.instanceId,
          error: errorMeta(error),
        });
      }
    }
  }

  /**
   * Find subscriptions matching an event: subscriptions in this event's
   * domain, for this event's type, whose matchSubjectId equals the event's own
   * subject id — plus wildcard subscriptions for the same event type.
   *
   * Internal step of `processEvent`, which calls this and schedules the
   * deliveries automatically.
   *
   * Returns an empty array when no subscriptionStore is configured, and for
   * delivery events (a delivered copy must not fan out again).
   *
   * @param event - The event to match against registered subscriptions
   * @returns Matching subscriptions (possibly empty)
   */
  private async matchSubscriptions(event: Event): Promise<Subscription[]> {
    if (!this.subscriptionStore) {
      return [];
    }
    if (event.delivery) {
      return [];
    }
    const [domain, subjectId] = this.resolveRouting(event);
    return this.subscriptionStore.match(domain, event.type, subjectId);
  }

  /**
   * Build the delivery copy of an event for one matched subscription:
   * the event retargeted at the subscriber via the envelope (top-level
   * `domain`/`subjectId`/`delivery` — see the standalone
   * `createDeliveryEvent` for the shape). Internal step of `processEvent`.
   *
   * @param event - The original event that matched the subscription
   * @param subscription - The matched subscription
   * @returns The event copy to relay to the subscriber
   */
  private createDeliveryEvent(event: Event, subscription: Subscription): Event {
    const [, sourceSubjectId] = this.resolveRouting(event);
    return createDeliveryEvent(event, subscription, sourceSubjectId);
  }

  /**
   * Deliver an event to one specific workflow instance (targeted resume).
   *
   * Unlike normal routing, this never starts new instances and never touches
   * any other instance: it loads exactly the addressed context, lets the
   * parked node accept the event, and persists the result (including
   * subscription cleanup). Internal step of `processEvent`, which calls this
   * for delivery copies (`event.delivery`).
   *
   * The delivery is dropped (with a log, returning false) when the workflow
   * or instance is gone, the instance already completed, or it is no longer
   * parked on the node recorded in `event.delivery.nodeId`, or it already
   * got this subscription delivery — this makes redelivery of the same event
   * idempotent.
   *
   * @param domain - The domain identifier
   * @param workflowId - The workflow definition id
   * @param subjectId - The subject the target instance lives under
   * @param instanceId - The target workflow instance
   * @param event - The event to deliver (typically a delivery copy carrying
   *          `event.delivery`)
   * @returns True if the instance was resumed, false if the delivery was dropped
   */
  private async deliverEvent(
    domain: string,
    workflowId: string,
    subjectId: string,
    instanceId: string,
    event: Event,
    logger: Logger = this.resolveLogger(event)
  ): Promise<boolean> {
    const base = {
      domain,
      subjectId,
      workflowId,
      instanceId,
      eventId: event.id,
      eventType: event.type,
    };

    const workflowDef = await this.workflowStore.getWorkflow(
      domain,
      workflowId
    );
    if (!workflowDef) {
      logger.warn("delivery.dropped", { ...base, reason: "workflow_not_found" });
      return false;
    }
    if (workflowDef.options.enabled === false) {
      logger.warn("delivery.dropped", { ...base, reason: "workflow_disabled" });
      return false;
    }

    const contexts = await this.workflowMemory.getContexts(
      domain,
      workflowId,
      subjectId
    );
    const context = contexts.find((ctx) => ctx.instanceId === instanceId);
    if (!context) {
      logger.warn("delivery.dropped", { ...base, reason: "instance_not_found" });
      return false;
    }
    if (context.isCompleted) {
      logger.warn("delivery.dropped", {
        ...base,
        reason: "instance_completed",
      });
      return false;
    }

    const servicesContext = { event, domain, subjectId, workflowId };
    const hooks = this.resolveHooks(servicesContext);
    if (this.isOrphaned(workflowDef, context)) {
      await this.endOrphanedInstance(domain, subjectId, context, event, logger, hooks);
      return false;
    }

    const delivery = event.delivery;
    // Redelivered after a node further on asked for a retry: go on from there.
    const pending = isSameEvent(context.pendingEvent, event);
    if (
      !pending &&
      delivery?.nodeId &&
      context.currentNodeId !== delivery.nodeId
    ) {
      logger.warn("delivery.dropped", {
        ...base,
        reason: "node_advanced",
        nodeId: delivery.nodeId,
        currentNodeId: context.currentNodeId,
      });
      return false;
    }

    // A copy of an event another subject caused, as opposed to a timeout or a
    // resume. A redelivered source event schedules its copies again, and the
    // instance may by then wait for the same event type on another node.
    const isSubscriptionDelivery =
      delivery !== undefined &&
      event.type !== TIMEOUT_EVENT_TYPE &&
      event.type !== RESUME_EVENT_TYPE;
    if (isSubscriptionDelivery && isSameEvent(context.lastDelivery, event)) {
      logger.info("delivery.dropped", { ...base, reason: "already_processed" });
      return false;
    }

    const historyFrom =
      (context.history?.length ?? 0) + (context.historyDropped ?? 0);
    const workflow = this.createWorkflowModel(
      workflowDef,
      servicesContext,
      logger,
      hooks
    );
    workflow.setContext(context);
    workflow.start();

    const nodeIdBefore = context.currentNodeId;
    try {
      await workflow.acceptEvent(event);
    } catch (error) {
      logger.error("instance.error", {
        ...base,
        nodeId: nodeIdBefore,
        phase: "deliver",
        error: errorMeta(error),
      });
      await this.saveProgress(
        workflow,
        workflowDef,
        error,
        historyFrom,
        { domain, subjectId, workflowId, event },
        hooks,
        logger
      );
      throw error;
    }

    if (isSubscriptionDelivery) {
      workflow.lastDelivery = { id: event.id, time: event.time };
    }
    this.settlePending(workflow, context, event);
    const updatedContext = workflow.getContext();
    const resumed =
      updatedContext.isCompleted === true ||
      updatedContext.currentNodeId !== nodeIdBefore;

    logger.info("delivery.delivered", { ...base, nodeId: nodeIdBefore, resumed });

    await this.persistInstance(
      workflow,
      domain,
      workflowId,
      subjectId,
      logger
    );
    await this.emitLifecycle(
      hooks,
      workflowDef,
      updatedContext,
      historyFrom,
      { domain, subjectId, workflowId, event },
      logger
    );
    return resumed;
  }

  /**
   * Drop the `pendingEvent` mark once its event was handled, or once another
   * event moved the instance off the node that was waiting for it.
   */
  private settlePending(
    workflow: WorkflowModel,
    before: Context,
    event: Event
  ): void {
    if (
      isSameEvent(workflow.pendingEvent, event) ||
      workflow.getStatus() === WorkflowStatus.Completed ||
      workflow.currentNode?.getId() !== before.currentNodeId
    ) {
      workflow.pendingEvent = undefined;
    }
  }

  /**
   * Whether an active instance is parked on a node that no longer exists in
   * the workflow definition (the node was deleted after the instance parked).
   */
  private isOrphaned(workflowDef: Workflow, context: Context): boolean {
    return (
      !context.isCompleted &&
      context.currentNodeId != null &&
      !workflowDef.flow.nodes.some((node) => node.id === context.currentNodeId)
    );
  }

  /**
   * End an instance whose current node was deleted, instead of failing the
   * resume. Logged as `instance.orphaned`.
   */
  private async endOrphanedInstance(
    domain: string,
    subjectId: string,
    context: Context,
    event: Event,
    logger: Logger,
    hooks: LifecycleHooks
  ): Promise<void> {
    logger.warn("instance.orphaned", {
      domain,
      subjectId,
      workflowId: context.workflowId,
      instanceId: context.instanceId,
      nodeId: context.currentNodeId,
      eventId: event.id,
      eventType: event.type,
    });
    await this.endContext(
      domain,
      subjectId,
      context,
      ORPHANED_REASON,
      logger,
      hooks,
      event
    );
  }

  /**
   * Mark a context completed without running it — the instance is ended
   * where it stands. The context is kept (so `one_time` / interval rules
   * still see it), its subscriptions are removed, and pending timeouts are
   * dropped on arrival because the instance is completed.
   */
  private async endContext(
    domain: string,
    subjectId: string,
    context: Context,
    reason: string,
    logger: Logger,
    hooks: LifecycleHooks,
    event: Event
  ): Promise<void> {
    const now = Date.now();
    const subscriptions = context.subscriptions ?? [];
    const ended: Context = {
      ...context,
      isCompleted: true,
      endReason: reason,
      history: [
        ...(context.history ?? []),
        {
          time: now,
          type: "ended",
          fromNodeId: context.currentNodeId,
          toNodeId: null,
          reason,
          eventId: event.id,
          eventType: event.type,
        },
      ],
    };
    delete ended.subscriptions;

    await this.workflowMemory.saveContext(
      domain,
      context.workflowId,
      subjectId,
      ended
    );
    logger.info("instance.ended", {
      domain,
      subjectId,
      workflowId: context.workflowId,
      instanceId: context.instanceId,
      nodeId: context.currentNodeId,
      reason,
    });
    await this.callHook(
      "onInstanceEnded",
      hooks.onInstanceEnded,
      {
        domain,
        subjectId,
        workflowId: context.workflowId,
        instanceId: context.instanceId,
        event,
        reason,
        lastNodeId: context.currentNodeId,
        startedAt: context.startedAt,
        endedAt: now,
        context: ended,
      },
      logger
    );

    // Best effort after the save: a leftover subscription is harmless (its
    // deliveries are dropped because the instance is completed, and the
    // store's TTL removes it).
    if (this.subscriptionStore && subscriptions.length > 0) {
      for (const sub of subscriptions) {
        logger.info("subscription.removed", {
          domain,
          subjectId,
          workflowId: context.workflowId,
          instanceId: context.instanceId,
          nodeId: sub.nodeId,
          eventType: sub.eventType,
          matchSubjectId: sub.matchSubjectId,
        });
      }
      try {
        await this.subscriptionStore.delete(
          subscriptions.map((sub) => ({
            domain,
            eventType: sub.eventType,
            matchSubjectId: sub.matchSubjectId,
            workflowId: context.workflowId,
            subjectId,
            instanceId: context.instanceId,
            nodeId: sub.nodeId,
          }))
        );
      } catch (error) {
        logger.warn("subscription.cleanup_failed", {
          domain,
          subjectId,
          workflowId: context.workflowId,
          instanceId: context.instanceId,
          error: errorMeta(error),
        });
      }
    }
  }

  /**
   * Query instances across the subjects of a domain: by workflow, subject,
   * current node, status and start time, ordered by `startedAt`, one page at
   * a time (see {@link ContextQuery}).
   *
   * Uses the memory's `findContextsPage` when it has one. Otherwise it reads
   * every match through `findContexts` (or `getAllContexts`) and pages in
   * process, so `limit` saves nothing there but the result shape is the same.
   *
   * @param domain - The domain identifier
   * @param query - Filter, order and page
   * @returns The page's contexts (each with its `subjectId`) and the cursor
   *          of the next page, if any
   */
  async findInstances(domain: string, query: ContextQuery = {}): Promise<ContextPage> {
    if (this.workflowMemory.findContextsPage) {
      return this.workflowMemory.findContextsPage(domain, query);
    }
    const { limit: _limit, cursor: _cursor, ...filters } = query;
    let all: SubjectContext[];
    if (this.workflowMemory.findContexts) {
      all = await this.workflowMemory.findContexts(domain, filters);
    } else {
      const legacy = this.workflowMemory as WorkflowMemory & {
        getAllContexts?: (domain: string) => Promise<SubjectContext[]>;
      };
      if (typeof legacy.getAllContexts !== "function") {
        throw new Error(
          "The configured WorkflowMemory cannot list instances: implement findContexts(domain, query)"
        );
      }
      all = await legacy.getAllContexts(domain);
    }
    return pageContexts(all, query);
  }

  /**
   * Find active contexts of a workflow parked on a node, through the
   * memory's optional `findContexts` (or a `getAllContexts` fallback).
   */
  private async findActiveContexts(
    domain: string,
    workflowId: string,
    nodeId?: string
  ): Promise<SubjectContext[]> {
    const query = {
      workflowId,
      isCompleted: false,
      ...(nodeId !== undefined ? { currentNodeId: nodeId } : {}),
    };
    if (this.workflowMemory.findContexts) {
      return this.workflowMemory.findContexts(domain, query);
    }
    const legacy = this.workflowMemory as WorkflowMemory & {
      getAllContexts?: (domain: string) => Promise<SubjectContext[]>;
    };
    if (typeof legacy.getAllContexts === "function") {
      const all = await legacy.getAllContexts(domain);
      return all.filter((ctx) => matchesContextQuery(ctx, query));
    }
    throw new Error(
      "The configured WorkflowMemory cannot list instances: implement findContexts(domain, query)"
    );
  }

  /**
   * Count the active instances of a workflow per node they are parked on,
   * across all subjects of the domain — e.g. "waiting here" badges in an
   * editor, or a warning before deleting a node.
   *
   * Uses the memory's optional `countActiveContexts` (which a backend can
   * answer from an index alone); without it, counts the active contexts
   * found through `findContexts` (or `getAllContexts`). Nodes with no active
   * instance are left out; instances without a current node are not counted.
   *
   * @param domain - The domain identifier
   * @param workflowId - The workflow definition id
   * @returns Number of active instances keyed by node id
   */
  async countActiveInstancesByNode(
    domain: string,
    workflowId: string
  ): Promise<Record<string, number>> {
    if (this.workflowMemory.countActiveContexts) {
      return this.workflowMemory.countActiveContexts(domain, workflowId);
    }
    const counts: Record<string, number> = {};
    for (const ctx of await this.findActiveContexts(domain, workflowId)) {
      if (ctx.currentNodeId) {
        counts[ctx.currentNodeId] = (counts[ctx.currentNodeId] ?? 0) + 1;
      }
    }
    return counts;
  }

  /**
   * List the active instances of a workflow parked on a node, across all
   * subjects of the domain — e.g. to warn before deleting that node.
   *
   * The node does not have to exist in the current definition any more, so
   * this also finds instances orphaned by an earlier delete. Requires a
   * WorkflowMemory with `findContexts` (or `getAllContexts`).
   *
   * @param domain - The domain identifier
   * @param workflowId - The workflow definition id
   * @param nodeId - The node the instances are parked on
   * @returns One entry per parked instance
   */
  async listInstancesOnNode(
    domain: string,
    workflowId: string,
    nodeId: string
  ): Promise<InstanceRef[]> {
    const contexts = await this.findActiveContexts(domain, workflowId, nodeId);
    return contexts.map((ctx) => ({
      domain,
      workflowId,
      subjectId: ctx.subjectId,
      instanceId: ctx.instanceId,
      currentNodeId: ctx.currentNodeId,
      startedAt: ctx.startedAt,
    }));
  }

  /**
   * End every active instance of a workflow parked on a node: each context is
   * marked completed where it stands (`endReason`, an `ended` history item),
   * its subscriptions are removed and its pending timeouts are dropped when
   * they fire. Nothing downstream of the node runs.
   *
   * Each instance is re-read before it is ended and skipped if it has moved
   * on in the meantime. A failure on one instance (e.g. an optimistic-lock
   * conflict) is logged as `instance.end_failed` and does not stop the rest.
   *
   * @param domain - The domain identifier
   * @param workflowId - The workflow definition id
   * @param nodeId - The node the instances are parked on
   * @param options - `reason` recorded on the ended contexts
   * @returns The instances that were ended
   */
  async endInstancesOnNode(
    domain: string,
    workflowId: string,
    nodeId: string,
    options: EndInstanceOptions = {}
  ): Promise<InstanceRef[]> {
    const parked = await this.listInstancesOnNode(domain, workflowId, nodeId);
    const ended: InstanceRef[] = [];
    for (const ref of parked) {
      const done = await this.endInstance(
        domain,
        workflowId,
        ref.subjectId,
        ref.instanceId,
        { ...options, expectedNodeId: nodeId }
      );
      if (done) {
        ended.push(ref);
      }
    }
    return ended;
  }

  /**
   * End one active instance where it stands (see `endInstancesOnNode`).
   *
   * @param domain - The domain identifier
   * @param workflowId - The workflow definition id
   * @param subjectId - The subject the instance lives under
   * @param instanceId - The instance to end
   * @param options - `reason` recorded on the ended context; with
   *          `expectedNodeId`, only end it if it is still parked there
   * @returns True if the instance was ended, false if it was not found,
   *          already completed, or (with `expectedNodeId`) has moved on
   */
  async endInstance(
    domain: string,
    workflowId: string,
    subjectId: string,
    instanceId: string,
    options: EndInstanceOptions & { expectedNodeId?: string } = {}
  ): Promise<boolean> {
    // A factory logger resolves per event; give it a synthetic one carrying
    // the routing, so host correlation fields still apply.
    const endEvent: Event = {
      id: `end_${instanceId}`,
      type: "system:end_instance",
      time: Date.now(),
      domain,
      subjectId,
    };
    const logger = this.resolveLogger(endEvent);
    const contexts = await this.workflowMemory.getContexts(
      domain,
      workflowId,
      subjectId
    );
    const context = contexts.find((ctx) => ctx.instanceId === instanceId);
    if (
      !context ||
      context.isCompleted ||
      (options.expectedNodeId !== undefined &&
        context.currentNodeId !== options.expectedNodeId)
    ) {
      return false;
    }
    try {
      await this.endContext(
        domain,
        subjectId,
        context,
        options.reason ?? "ended_by_host",
        logger,
        this.resolveHooks({ event: endEvent, domain, subjectId, workflowId }),
        endEvent
      );
      return true;
    } catch (error) {
      logger.warn("instance.end_failed", {
        domain,
        subjectId,
        workflowId,
        instanceId,
        nodeId: context.currentNodeId,
        error: errorMeta(error),
      });
      return false;
    }
  }

  /**
   * Re-schedule the overdue timers of a workflow's parked instances — call it
   * when a disabled workflow is enabled again.
   *
   * While a workflow is disabled its instances are frozen: timeouts that fire
   * in the meantime are dropped (`delivery.dropped`, `workflow_disabled`).
   * This walks the workflow's active instances and lets the node each one is
   * parked on re-schedule what is overdue (`NodeModel.rearmTimers`): a
   * `Wait` / `TriggerOrTimeout` past its deadline gets its timeout again with
   * delay 0, so it resumes right away through the normal timeout path. Waits
   * whose deadline is still ahead keep their original timeout. Instances
   * parked on a deleted node are skipped (they end as orphaned on their next
   * event).
   *
   * Does nothing for a disabled workflow (the timeouts would be dropped
   * again) or one that does not exist. A failure on one instance is logged
   * as `instance.rearm_failed` and does not stop the rest. Requires a
   * WorkflowMemory with `findContexts` (or `getAllContexts`).
   *
   * @param domain - The domain identifier
   * @param workflowId - The workflow definition id
   * @returns The instances whose timers were re-scheduled
   */
  async rearmOverdueWaits(
    domain: string,
    workflowId: string
  ): Promise<InstanceRef[]> {
    const workflowDef = await this.workflowStore.getWorkflow(domain, workflowId);
    if (!workflowDef || workflowDef.options.enabled === false) {
      return [];
    }

    const rearmed: InstanceRef[] = [];
    const contexts = await this.findActiveContexts(domain, workflowId);
    for (const found of contexts) {
      const { subjectId, ...context } = found;
      if (this.isOrphaned(workflowDef, context) || !context.currentNodeId) {
        continue;
      }
      const event: Event = {
        id: `rearm_${context.instanceId}_${Date.now()}`,
        type: "system:rearm",
        time: Date.now(),
        domain,
        subjectId,
        data: context.triggerEvent?.data,
      };
      const logger = this.resolveLogger(event);
      try {
        const workflow = this.createWorkflowModel(
          workflowDef,
          { event, domain, subjectId, workflowId },
          logger
        );
        workflow.setContext(context);
        const node = workflow.getNode(context.currentNodeId);
        if (!node || !(await node.rearmTimers(event))) {
          continue;
        }
        await this.persistInstance(workflow, domain, workflowId, subjectId, logger);
        rearmed.push({
          domain,
          workflowId,
          subjectId,
          instanceId: context.instanceId,
          currentNodeId: context.currentNodeId,
          startedAt: context.startedAt,
        });
      } catch (error) {
        logger.warn("instance.rearm_failed", {
          domain,
          subjectId,
          workflowId,
          instanceId: context.instanceId,
          nodeId: context.currentNodeId,
          error: errorMeta(error),
        });
      }
    }
    return rearmed;
  }

  /**
   * Get the workflow scheduler instance
   * Useful for nodes that need to schedule future events
   * @returns The workflow scheduler
   */
  getScheduler(): WorkflowScheduler {
    return this.workflowScheduler;
  }

  /**
   * Get the subscription store instance, if one is configured
   * @returns The subscription store, or undefined when subscriptions are disabled
   */
  getSubscriptionStore(): SubscriptionStore | undefined {
    return this.subscriptionStore;
  }
}
