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
import { buildResolutionScope } from "./resolutionScope";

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
   * Services shared with every node of this instance. The model owns the
   * `instance` descriptor on it and keeps it up to date as the run
   * progresses; nodes hold a reference to this same object, so they always
   * observe the current instance id and trigger event.
   */
  services: NodeServices;

  /**
   * Creates a new WorkflowModel instance from a workflow definition.
   * @param workflow - The workflow definition to execute
   * @param nodeModels - Map of node type names to their NodeModel classes
   * @throws Error if workflow is invalid or missing required nodes
   */
  constructor(
    workflow: Workflow,
    nodeModels: Record<string, typeof NodeModel>,
    services?: NodeServices
  ) {
    const ajv = new Ajv();
    const validate = ajv.compile(WorkflowSchema);

    if (!validate(workflow)) {
      throw new Error(
        "Invalid workflow data: " + ajv.errorsText(validate.errors)
      );
    }

    this.workflow = workflow;

    // Own the instance descriptor: the host may pass domain/subjectId (the
    // manager does), the ids below are always ours.
    this.services = services ?? {};
    this.services.instance = {
      ...(this.services.instance ?? {}),
      workflowId: workflow.id,
      instanceId: "",
    } as NodeInstanceInfo;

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

    // Restore instanceId and startedAt from context
    this.instanceId = context.instanceId;
    this.startedAt = context.startedAt;
    // Restore optimistic-lock version so getContext can emit it back unchanged
    this.version = context.version;
    // Restore the instance's trigger event and active subscriptions
    this.triggerEvent = context.triggerEvent;
    this.subscriptions = context.subscriptions;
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

    const currentNode = this.getCurrentNode();

    if (!currentNode) {
      throw new Error("Current node not set");
    }

    // Provide the resolution scope for dynamic values ({{...}} templates,
    // prefixed condition facts). A provider — not a snapshot — so state
    // written earlier in this event's processing chain is always visible.
    // Before the start node fires, triggerEvent is not captured yet; the
    // event being processed is the trigger candidate, so fall back to it.
    currentNode.scopeProvider = () =>
      buildResolutionScope(this.nodes, event, this.triggerEvent ?? event);

    // Accept and process the event
    const processed = await currentNode.acceptEvent(event);

    // If node doesn't accept or isn't finished, set status to waiting and return
    if (!processed) {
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
      this.status = WorkflowStatus.Waiting;
      return;
    }

    // Workflow just started (start node returned different node)
    if (currentNode.equals(this.getStartNode())) {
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

    // Set status back to waiting
    this.status = WorkflowStatus.Waiting;

    // Continue processing with the next node
    return await this.acceptEvent(event);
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
    this.#refreshInstanceInfo();
    // History
    this.history.push({
      time: Date.now(),
      type: "started",
      fromNodeId: null,
      toNodeId: this.currentNode && this.currentNode.getId(),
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
    // History
    this.history.push({
      time: Date.now(),
      type: "step",
      fromNodeId,
      toNodeId: nextNode.getId(),
    });
    this.currentNode = nextNode;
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
    // History
    this.history.push({
      time: Date.now(),
      type: "completed",
      fromNodeId,
      toNodeId: null,
    });
    this.status = WorkflowStatus.Completed;
    this.#log("instance.completed", {
      fromNodeId,
      eventId: event.id,
      eventType: event.type,
    });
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
    info.triggerEvent = this.triggerEvent;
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
