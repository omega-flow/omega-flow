import Ajv from "ajv";

import {
  type Workflow,
  type Context,
  type NodeState,
  type Event,
  type Node,
  type WorkflowHistoryItem,
  WorkflowStatus,
  WorkflowSchema,
  ContextSchema,
  EventSchema,
} from "@omega-flow/types";

import NodeModel from "./NodeModel";
import EdgeModel from "./EdgeModel";
import type { NodeServices, NodeInstanceInfo } from "./NodeServices";
import { type Logger, defaultLogger } from "./Logger";
import {
  type ResolutionScope,
  ENGINE_SCOPE_NAMESPACES,
  buildResolutionScope,
  buildStateScope,
} from "./resolutionScope";
import { isRetryRequest } from "./retryable";
import type { ScopeExtensions } from "./scopeExtensions";

/**
 * Optional settings of a {@link WorkflowModel}, next to its services.
 */
export interface WorkflowModelOptions {
  /**
   * Host namespaces added to the resolution scope (see
   * {@link ScopeExtensions}). The WorkflowManager fills this from
   * `WorkflowManagerConfig.scopeExtensions`.
   */
  scopeExtensions?: ScopeExtensions;
  /**
   * Gate called once, when the start node of a new instance has accepted an
   * event and before the instance moves on (nothing past the start node has
   * run yet). Return a refusal reason to refuse the start, or nothing to let
   * it go on. On a refusal the model stays on the start node, does not
   * start, and exposes the reason as {@link WorkflowModel.startRefusal}.
   *
   * The WorkflowManager fills this from
   * `WorkflowManagerConfig.lifecycleHooks.beforeStartInstance`.
   */
  startGate?: (
    event: Event
  ) => string | null | undefined | Promise<string | null | undefined>;
  /**
   * Cap on the number of history items kept on the context. When a new item
   * would exceed it, the oldest items after the first (`started`) one are
   * dropped and counted in `Context.historyDropped`. Unset or `0`: no cap.
   *
   * The WorkflowManager fills this from `WorkflowManagerConfig.maxHistoryItems`.
   */
  maxHistoryItems?: number;
  /**
   * Cap on the transitions one event may drive an instance through (one
   * `acceptEvent` call). A graph can cycle back into a node that accepts the
   * very event being processed (e.g. a `Trigger` on that event type, or a
   * `Condition` ↔ `Action` loop with nothing that parks); without a cap such
   * a run never returns. When the cap is reached the instance is ended where
   * it stands with `endReason: "step_limit"`, and an `instance.step_limit`
   * error is logged. Default {@link DEFAULT_MAX_STEPS_PER_EVENT}; `0` turns
   * the guard off.
   *
   * The WorkflowManager fills this from `WorkflowManagerConfig.maxStepsPerEvent`.
   */
  maxStepsPerEvent?: number;
}

/** Default of {@link WorkflowModelOptions.maxStepsPerEvent}. */
export const DEFAULT_MAX_STEPS_PER_EVENT = 100;

/** `endReason` of an instance ended by {@link WorkflowModelOptions.maxStepsPerEvent}. */
export const STEP_LIMIT_REASON = "step_limit";

/**
 * Core workflow execution engine that manages the lifecycle of a single workflow instance.
 *
 * WorkflowModel takes a workflow definition (graph of nodes and edges) and executes it
 * by processing events and moving through nodes. It maintains execution state including
 * the current node, history, and node-specific state.
 *
 * Workflow execution follows this model:
 * 1. Workflow starts in `idle` status
 * 2. After `start()` is called, status becomes `waiting`
 * 3. When an event arrives via `acceptEvent()`:
 *    - If current node accepts the event, status becomes `processing`
 *    - After determining next node, status becomes `transforming`
 *    - Once moved to next node, status returns to `waiting`
 *    - Process repeats recursively until node doesn't accept the event
 * 4. When workflow reaches an exit node, status becomes `completed`
 *
 * @example
 * ```typescript
 * const workflow = new WorkflowModel(workflowDef, nodeModels);
 * workflow.start();
 * await workflow.acceptEvent({ type: 'trigger', time: Date.now(), data: {} });
 * const context = workflow.getContext(); // Save for later resumption
 * ```
 */
class WorkflowModel {
  /** The workflow definition containing metadata, flow (nodes/edges), and options */
  workflow: Workflow;

