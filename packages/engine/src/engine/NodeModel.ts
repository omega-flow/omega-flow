import {
  type Node,
  type Event,
  type Context,
  type NodeOutcome,
  type StateFieldDefinition,
  type StateFieldsDeclaration,
  resolveStateFields,
} from "@omega-flow/types";

import EdgeModel from "./EdgeModel";
import { type Connection } from "./Connection";
import type { NodeServices } from "./NodeServices";
import {
  type ResolutionScope,
  emptyResolutionScope,
  findScopeReferences,
} from "./resolutionScope";
import { resolveValue, resolveDeep } from "../nodes/templateResolver";

/**
 * A node's declaration of interest in events outside its instance's own
 * subject space, returned by {@link NodeModel.getSubscription}.
 */
export interface SubscriptionRequest {
  /** Event type to subscribe to (e.g. `product.update`) */
  eventType: string;
  /**
   * Subject id of the source event to match (e.g. `product:456`),
   * or `"*"` for a wildcard subscription.
   */
  matchSubjectId: string;
  /**
   * Optional lifetime hint for the subscription's TTL safety net, in seconds.
   * Nodes with a bounded wait (e.g. TriggerOrTimeout) should set this to
   * their timeout plus a margin.
   */
  ttlSeconds?: number;
}

/**
 * Base class for all workflow node types.
 *
 * NodeModel represents a single step in a workflow graph. Each node can accept events,
 * process them, and determine which node should be executed next. Subclasses must
 * implement the `acceptEvent` and `nextNode` methods to define their specific behavior.
 *
 * When a workflow is on a node, that node is waiting for events (not yet processed).
 * Processing happens when an event is accepted by the node.
 *
 * @example
 * ```typescript
 * class MyCustomNode extends NodeModel {
 *   async acceptEvent(event: Event): Promise<boolean> {
 *     // Return true if event is accepted and processing is complete
 *     return event.type === 'my-event';
 *   }
 *
 *   async nextNode(event: Event): Promise<NodeModel | null> {
 *     return this.getTargetNodeFromSourceHandle('output');
 *   }
 * }
 * ```
 */
class NodeModel {
  /**
   * Factory method to create a new NodeModel instance.
   * Subclasses should override this method to perform type validation.
   * @param node - The node definition from the workflow
   * @returns A new NodeModel instance
   */
  static create(node: Node): NodeModel {
    return new this(node);
  }

  /**
   * Fields this node type writes into its state, i.e. what
   * `{{state.<nodeId>.<path>}}` references to it can read. Same
   * {@link StateFieldsDeclaration} the editor's `NodeTypeDefinition.stateFields`
   * takes: declare it once in a shared, React-free module and set it on both
   * the model and the editor definition.
   *
   * Descriptive only — the engine never validates state writes against it.
   *
   * @example
   * ```typescript
   * // shared/nodeStateFields.ts
   * export const fetchOrderStateFields: StateFieldsDeclaration = [
   *   { path: "order.sum", type: "number", label: "Order total" },
   * ];
   * // engine
   * class FetchOrderModel extends NodeModel {
   *   static stateFields = fetchOrderStateFields;
   * }
   * ```
   */
  static stateFields?: StateFieldsDeclaration;

  /** The underlying node definition from the workflow */
  node: Node;

  /** List of outgoing connections to other nodes */
  connections: Connection[];

  /** Internal state that persists across event processing. Use setState/getState to access. */
  state: any;

  /** Services available to nodes (scheduler, etc.) */
  services: NodeServices = {};

  /**
   * Provider of the current resolution scope, set by the WorkflowModel
   * before each node call. Kept as a provider (not a snapshot) so
   * `getScope()` always sees fresh node state.
   */
  scopeProvider: (() => ResolutionScope) | null = null;

  /**
   * Loader of lazy scope namespaces (host scope extensions), set by the
   * WorkflowModel next to {@link scopeProvider}. Use {@link loadScope}
   * instead of calling it directly.
   */
  scopeLoader: ((namespaces: string[]) => Promise<void>) | null = null;

  /**
   * Creates a new NodeModel instance.
   * @param node - The node definition from the workflow
   * @throws Error if node is missing or doesn't have an id
   */
  constructor(node: Node) {
    if (!node || !node.id) {
      throw new Error("Node must have an id");
    }
    this.node = node;
    this.connections = [];
    this.state = {};
  }

  /**
   * Gets the unique identifier of this node.
   * @returns The node's ID as a string
   */
  getId(): string {
    return String(this.node.id);
  }

  /**
   * Gets the data payload associated with this node.
   * This typically contains node-specific configuration like parameters.
   * @returns The node's data object, or an empty object if not defined
   */
  getData(): any {
    return this.node.data || {};
  }

  /**
   * The state fields this node declares through its model's
   * {@link NodeModel.stateFields} (function form evaluated for this node).
   * Empty when the model declares none.
   */
  getStateFields(): StateFieldDefinition[] {
    return resolveStateFields(
      (this.constructor as typeof NodeModel).stateFields,
      this.node
    );
  }

  /**
   * Gets the display name of this node (`data.name` set in the editor,
   * falling back to the node type, then the node id). Display-only — state
   * references always use the node id (`{{state.<nodeId>.<key>}}`), so
   * renaming a node never breaks templates.
   * @returns The node's display name
   */
  getName(): string {
    const name = this.getData().name;
    if (typeof name === "string" && name.trim() !== "") {
      return name.trim();
    }
    return this.node.type ? String(this.node.type) : this.getId();
  }

  /**
   * Returns the current resolution scope (`event`, `trigger`, `state`) for
   * dynamic values. The scope is provided by the WorkflowModel while an
   * event is being processed; outside a workflow run (e.g. plain unit tests
   * of a node) an empty scope is returned.
   */
  getScope(): ResolutionScope {
    return this.scopeProvider ? this.scopeProvider() : emptyResolutionScope();
  }

  /**
   * Loads the lazy scope namespaces a node needs (host scope extensions,
   * e.g. `order` fetched over an API) and returns the fresh scope.
   *
   * Lazy namespaces are `undefined` in {@link getScope} until loaded; each
   * is loaded at most once per event per instance. Engine namespaces
   * (`event`, `trigger`, `state`) are always present and need no loading.
   *
   * @param namespaces - Namespaces to load. When omitted, the namespaces
   *          referenced by `{{…}}` templates anywhere in this node's `data`
   *          are loaded. Unknown names are ignored.
   */
  async loadScope(namespaces?: Iterable<string>): Promise<ResolutionScope> {
    if (this.scopeLoader) {
      const names = namespaces
        ? [...namespaces]
        : findScopeReferences(this.getData());
      if (names.length > 0) {
        await this.scopeLoader(names);
      }
    }
    return this.getScope();
  }

  /**
   * Resolves a single value that may contain `{{path}}` placeholders against
   * the current scope. A string that is exactly one placeholder keeps the
   * resolved value's type (`"{{state.fetch.count}}"` → number); embedded
   * placeholders produce a string. Non-strings pass through unchanged.
   */
  resolveValue(value: unknown): unknown {
    return resolveValue(value, this.getScope());
  }

  /**
   * Returns this node's `data.params` with every `{{path}}` placeholder
   * resolved against the current scope (deep walk through objects/arrays).
   * The node definition itself is never mutated.
   *
   * Lazy host namespaces must be loaded first — see
   * {@link resolveParamsAsync}, which does both.
   */
  resolveParams(): any {
    return resolveDeep(this.getData().params ?? {}, this.getScope());
  }

  /**
   * Like {@link resolveParams}, but first loads the lazy scope namespaces
   * the params reference (host scope extensions).
   */
  async resolveParamsAsync(): Promise<any> {
    const params = this.getData().params ?? {};
    const scope = await this.loadScope(findScopeReferences(params));
    return resolveDeep(params, scope);
  }

  /**
   * Checks if this node is equal to another node by comparing IDs.
   * @param node - The node to compare against (can be null)
   * @returns True if the nodes have the same ID, false otherwise
   */
  equals(node: NodeModel | null): boolean {
    // Node can be null, when workflow finishes
    if (!node) {
      return false;
    }
    if (node instanceof NodeModel) {
      return this.getId() === node.getId();
    }
    return false;
  }