  /** Array of instantiated node models for this workflow */
  nodes: NodeModel[] = [];

  /** Array of edge models connecting the nodes */
  edges: EdgeModel[] = [];

  /** The node currently waiting for events (null before start or after completion) */
  currentNode: NodeModel | null = null;

  /** Execution history recording workflow transitions */
  history: WorkflowHistoryItem[] = [];

  /** Current execution status of the workflow */
  status: WorkflowStatus = WorkflowStatus.Idle;

  /** Unique identifier for this workflow instance */
  instanceId: string = "";

  /** Unix timestamp (ms) when this workflow instance was started */
  startedAt: number = 0;

  /**
   * Optimistic-lock version, round-tripped through persistence. Restored in
   * setContext and emitted from getContext so persistent memory backends can
   * detect concurrent modification. Stays 0/undefined for in-memory usage.
   */
  version?: number;

  /**
   * The event that started this workflow instance. Captured when the start
   * node fires and persisted in the context, so later nodes can resolve
   * values from it (e.g. subscription match templates).
   */
  triggerEvent?: Event;

  /**
   * Active event subscriptions, round-tripped through persistence. Managed
   * entirely by the WorkflowManager — the model only carries them so
   * getContext emits what setContext restored.
   */
  subscriptions?: Context["subscriptions"];

  /**
   * The last events this instance was given (see {@link Context.lastEvent}
   * and {@link Context.lastDelivery}), round-tripped through persistence.
   * Managed entirely by the WorkflowManager, like `subscriptions`.
   */
  lastEvent?: Context["lastEvent"];
  lastDelivery?: Context["lastDelivery"];
  /** See {@link Context.pendingEvent}; managed by the WorkflowManager. */
  pendingEvent?: Context["pendingEvent"];

  /**
   * Services shared with every node of this instance. The model owns the
   * `instance` descriptor on it and keeps it up to date as the run
   * progresses; nodes hold a reference to this same object, so they always
   * observe the current instance id and trigger event.
   */
  services: NodeServices;

  /** Host scope namespaces (eager values and lazy loaders), engine keys removed */
  #scopeExtensions: ScopeExtensions = {};

  /** Lazy namespaces loaded for {@link #scopeEvent}, by name */
  #loadedNamespaces = new Map<string, unknown>();

  /** In-flight loads for {@link #scopeEvent}, so concurrent callers share one */
  #loadingNamespaces = new Map<string, Promise<void>>();

  /** The event the lazy-namespace cache belongs to */
  #scopeEvent?: Event;

  /**
   * The event the start node is evaluating while the instance has not
   * started yet. It is the instance's trigger candidate: exposed as
   * `trigger` in the scope and as `services.instance.triggerEvent`, and
   * becomes {@link triggerEvent} if the start node fires.
   */
  #triggerCandidate?: Event;

  /** See {@link WorkflowModelOptions.startGate} */
  #startGate?: WorkflowModelOptions["startGate"];

  /** See {@link WorkflowModelOptions.maxHistoryItems} */
  #maxHistoryItems = 0;

  /** History items dropped by the cap, see {@link Context.historyDropped} */
  historyDropped = 0;

  /** See {@link WorkflowModelOptions.maxStepsPerEvent} */
  #maxStepsPerEvent = DEFAULT_MAX_STEPS_PER_EVENT;

  /** Transitions taken while processing the current event */
  #stepsThisEvent = 0;

  /**
   * Why the instance was ended rather than completed by an exit node (see
   * {@link Context.endReason}), e.g. {@link STEP_LIMIT_REASON}.
   */
  endReason?: string;

  /**
   * Set when {@link WorkflowModelOptions.startGate} refused the start: the
   * gate's reason. The instance did not start and should not be persisted.
   */
  startRefusal?: string;