  /**
   * Gets the current internal state of the node.
   * State is used to share data between `acceptEvent` and `nextNode` methods.
   * @returns The current state object
   */
  getState(): any {
    return this.state;
  }

  /**
   * Replaces the entire internal state of the node.
   * @param state - The new state object
   */
  setState(state: any) {
    this.state = state;
  }

  /**
   * Called by the engine when a run moves onto this node, before the node is
   * given the event (not on the start node, which no edge leads to, and not
   * when a node that stayed pending is given a later event).
   *
   * The default clears the node's state, so every visit starts afresh: a
   * node re-entered through a cycle in the graph must not act on what it
   * recorded on an earlier visit (a `Wait` would otherwise find its earlier
   * `waitStartsAt` and resolve at once). Override it to keep part of the
   * state across visits, e.g. a loop counter:
   *
   * ```typescript
   * enter(event: Event) {
   *   const { laps = 0 } = this.getState() ?? {};
   *   super.enter(event);
   *   this.updateState({ laps });
   * }
   * ```
   *
   * @param _event - The event being processed when the run enters the node
   */
  enter(_event: Event): void {
    this.setState({});
  }

  /**
   * Merges changes into the existing state (shallow merge).
   * @param changes - Object containing state properties to update
   */
  updateState(changes: any) {
    this.state = {
      ...this.state,
      ...changes,
    };
  }

  /** Outcome reported for the event being processed, see {@link reportOutcome} */
  #outcome: NodeOutcome | undefined;

  /**
   * Reports what this node did with the event it is processing, for the run
   * history (see {@link NodeOutcome}). Call it from `acceptEvent` or
   * `nextNode`; later calls for the same event merge into earlier ones.
   *
   * The workflow records it on the history item of the transition out of
   * this node. When the node does not accept the event (or accepts it and
   * stays), a reported outcome is still recorded, as an `outcome` item — e.g.
   * an action that declines an event and waits to be retried.
   *
   * The outcome is not part of the node's persisted state.
   * @param outcome - What the node did
   */
  reportOutcome(outcome: NodeOutcome) {
    this.#outcome = { ...(this.#outcome ?? {}), ...outcome };
  }

  /**
   * Returns the outcome reported for the current event, if any, without
   * clearing it.
   */
  peekOutcome(): NodeOutcome | undefined {
    return this.#outcome;
  }

  /**
   * Returns and clears the outcome reported for the current event. Called by
   * the workflow when it records the history item.
   */
  takeOutcome(): NodeOutcome | undefined {
    const outcome = this.#outcome;
    this.#outcome = undefined;
    return outcome;
  }

  /**
   * Connects this node to a target node via an edge.
   * This node becomes the source node of the connection.
   * @param targetNode - The node to connect to
   * @param edge - The edge defining the connection
   * @throws Error if attempting to connect node to itself
   * @throws Error if connection already exists with the same source handle
   */
  connect(targetNode: NodeModel, edge: EdgeModel) {
    if (this.getId() === targetNode.getId()) {
      throw new Error("Cannot connect node to itself");
    }
    // Check if targetNode is already connected
    const sameConnection = this.connections.find(
      (c) => c.targetNode.getId() === targetNode.getId()
    );
    if (sameConnection) {
      const prevEdge = sameConnection.edge;
      // You can connect to the same node only if the source handle is different
      // (e.g. to the same node but different output)
      if (prevEdge.getSourceHandle() === edge.getSourceHandle()) {
        throw new Error("Connection already exists");
      }
    }
    // Add connection
    this.connections.push({
      targetNode,
      edge,
    });
  }

  /**
   * Returns all outgoing connections from this node.
   * @returns Array of Connection objects containing targetNode and edge
   */
  getConnections(): Connection[] {
    return this.connections;
  }

  /**
   * Returns all source handle identifiers (output labels) for this node.
   * Source handles define the different output paths from this node.
   * @returns Array of source handle strings
   */
  getSourceHandles(): string[] {
    return this.connections.map((c) => c.edge.getSourceHandle());
  }

  /**
   * Finds the target node connected to a specific source handle.
   * @param sourceHandle - The source handle (output) identifier to look up
   * @returns The connected NodeModel, or null if no connection exists for the handle
   */
  getTargetNodeFromSourceHandle(sourceHandle: string): NodeModel | null {
    const connection = this.connections.find(
      (c) => c.edge.getSourceHandle() === sourceHandle
    );
    if (connection) {
      return connection.targetNode;
    }
    return null;
  }

  /**
   * Returns the target node connected to the first source handle, or null
   * if this node has no outgoing connections.
   *
   * Most pass-through nodes (single output) implement `nextNode` as
   * `return this.getDefaultNext();`. Use it instead of repeating the
   * `getSourceHandles()[0]` lookup by hand.
   */
  getDefaultNext(): NodeModel | null {
    const handle = this.getSourceHandles()[0];
    if (!handle) {
      return null;
    }
    return this.getTargetNodeFromSourceHandle(handle);
  }

  /**
   * Accepts and processes an incoming event.
   *
   * This method must be overridden by subclasses to define how the node
   * handles events. The method can be called multiple times for the same
   * logical operation (e.g., start wait, then complete wait).
   *
   * @param event - The event to process
   * @returns Promise resolving to true if event is accepted and processing is complete,
   *          false if the node is still waiting or doesn't accept the event
   * @throws Error if not implemented by subclass
   */
  async acceptEvent(_event: Event): Promise<boolean> {
    // This method should be overridden by subclasses
    throw new Error("acceptEvent method not implemented");
  }

  /**
   * Declares the event subscription this node wants while the workflow is
   * parked on it.
   *
   * Called by the WorkflowManager after each run that leaves the workflow
   * waiting on this node (only when a SubscriptionStore is configured). If it
   * returns a request, the manager registers a subscription so that a
   * matching event arriving in another subject space is delivered back to
   * this exact instance via `deliverEvent`; the manager also deletes the
   * subscription once the workflow advances past this node. Nodes only
   * *declare* interest — they never touch the SubscriptionStore themselves.
   *
   * The delivered event is handed to this node through the regular
   * `acceptEvent(event)`, so a custom node can apply additional acceptance
   * logic on top of the store-level match.
   *
   * The base implementation returns null (no subscription). Override it in
   * custom nodes that wait for events outside the instance's own subject
   * space. Built-in Trigger / TriggerOrTimeout nodes implement it from their
   * `params.match` configuration.
   *
   * May be async (the manager awaits it), e.g. to `await this.loadScope()`
   * when the subscription is built from lazy host namespaces.
   *
   * @param _context - The instance's context (e.g. to resolve values from
   *          the trigger event captured in `context.triggerEvent`)
   * @returns The subscription to register, or null for none
   */
  getSubscription(
    _context: Context
  ): SubscriptionRequest | null | Promise<SubscriptionRequest | null> {
    return null;
  }

  /**
   * Re-schedules the node's own pending timers if they are overdue — called
   * by `WorkflowManager.rearmOverdueWaits` on the node an instance is parked
   * on (e.g. after a disabled workflow is re-enabled, when timeouts that
   * fired meanwhile were dropped). Changes to the node state are persisted.
   *
   * The default does nothing. `WaitModel` (and so `TriggerOrTimeout`)
   * re-schedules its timeout when the deadline has passed.
   *
   * @param _event - Synthetic event carrying the current time and routing
   * @returns True if something was re-scheduled
   */
  async rearmTimers(_event: Event): Promise<boolean> {
    return false;
  }

  /**
   * Determines the next node to execute after processing an event.
   *
   * This method must be overridden by subclasses. It is called after
   * `acceptEvent` returns true to determine where the workflow should go next.
   *
   * @param event - The event that was processed
   * @returns Promise resolving to the next NodeModel to execute,
   *          or null if the workflow should end
   * @throws Error if not implemented by subclass
   */
  async nextNode(_event: Event): Promise<NodeModel | null> {
    // This method should be overridden by subclasses
    throw new Error("nextNode method not implemented");
  }
}

export default NodeModel;