  /**
   * Creates a new WorkflowModel instance from a workflow definition.
   * @param workflow - The workflow definition to execute
   * @param nodeModels - Map of node type names to their NodeModel classes
   * @param services - Services shared with every node (see {@link NodeServices})
   * @param options - Optional settings, e.g. host scope extensions
   * @throws Error if workflow is invalid or missing required nodes
   */
  constructor(
    workflow: Workflow,
    nodeModels: Record<string, typeof NodeModel>,
    services?: NodeServices,
    options?: WorkflowModelOptions
  ) {
    const ajv = new Ajv();
    const validate = ajv.compile(WorkflowSchema);

    if (!validate(workflow)) {
      throw new Error(
        "Invalid workflow data: " + ajv.errorsText(validate.errors)
      );
    }

    this.workflow = workflow;
    this.#startGate = options?.startGate;
    this.#maxHistoryItems = Math.max(0, Math.floor(options?.maxHistoryItems ?? 0));
    this.#maxStepsPerEvent = Math.max(
      0,
      Math.floor(options?.maxStepsPerEvent ?? DEFAULT_MAX_STEPS_PER_EVENT)
    );

    // Own the instance descriptor: the host may pass domain/subjectId (the
    // manager does), the ids below are always ours.
    this.services = services ?? {};
    this.services.instance = {
      ...(this.services.instance ?? {}),
      workflowId: workflow.id,
      instanceId: "",
    } as NodeInstanceInfo;

    for (const [name, value] of Object.entries(options?.scopeExtensions ?? {})) {
      if (ENGINE_SCOPE_NAMESPACES.includes(name)) {
        (this.services.logger ?? defaultLogger).warn(
          "scope.extension.reserved",
          { workflowId: workflow.id, namespace: name }
        );
        continue;
      }
      this.#scopeExtensions[name] = value;
    }

    // TODO: import this function from @omega-flow/types
    function nodeHasType(node: Node): node is Node & { type: string } {
      return node.type !== undefined;
    }

    // Map nodes to their classes
    this.nodes = this.workflow.flow.nodes.filter(nodeHasType).map((node) => {
      const model = nodeModels[node.type];
      if (!model) {
        throw new Error(`Node type ${node.type} not found`);
      }
      const instance = model.create(node);
      // Same object for every node, so engine updates to `instance` are
      // visible everywhere without re-assigning.
      instance.services = this.services;
      return instance;
    });

    // Map edges to their classes
    this.edges = this.workflow.flow.edges.map((e) => {
      const edge = new EdgeModel(e);

      const sourceNode = this.getNode(edge.getSourceNodeId());
      if (!sourceNode) {
        throw new Error(`Source node ${edge.getSourceNodeId()} not found`);
      }

      const targetNode = this.getNode(edge.getTargetNodeId());
      if (!targetNode) {
        throw new Error(`Target node ${edge.getTargetNodeId()} not found`);
      }

      sourceNode.connect(targetNode, edge);
      return edge;
    });

    if (!this.getStartNode()) {
      throw new Error("Workflow does not have a start node");
    }
  }

  // PUBLIC METHODS

  /**
   * Restores workflow state from a previously saved context.
   * Use this to resume a workflow that was interrupted or to restore from persistence.
   * After calling setContext, you must call start() to begin processing events.
   * @param context - The context to restore from
   * @throws Error if workflow is already running
   * @throws Error if context is invalid or doesn't match this workflow
   * @throws Error if the current node in context doesn't exist in the workflow
   */
  setContext(context: Context) {
    // Prevent setting context if workflow is already running
    if (this.status !== WorkflowStatus.Idle) {
      throw new Error("Workflow is already running");
    }

    // Ajv validation for context
    const ajv = new Ajv();
    const validate = ajv.compile(ContextSchema);

    if (!validate(context)) {
      throw new Error(
        "Invalid context data: " + ajv.errorsText(validate.errors)
      );
    }

    // Check if context id match flow id
    if (this.workflow.id !== context.workflowId) {
      throw new Error("Workflow id does not match");
    }

    // Find current node
    this.currentNode = this.getNode(context.currentNodeId);

    // Check if currentNode exist in flow (was not deleted)
    if (!this.currentNode) {
      throw new Error("Current node does not exist in workflow");
    }

    // Set states to nodes
    this.nodes.forEach((node) => {
      node.setState(context.nodeState[node.getId()] || {});
    });

    // Setting current history
    this.history = context.history || [];
    this.historyDropped = context.historyDropped ?? 0;
    this.endReason = context.endReason;

    // Restore instanceId and startedAt from context
    this.instanceId = context.instanceId;
    this.startedAt = context.startedAt;
    // Restore optimistic-lock version so getContext can emit it back unchanged
    this.version = context.version;
    // Restore the instance's trigger event and active subscriptions
    this.triggerEvent = context.triggerEvent;
    this.subscriptions = context.subscriptions;
    this.lastEvent = context.lastEvent;
    this.lastDelivery = context.lastDelivery;
    this.pendingEvent = context.pendingEvent;
    this.#refreshInstanceInfo();

    if (context.isCompleted) {
      this.status = WorkflowStatus.Completed;
    }

    // After setting context, you need to run start()
  }

  /**
   * Exports the current workflow state as a Context object.
   * The context contains all information needed to restore the workflow later.
   * @returns A Context object containing workflow state
   */
  getContext(): Context {
    return {
      workflowId: this.workflow.id,
      instanceId: this.instanceId,
      currentNodeId: this.currentNode && this.currentNode.getId(),
      nodeState: this.nodes.reduce((acc, node) => {
        acc[node.getId()] = node.getState();
        return acc;
      }, {} as NodeState),
      history: this.history,
      isCompleted: this.status === WorkflowStatus.Completed,
      startedAt: this.startedAt,
      version: this.version,
      triggerEvent: this.triggerEvent,
      subscriptions: this.subscriptions,
      ...(this.historyDropped ? { historyDropped: this.historyDropped } : {}),
      ...(this.endReason !== undefined ? { endReason: this.endReason } : {}),
      ...(this.lastEvent ? { lastEvent: this.lastEvent } : {}),
      ...(this.lastDelivery ? { lastDelivery: this.lastDelivery } : {}),
      ...(this.pendingEvent ? { pendingEvent: this.pendingEvent } : {}),
    };
  }

  /**
   * Gets the current execution status of the workflow.
   * @returns The current WorkflowStatus
   */
  getStatus(): WorkflowStatus {
    return this.status;
  }

  /**
   * Starts or resumes the workflow execution.
   * If no context was set, starts from the beginning at the start node.
   * If a context was set via setContext(), resumes from the saved position.
   * @throws Error if workflow is already running or completed
   * @throws Error if workflow has no start node
   */
  start() {
    if (this.status === WorkflowStatus.Completed) {
      throw new Error("Workflow is already completed");
    }
    if (this.status !== WorkflowStatus.Idle) {
      throw new Error("Workflow is already running");
    }
    // If we starts new workflow, there is no current node, set it to start node
    if (!this.currentNode) {
      this.currentNode = this.getStartNode();
      // Set instanceId and startedAt only when starting a new workflow instance
      if (this.instanceId === "") {
        this.instanceId = `${Date.now()}-${Math.random()
          .toString(36)
          .substring(2, 11)}`;
      }
      if (this.startedAt === 0) {
        this.startedAt = Date.now();
      }
    }
    if (!this.currentNode) {
      throw new Error("Workflow does not have a start node");
    }
    this.#refreshInstanceInfo();
    this.status = WorkflowStatus.Waiting;
  }

  /**
   * Processes an incoming event through the workflow.
   *
   * This is the main event processing method. It passes the event to the current node
   * and handles workflow transitions. The method recursively processes the event through
   * subsequent nodes until a node doesn't accept the event or the workflow completes.
   *
   * @param event - The event to process
   * @throws Error if workflow is not in waiting status
   * @throws Error if event is invalid
   * @throws Error if current node is not set
   */
  async acceptEvent(event: Event): Promise<void> {
    if (this.status != WorkflowStatus.Waiting) {
      throw new Error(
        `Workflow cannot accept events in current status: ${this.status}`
      );
    }

    // Ajv validation for event
    const ajv = new Ajv();
    const validate = ajv.compile(EventSchema);

    if (!validate(event)) {
      throw new Error("Invalid event data: " + ajv.errorsText(validate.errors));
    }

    this.#stepsThisEvent = 0;
    return this.#processEvent(event);
  }

  /**
   * Gives the event to the current node and follows the transitions it
   * leads to, until a node stays pending, the instance completes, or the
   * per-event step cap ends it.
   */
  async #processEvent(event: Event): Promise<void> {
    const currentNode = this.getCurrentNode();

    if (!currentNode) {
      throw new Error("Current node not set");
    }

    // Lazy namespaces are loaded once per event; a new event starts afresh.
    if (this.#scopeEvent !== event) {
      this.#scopeEvent = event;
      this.#loadedNamespaces.clear();
      this.#loadingNamespaces.clear();
    }

    // Before the start node fires the instance has no trigger event yet; the
    // event the start node evaluates is the trigger candidate. Scope and
    // services.instance read it from the same place (#currentTriggerEvent).
    this.#triggerCandidate =
      !this.triggerEvent && currentNode.equals(this.getStartNode())
        ? event
        : undefined;
    this.#refreshInstanceInfo();

    // Provide the resolution scope for dynamic values ({{...}} templates,
    // prefixed condition facts). A provider — not a snapshot — so state
    // written earlier in this event's processing chain is always visible.
    currentNode.scopeProvider = () => this.#buildScope(event);
    currentNode.scopeLoader = (namespaces) =>
      this.#loadNamespaces(namespaces, event);

    // Accept and process the event
    const processed = await currentNode.acceptEvent(event);

    // If node doesn't accept or isn't finished, set status to waiting and return
    if (!processed) {
      this.#recordOutcome(currentNode, event);
      this.#clearTriggerCandidate();
      this.status = WorkflowStatus.Waiting;
      return;
    }
    // Change status to processing
    this.status = WorkflowStatus.Processing;

    // Determine next node
    const nextNode = await currentNode.nextNode(event);

    // If the next node is the same as the current node, we're done with this event
    // TODO: Should this works? If node is not accepting event it returns early, but when it accept it should move to next node
    if (currentNode.equals(nextNode)) {
      this.#recordOutcome(currentNode, event);
      this.#clearTriggerCandidate();
      this.status = WorkflowStatus.Waiting;
      return;
    }

    // Workflow just started (start node returned different node)
    if (currentNode.equals(this.getStartNode())) {
      // A new instance (no trigger captured yet) may be refused by the
      // host's gate before anything past the start node runs.
      if (!this.triggerEvent && this.#startGate) {
        const refusal = await this.#startGate(event);
        if (refusal != null) {
          this.startRefusal = refusal;
          currentNode.takeOutcome();
          this.#clearTriggerCandidate();
          this.status = WorkflowStatus.Waiting;
          return;
        }
      }
      this.#startWorkflow(event);
    }

    // Workflow completed (returned node is null/undefined)
    if (!nextNode) {
      this.#completeWorkflow(event);
      return;
    }

    // Change status to transforming before moving to next node
    this.status = WorkflowStatus.Transforming;

    // Next node
    this.#moveToNode(nextNode, event);

    // A cycle that never parks would recurse forever: end the run instead.
    if (
      this.#maxStepsPerEvent > 0 &&
      ++this.#stepsThisEvent >= this.#maxStepsPerEvent
    ) {
      this.#endOnStepLimit(event);
      return;
    }

    // Set status back to waiting
    this.status = WorkflowStatus.Waiting;

    // Continue processing with the next node
    return await this.#processEvent(event);
  }

  // HELPER METHODS

  /**
   * Gets the current node that is waiting for events.
   * @returns The current NodeModel
   * @throws Error if workflow is not running (still idle)
   */
  getCurrentNode() {
    if (this.status === WorkflowStatus.Idle) {
      throw new Error("Workflow is not running");
    }
    return this.currentNode;
  }

  /**
   * Finds the start node of the workflow.
   * The start node is the node with no incoming edges.
   * @returns The start NodeModel, or null if not found
   */
  getStartNode() {
    // Find node which has no incoming edges
    const startNode = this.nodes.find((node) => {
      return !this.edges.some(
        (edge) => String(edge.getTargetNodeId()) === String(node.getId())
      );
    });
    return startNode || null;
  }

  /**
   * Finds a node by its ID.
   * @param nodeId - The ID of the node to find (can be null)
   * @returns The NodeModel if found, or null if not found or nodeId is null
   */
  getNode(nodeId: string | null): NodeModel | null {
    if (!nodeId) {
      return null;
    }
    const findNode = this.nodes.find(
      (node) => String(node.getId()) === String(nodeId)
    );
    return findNode || null;
  }

  // PRIVATE METHODS

  /**
   * Records workflow start in history and captures the triggering event.
   * Called when the workflow transitions from the start node.
   * @param event - The event that started the instance
   */
  #startWorkflow(event: Event) {
    // Capture the trigger event so later nodes can resolve values from it
    this.triggerEvent = event;
    this.#triggerCandidate = undefined;
    this.#refreshInstanceInfo();
    // History
    const outcome = this.currentNode?.takeOutcome();
    this.#pushHistory({
      time: Date.now(),
      type: "started",
      fromNodeId: null,
      toNodeId: this.currentNode && this.currentNode.getId(),
      eventId: event.id,
      eventType: event.type,
      ...(outcome ? { outcome } : {}),
    });
    this.#log("instance.started", {
      nodeId: this.currentNode && this.currentNode.getId(),
      eventId: event.id,
      eventType: event.type,
    });
  }

  /**
   * Moves the workflow to a new node and records the transition.
   * @param nextNode - The node to move to
   * @param _event - The triggering event (unused, kept for consistency)
   */
  #moveToNode(nextNode: NodeModel, event: Event) {
    const fromNodeId = this.currentNode && this.currentNode.getId();
    const outcome = this.currentNode?.takeOutcome();
    // History
    this.#pushHistory({
      time: Date.now(),
      type: "step",
      fromNodeId,
      toNodeId: nextNode.getId(),
      eventId: event.id,
      eventType: event.type,
      ...(outcome ? { outcome } : {}),
    });
    this.currentNode = nextNode;
    // Every visit starts afresh (see NodeModel.enter): a node re-entered
    // through a cycle must not act on its earlier visit's state.
    nextNode.enter(event);
    this.#log("instance.step", {
      fromNodeId,
      toNodeId: nextNode.getId(),
      nodeType: nextNode.node.type,
      eventId: event.id,
      eventType: event.type,
    });
  }

  /**
   * Marks the workflow as completed and records the completion.
   * @param _event - The triggering event (unused, kept for consistency)
   */
  #completeWorkflow(event: Event) {
    const fromNodeId = this.currentNode && this.currentNode.getId();
    const outcome = this.currentNode?.takeOutcome();
    // History
    this.#pushHistory({
      time: Date.now(),
      type: "completed",
      fromNodeId,
      toNodeId: null,
      eventId: event.id,
      eventType: event.type,
      ...(outcome ? { outcome } : {}),
    });
    this.status = WorkflowStatus.Completed;
    this.#log("instance.completed", {
      fromNodeId,
      eventId: event.id,
      eventType: event.type,
    });
  }

  /**
   * Ends the instance where it stands because one event drove it through
   * {@link WorkflowModelOptions.maxStepsPerEvent} transitions. Recorded as an
   * `ended` history item and `endReason: "step_limit"`, logged as an
   * `instance.step_limit` error.
   */
  #endOnStepLimit(event: Event) {
    const nodeId = this.currentNode && this.currentNode.getId();
    this.endReason = STEP_LIMIT_REASON;
    this.#pushHistory({
      time: Date.now(),
      type: "ended",
      fromNodeId: nodeId,
      toNodeId: null,
      reason: STEP_LIMIT_REASON,
      eventId: event.id,
      eventType: event.type,
    });
    this.status = WorkflowStatus.Completed;
    const logger: Logger = this.services.logger ?? defaultLogger;
    const { domain, subjectId, workflowId, instanceId } =
      this.services.instance ?? {};
    logger.error("instance.step_limit", {
      domain,
      subjectId,
      workflowId,
      instanceId,
      nodeId,
      eventId: event.id,
      eventType: event.type,
      maxStepsPerEvent: this.#maxStepsPerEvent,
    });
  }

  /**
   * Records an `outcome` history item when the node reported an outcome for
   * an event it did not move on from (e.g. a declined action). Nothing is
   * recorded for a node that reported nothing, so ignored events leave no
   * trace. Not recorded before the instance has started.
   */
  #recordOutcome(node: NodeModel, event: Event) {
    const outcome = node.takeOutcome();
    if (!outcome || !this.triggerEvent) {
      return;
    }
    this.#pushHistory({
      time: Date.now(),
      type: "outcome",
      fromNodeId: node.getId(),
      toNodeId: node.getId(),
      eventId: event.id,
      eventType: event.type,
      outcome,
    });
  }

  /**
   * Appends a history item, keeping the history within the cap: the first
   * item is always kept, the oldest after it are dropped and counted.
   */
  #pushHistory(item: WorkflowHistoryItem) {
    this.history.push(item);
    const max = this.#maxHistoryItems;
    if (max > 0 && this.history.length > max) {
      const drop = this.history.length - max;
      if (max === 1) {
        this.history.splice(0, drop);
      } else {
        this.history.splice(1, drop);
      }
      this.historyDropped += drop;
    }
  }

  /**
   * Keeps the shared `services.instance` descriptor in sync with the model.
   * Nodes read the ids from it, so it must be refreshed whenever the instance
   * identity changes (start, context restore, trigger capture).
   */
  #refreshInstanceInfo() {
    const info = this.services.instance;
    if (!info) {
      return;
    }
    info.instanceId = this.instanceId;
    info.triggerEvent = this.#currentTriggerEvent();
  }

  /**
   * The single source of the instance's trigger event: the captured trigger
   * event once the start node fired, the trigger candidate while the start
   * node evaluates, otherwise undefined. Both the resolution scope's
   * `trigger` and `services.instance.triggerEvent` read it.
   */
  #currentTriggerEvent(): Event | undefined {
    return this.triggerEvent ?? this.#triggerCandidate;
  }

  /** Drop the trigger candidate once the start node did not fire. */
  #clearTriggerCandidate() {
    if (this.#triggerCandidate) {
      this.#triggerCandidate = undefined;
      this.#refreshInstanceInfo();
    }
  }

  /**
   * The resolution scope for one node call: engine namespaces plus host
   * scope extensions (eager values as configured, lazy ones once loaded,
   * `undefined` before that).
   */
  #buildScope(event: Event): ResolutionScope {
    const extensions: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(this.#scopeExtensions)) {
      extensions[name] =
        typeof value === "function"
          ? this.#scopeEvent === event
            ? this.#loadedNamespaces.get(name)
            : undefined
          : value;
    }
    return buildResolutionScope(
      this.nodes,
      event,
      this.#currentTriggerEvent(),
      extensions
    );
  }

  /**
   * Load the requested lazy namespaces for the current event. Each loader
   * runs at most once per event; a failing loader is logged and its
   * namespace stays `undefined` for that event, unless it asks for a retry
   * (`RetryableError`), which reaches the node.
   */
  async #loadNamespaces(namespaces: string[], event: Event): Promise<void> {
    if (this.#scopeEvent !== event) {
      return;
    }
    const pending: Promise<void>[] = [];
    for (const name of new Set(namespaces)) {
      const loader = this.#scopeExtensions[name];
      if (typeof loader !== "function" || this.#loadedNamespaces.has(name)) {
        continue;
      }
      let loading = this.#loadingNamespaces.get(name);
      if (!loading) {
        loading = this.#runLoader(name, loader as (ctx: unknown) => unknown, event);
        this.#loadingNamespaces.set(name, loading);
      }
      pending.push(loading);
    }
    await Promise.all(pending);
  }

  async #runLoader(
    name: string,
    loader: (ctx: unknown) => unknown,
    event: Event
  ): Promise<void> {
    let value: unknown;
    try {
      value = await loader({
        event,
        triggerEvent: this.#currentTriggerEvent(),
        state: buildStateScope(this.nodes),
        instance: this.services.instance!,
        services: this.services,
      });
    } catch (error) {
      if (isRetryRequest(error)) {
        this.#loadingNamespaces.delete(name);
        throw error;
      }
      value = undefined;
      const logger: Logger = this.services.logger ?? defaultLogger;
      const { domain, subjectId, workflowId, instanceId } =
        this.services.instance ?? {};
      logger.warn("scope.extension.failed", {
        domain,
        subjectId,
        workflowId,
        instanceId,
        namespace: name,
        eventId: event.id,
        eventType: event.type,
        error:
          error instanceof Error
            ? { name: error.name, message: error.message }
            : { message: String(error) },
      });
    }
    if (this.#scopeEvent === event) {
      this.#loadedNamespaces.set(name, value);
    }
  }

  /**
   * Emits a lifecycle event through the configured logger, stamped with the
   * instance descriptor so every line is correlatable. Silent by default —
   * see {@link defaultLogger}.
   */
  #log(event: string, meta: Record<string, unknown>) {
    const logger: Logger = this.services.logger ?? defaultLogger;
    const { domain, subjectId, workflowId, instanceId } =
      this.services.instance ?? {};
    // triggerEvent is deliberately left out — it is a whole payload, not a
    // correlation id.
    logger.info(event, { domain, subjectId, workflowId, instanceId, ...meta });
  }
}

export default WorkflowModel;
