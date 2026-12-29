# Engine API

API reference for the `@omega-flow/engine` package.

## WorkflowManager

Top-level orchestrator that manages multiple workflows across domains and subjects.

### Constructor

```typescript
new WorkflowManager(config: WorkflowManagerConfig)
```

### WorkflowManagerConfig

| Property | Type | Description |
|----------|------|-------------|
| `workflowStore` | `WorkflowStore` | Storage backend for workflow definitions |
| `workflowMemory` | `WorkflowMemory` | Storage backend for workflow execution contexts |
| `workflowScheduler` | `WorkflowScheduler` | Scheduler for time-based events |
| `nodeModels` | `NodeModelRegistry` | Map of node type names to their NodeModel classes (`Record<string, NodeModelClass>`) |
| `subscriptionStore` | `SubscriptionStore` *(optional)* | Storage backend for cross-subject [event subscriptions](/guide/event-subscriptions). Absent → subscriptions disabled, zero behavior change |
| `eventExtractor` | `(event: Event) => [string, string]` *(optional)* | Fallback to derive `[domain, subjectId]` from events without explicit envelope routing. Events carrying top-level `domain`/`subjectId` route by them directly (the extractor is not called); an event with neither is a routing error |
| `logger` | `Logger \| ((event: Event) => Logger)` *(optional)* | Where the engine writes lifecycle output. A function is resolved once per event, so a shared manager can log through a per-tenant child logger. Defaults to [`defaultLogger`](#logger) |
| `nodeServices` | `NodeServicesExtension \| ((context: NodeServicesContext) => NodeServicesExtension)` *(optional)* | Extra services merged into every node's `this.services`. A function is called each time the manager builds a workflow run for the event (once per active instance resumed, once for the start attempt, and for each targeted delivery or re-arm). Engine-owned keys always win |
| `scopeExtensions` | `ScopeExtensions \| ((context: NodeServicesContext) => ScopeExtensions)` *(optional)* | Host namespaces added to the [dynamic value](/guide/dynamic-values) resolution scope. Function values are lazy (possibly async) loaders run only when referenced, at most once per event per instance. `event` / `trigger` / `state` cannot be overridden. A function for the whole option is called like `nodeServices`. See [Scope Extensions](/guide/scope-extensions) |
| `lifecycleHooks` | `LifecycleHooks \| ((context: NodeServicesContext) => LifecycleHooks)` *(optional, since 0.5.0)* | Instance lifecycle hooks: `beforeStartInstance` (may refuse a start; a refusal logs `instance.skipped` with the hook's reason and saves no context), `onInstanceStarted`, `onStep`, `onInstanceEnded` (fire after the context is saved). A function is called like `nodeServices`. See [Lifecycle Hooks](/guide/lifecycle-hooks) |
| `maxStepsPerEvent` | `number` *(optional, since 0.8.0)* | Cap on the transitions one event may drive one instance through. Reaching it ends the instance where it stands (`endReason: "step_limit"`) and logs `instance.step_limit` (error), instead of looping forever in a cycle that never parks. Default `100` (`DEFAULT_MAX_STEPS_PER_EVENT`); `0` turns it off. See [Cycles](/guide/engine-execution#cycles) |
| `isRetryableError` | `(error, info) => boolean` *(optional, since 0.11.0)* | Whether an error that stopped one workflow makes `processEvent` reject so the event is delivered again. `info.retryable` is the engine's own answer. See [Error Handling](/guide/engine-execution#error-handling) |

### Methods

#### processEvent

```typescript
processEvent(event: Event): Promise<ProcessEventResult>
```

Process an event — the single entry point for every incoming message:
- An **addressed event** (`event.delivery` present: a subscription delivery
  copy or, since 0.4.0, a `Wait` / `TriggerOrTimeout` timeout) resumes
  exactly the addressed instance (targeted, never starts instances)
- Any other event is routed to the workflows of its subject: active
  instances are resumed, new instances started if frequency rules allow
- With a `subscriptionStore` configured, matching subscriptions are then
  looked up and one delivery copy per subscriber is scheduled through the
  `workflowScheduler` (delay 0)

**Rejects** with `ProcessEventError` *(since 0.11.0)* when a workflow failed for
a retryable reason, after the other workflows were handled. Its `failures`
list `{ workflowId, error }`, `cause` is the first error. Hand the same event
to `processEvent` again; see
[Error Handling](/guide/engine-execution#error-handling).

**Returns** `ProcessEventResult`:

| Property | Type | Description |
|----------|------|-------------|
| `delivered` | `boolean` *(only for addressed events)* | Whether the target instance advanced. `false` when the event was dropped (instance gone, completed, no longer parked on the addressed node, workflow disabled), when the parked node did not accept it (e.g. a stale timeout), or when the instance was orphaned and ended |
| `deliveries` | `ScheduledDelivery[]` | Deliveries scheduled for matched subscriptions (`scheduleId`, `workflowId`, `subjectId`, `instanceId`, `nodeId`, `matchSubjectId`) |

::: details How processEvent handles subscriptions internally
The subscription pipeline is fully encapsulated — these steps are private
implementation details, listed here only to explain the observable behavior:

- **Match** — subscriptions in the event's domain, for the event's type,
  whose `matchSubjectId` equals the event's own subject id, plus wildcard
  subscriptions. Skipped when no `subscriptionStore` is configured and for
  delivery copies (a delivered copy never fans out again).
- **Delivery copy** — the matched event is retargeted at each subscriber via
  explicit envelope routing (top-level `domain`/`subjectId`, which always win
  over any `eventExtractor` — the copy is self-routing), carrying
  `event.delivery` metadata (`EventDelivery` — workflowId, instanceId,
  nodeId, sourceSubjectId). `data.subjectId` is also retargeted for
  transports that read it.
- **Targeted resume** — a delivery copy resumes exactly the addressed
  instance; it never starts new instances and never touches any other
  instance. The delivery is dropped with a log (`delivered: false`) when the
  workflow or instance is gone, the instance already completed, or it is no
  longer parked on the node recorded in `event.delivery.nodeId` (unless a node
  further on asked for this event again with a `RetryableError`), or it already
  got this subscription delivery — this makes redelivery idempotent.
:::

#### listInstancesOnNode

```typescript
listInstancesOnNode(domain: string, workflowId: string, nodeId: string): Promise<InstanceRef[]>

interface InstanceRef {
  domain: string;
  workflowId: string;
  subjectId: string;
  instanceId: string;
  currentNodeId: string | null;
  startedAt: number;
}
```

Lists the active instances of a workflow parked on a node, across all
subjects of the domain — e.g. to show "N instances wait here" before a node is
deleted. The node does not have to exist in the definition any more. Requires
a `WorkflowMemory` with `findContexts` (or, as a fallback, `getAllContexts`);
throws otherwise.

#### countActiveInstancesByNode

```typescript
countActiveInstancesByNode(domain: string, workflowId: string): Promise<Record<string, number>>
```

Counts the active instances of a workflow per node they are parked on, across
all subjects of the domain — e.g. "N waiting here" badges on an editor canvas
(since 0.7.0). Nodes with no active instance are left out.
Uses the memory's optional `countActiveContexts`, which a backend can answer
from an index alone (`DynamoDBWorkflowMemory` with `activeIndexName`);
otherwise counts the result of `findContexts` (or `getAllContexts`).

#### findInstances

```typescript
findInstances(domain: string, query?: ContextQuery): Promise<ContextPage>
```

*Since 0.5.0.* Query instances across the subjects of a domain by
`workflowId`, `subjectId`, `currentNodeId`, `isCompleted` and a `startedAt`
range, ordered by `startedAt` (`order`), one page at a time (`limit`,
`cursor`). Returns `{ items, nextCursor? }`; `items` are contexts annotated
with `subjectId`. Uses the memory's `findContextsPage`, or pages the result of
`findContexts` / `getAllContexts` in process. See
[Instance Queries](/guide/instance-queries).

#### endInstancesOnNode

```typescript
endInstancesOnNode(
  domain: string,
  workflowId: string,
  nodeId: string,
  options?: { reason?: string }
): Promise<InstanceRef[]>
```

Ends every active instance parked on the node where it stands and returns
those that were ended. Each context is marked `isCompleted` with
`endReason` (default `"ended_by_host"`) and an `ended` history item; its
subscriptions are removed and its pending timeouts are dropped when they fire.
Nothing downstream of the node runs. An instance that moved on in the
meantime is skipped; a failing save is logged (`instance.end_failed`) and
skipped.

#### endInstance

```typescript
endInstance(
  domain: string,
  workflowId: string,
  subjectId: string,
  instanceId: string,
  options?: { reason?: string; expectedNodeId?: string }
): Promise<boolean>
```

Ends one active instance the same way. Returns `false` if it does not exist,
is already completed, or (with `expectedNodeId`) is parked elsewhere.

#### rearmOverdueWaits

```typescript
rearmOverdueWaits(domain: string, workflowId: string): Promise<InstanceRef[]>
```

Call after re-enabling a disabled workflow. For every active instance, the node
it is parked on re-schedules its overdue timers (`NodeModel.rearmTimers`): a
`Wait` / `TriggerOrTimeout` past its deadline gets its timeout again with
delay 0. Returns the instances that were re-armed. Does nothing for a
disabled or missing workflow; instances on a deleted node are skipped. Needs
`findContexts` (or `getAllContexts`) on the memory, like `listInstancesOnNode`.

#### getScheduler

```typescript
getScheduler(): WorkflowScheduler
```

Returns the workflow scheduler instance.

#### getSubscriptionStore

```typescript
getSubscriptionStore(): SubscriptionStore | undefined
```

Returns the subscription store, or `undefined` when subscriptions are disabled.

### Example

```typescript
import {
  WorkflowManager,
  InMemoryWorkflowStore,
  InMemoryWorkflowMemory,
  InMemoryWorkflowScheduler,
  defaultNodeModels,
} from "@omega-flow/engine";

const scheduler = new InMemoryWorkflowScheduler();

const manager = new WorkflowManager({
  workflowStore: new InMemoryWorkflowStore(
    workflows.map((workflow) => ({ domain: "default", workflow }))
  ),
  workflowMemory: new InMemoryWorkflowMemory(),
  workflowScheduler: scheduler,
  nodeModels: defaultNodeModels,
  eventExtractor: (event) => ["default", event.data.userId],
});

// The in-memory scheduler delivers due events back through the manager
scheduler.setWorkflowManager(manager);

await manager.processEvent({
  id: "evt-1",
  type: "user.signup",
  time: Date.now(),
  data: { userId: "user-123" }
});
```

---

## WorkflowModel

Executes a single workflow instance. Manages the lifecycle of workflow execution including state transitions and event processing.

### Constructor

```typescript
new WorkflowModel(
  workflow: Workflow,
  nodeModels: NodeModelRegistry,
  services?: NodeServices,
  options?: WorkflowModelOptions
)
```

| Parameter | Type | Description |
|-----------|------|-------------|
| `workflow` | `Workflow` | The workflow definition to execute |
| `nodeModels` | `NodeModelRegistry` | Map of node type names to their classes |
| `services` | `NodeServices` | Optional services bag injected into all nodes |
| `options` | `WorkflowModelOptions` | Optional settings: `{ scopeExtensions?: ScopeExtensions }` (see [Scope Extensions](/guide/scope-extensions)) |

### Properties

| Property | Type | Description |
|----------|------|-------------|
| `workflow` | `Workflow` | The workflow definition |
| `nodes` | `NodeModel[]` | Instantiated node models |
| `edges` | `EdgeModel[]` | Edge models connecting nodes |
| `currentNode` | `NodeModel \| null` | Node currently waiting for events |
| `history` | `WorkflowHistoryItem[]` | Execution history |
| `status` | `WorkflowStatus` | Current execution status |
| `instanceId` | `string` | Unique instance identifier |
| `startedAt` | `number` | Start timestamp (ms) |

### Methods

#### start

```typescript
start(): void
```

Starts or resumes workflow execution. If no context was set, starts from the beginning. If a context was set via `setContext()`, resumes from the saved position.

**Throws:** Error if workflow is already running or completed.

#### acceptEvent

```typescript
acceptEvent(event: Event): Promise<void>
```

Processes an incoming event through the workflow. Passes the event to the current node and handles transitions. Recursively processes through subsequent nodes until a node doesn't accept the event or the workflow completes.

**Throws:** Error if workflow is not in waiting status.

#### getContext

```typescript
getContext(): Context
```

Exports the current workflow state as a Context object for persistence.

#### setContext

```typescript
setContext(context: Context): void
```

Restores workflow state from a previously saved context. Call `start()` after this to begin processing events.

**Throws:** Error if workflow is already running or context is invalid.

#### getStatus

```typescript
getStatus(): WorkflowStatus
```

Returns the current execution status.

#### getCurrentNode

```typescript
getCurrentNode(): NodeModel | null
```

Returns the current node waiting for events.

**Throws:** Error if workflow is not running.

#### getStartNode

```typescript
getStartNode(): NodeModel | null
```

Returns the start node (node with no incoming edges).

#### getNode

```typescript
getNode(nodeId: string | null): NodeModel | null
```

Finds a node by its ID.

### Example

```typescript
import { WorkflowModel, defaultNodeModels } from "@omega-flow/engine";

// Create and start
const workflow = new WorkflowModel(workflowDef, defaultNodeModels);
workflow.start();

// Process event
await workflow.acceptEvent({
  id: "evt-1",
  type: "trigger-event",
  time: Date.now(),
  data: {}
});

// Check status
console.log(workflow.getStatus()); // "waiting" | "completed"

// Save state
const savedContext = workflow.getContext();
// ... persist savedContext ...

// Later, restore and continue
const workflow2 = new WorkflowModel(workflowDef, defaultNodeModels);
workflow2.setContext(savedContext);
workflow2.start();
await workflow2.acceptEvent(nextEvent);
```

---

## NodeModel

Base class for all workflow node types. Subclasses implement specific node behaviors.

### Constructor

```typescript
new NodeModel(node: Node)
```

### Properties

| Property | Type | Description |
|----------|------|-------------|
| `node` | `Node` | The underlying node definition |
| `connections` | `Connection[]` | Outgoing connections to other nodes |
| `state` | `any` | Internal state for cross-method data sharing |
| `services` | `NodeServices` | Services available to the node (scheduler, etc.) |

### Methods

#### Static: create

```typescript
static create(node: Node): NodeModel
```

Factory method to create a node instance. Subclasses should override for type validation.

#### getId

```typescript
getId(): string
```

Returns the node's unique identifier.

#### getData

```typescript
getData(): any
```

Returns the node's data payload (params, configuration).

#### getName

```typescript
getName(): string
```

The node's display name (`data.name` set in the editor, falling back to the
node type). Display-only — [dynamic value](/guide/dynamic-values) state
references always use the node id (`state.<nodeId>.…`), so renaming a node
never breaks templates.

#### getScope

```typescript
getScope(): ResolutionScope
```

The current [dynamic value](/guide/dynamic-values) resolution scope
(`{ event, trigger, state }` plus host [scope extensions](/guide/scope-extensions)).
Provided by the `WorkflowModel` while an event is being processed; empty
outside a workflow run. Lazy host namespaces are `undefined` until loaded
with `loadScope()`.

#### loadScope

```typescript
loadScope(namespaces?: Iterable<string>): Promise<ResolutionScope>
```

Loads the lazy [scope extension](/guide/scope-extensions) namespaces the node
needs and returns the fresh scope. Without arguments it loads the namespaces
referenced by `{{…}}` templates anywhere in the node's `data`. Each namespace
is loaded at most once per event per instance; unknown names are ignored.

#### resolveValue

```typescript
resolveValue(value: unknown): unknown
```

Resolves one value that may contain template placeholders (scope paths in
double curly braces) against the
current scope. A string that is exactly one placeholder keeps the resolved
value's type; embedded placeholders produce a string; non-strings pass
through.

#### resolveParams

```typescript
resolveParams(): any
```

Returns `data.params` with every template placeholder deep-resolved against
the current scope. Never mutates the node definition.

#### resolveParamsAsync

```typescript
resolveParamsAsync(): Promise<any>
```

Like `resolveParams()`, but first loads the lazy scope namespaces the params
reference. The built-in Action uses it for `resolvedParams`.

#### Static: stateFields / getStateFields

```typescript
static stateFields?: StateFieldsDeclaration;
getStateFields(): StateFieldDefinition[];
```

The fields the node type writes into its state — the same
[declaration](/api/types#statefieldsdeclaration) the editor's
`NodeTypeDefinition.stateFields` takes, so a host declares it once and uses
it on both sides. `getStateFields()` evaluates it for the concrete node.
Descriptive only: the engine does not validate state writes against it.

#### getState

```typescript
getState(): any
```

Gets the node's internal state.

#### setState

```typescript
setState(state: any): void
```

Replaces the node's internal state.

#### updateState

```typescript
updateState(changes: any): void
```

Merges changes into existing state (shallow merge).

#### connect

```typescript
connect(targetNode: NodeModel, edge: EdgeModel): void
```

Connects this node to a target node via an edge.

#### getConnections

```typescript
getConnections(): Connection[]
```

Returns all outgoing connections.

#### getSourceHandles

```typescript
getSourceHandles(): string[]
```

Returns all source handle (output) identifiers.

#### getTargetNodeFromSourceHandle

```typescript
getTargetNodeFromSourceHandle(sourceHandle: string): NodeModel | null
```

Gets the node connected to a specific output handle.

#### getDefaultNext

```typescript
getDefaultNext(): NodeModel | null
```

Shortcut for the single-output case — returns the node connected to the first source handle, or `null` if this node has no outgoing connections. Use it instead of `getTargetNodeFromSourceHandle(getSourceHandles()[0])` in pass-through nodes.

#### acceptEvent (abstract)

```typescript
acceptEvent(event: Event): Promise<boolean>
```

Processes an incoming event. Must be overridden by subclasses.

**Returns:** `true` if event is accepted and processing is complete, `false` if still waiting.

#### nextNode (abstract)

```typescript
nextNode(event: Event): Promise<NodeModel | null>
```

Determines the next node to execute. Must be overridden by subclasses.

**Returns:** The next NodeModel, or `null` to end the workflow.

#### rearmTimers

```typescript
async rearmTimers(event: Event): Promise<boolean>
```

Called by `WorkflowManager.rearmOverdueWaits` on the node an instance is
parked on, with a synthetic event carrying the current time. Re-schedule the
node's own overdue timers and return `true`; node state changes are
persisted. The default returns `false`; `WaitModel` / `TriggerOrTimeout`
re-schedule their timeout when the deadline has passed (throttled to once a
minute).

#### getSubscription

```typescript
getSubscription(
  context: Context
): SubscriptionRequest | null | Promise<SubscriptionRequest | null>
```

Declares the cross-subject [event subscription](/guide/event-subscriptions)
this node wants while the workflow is parked on it. Called by the
`WorkflowManager` after each run that leaves the workflow waiting on this
node (only when a `SubscriptionStore` is configured); the manager registers
and cleans up the subscription — nodes only declare interest.

The base implementation returns `null` (no subscription). Built-in `Trigger`
and `TriggerOrTimeout` implement it (async) from their `params.match`
section; custom nodes can override it freely, sync or async — the manager
awaits the result.

```typescript
interface SubscriptionRequest {
  eventType: string;    // event type to subscribe to
  matchSubjectId: string;   // source subject id, or "*" for wildcard
  ttlSeconds?: number;  // optional safety-net TTL hint
}
```

### Example

```typescript
import { NodeModel } from "@omega-flow/engine";
import type { Node, Event } from "@omega-flow/types";

class MyCustomNode extends NodeModel {
  static create(node: Node): MyCustomNode {
    if (node.type !== "MyCustom") {
      throw new Error("Node type must be MyCustom");
    }
    return new this(node);
  }

  async acceptEvent(event: Event): Promise<boolean> {
    const data = this.getData();
    if (event.type === data.params.triggerEvent) {
      this.setState({ processed: true });
      return true;
    }
    return false;
  }

  async nextNode(event: Event): Promise<NodeModel | null> {
    return this.getDefaultNext();
  }
}
```

---

## NodeModelClass / NodeModelRegistry

Helper type aliases for typing custom node classes and registries.

```typescript
import type { NodeModelClass, NodeModelRegistry } from "@omega-flow/engine";

// NodeModelClass = typeof NodeModel
// NodeModelRegistry = Record<string, NodeModelClass>
```

`NodeModelRegistry` is the type accepted by `WorkflowManagerConfig.nodeModels` and `WorkflowModel`'s constructor.

---

## NodeServices

Services injected into nodes by the engine, so nodes reach infrastructure without the base class growing a property per dependency.

```typescript
interface NodeServices {
  scheduler?: WorkflowScheduler;
  logger?: Logger;
  instance?: NodeInstanceInfo;
  [key: string]: unknown; // host-provided services
}
```

| Property | Type | Description |
|----------|------|-------------|
| `scheduler` | `WorkflowScheduler` | Scheduler for nodes that schedule future events |
| `logger` | `Logger` | The configured logger — see [Logger](#logger) |
| `instance` | `NodeInstanceInfo` | Identity of the run this node belongs to |
| *(anything else)* | `unknown` | Host services passed through `WorkflowManagerConfig.nodeServices` |

The first three are owned by the engine and are applied last, so a host cannot replace them.

Nodes access services via `this.services`:

```typescript
if (this.services.scheduler) {
  await this.services.scheduler.schedule(event, delayMs);
}
```

When using `WorkflowManager`, services are constructed and injected automatically. When using `WorkflowModel` directly, pass them as the third constructor argument — the model still fills in `instance` itself.

### NodeInstanceInfo

```typescript
interface NodeInstanceInfo {
  workflowId: string;
  instanceId: string;      // "" until the model has started
  domain?: string;         // set when running under a WorkflowManager
  subjectId?: string;
  triggerEvent?: Event;    // the event that started this instance
}
```

Maintained by the engine: `instanceId` is published on `start()`, `triggerEvent` on every context restore and when the start node fires. While the start node evaluates an event, `triggerEvent` holds that event (the trigger candidate) and is cleared again if the start node does not fire. It is always the same event as the resolution scope's `trigger`. All nodes of one run share the same object, so they always observe the current values.

### NodeServicesContext

Passed to a `nodeServices` factory.

```typescript
interface NodeServicesContext {
  event: Event;
  domain: string;
  subjectId: string;
  workflowId: string;
}
```

### NodeServicesExtension

`Omit<NodeServices, "scheduler" | "logger" | "instance">` — the part of the services bag a host may contribute.

---

## Logger

The interface the engine logs through. See [Logging](/guide/engine-execution#logging) for the event names it emits.

```typescript
interface Logger {
  debug(event: string, meta?: Record<string, unknown>): void;
  info(event: string, meta?: Record<string, unknown>): void;
  warn(event: string, meta?: Record<string, unknown>): void;
  error(event: string, meta?: Record<string, unknown>): void;
}
```

`defaultLogger` is exported and used when no logger is configured: no-op at debug and info level, `console.warn` / `console.error` for the rest.

---

## Lifecycle Hooks

*Since 0.5.0.* Types of `WorkflowManagerConfig.lifecycleHooks`, all exported
from `@omega-flow/engine`: `LifecycleHooks`, `InstanceHookBase`,
`BeforeStartInstancePayload`, `StartDecision`, `InstanceStartedPayload`,
`InstanceStepPayload`, `InstanceEndedPayload`, `InstanceEndReason`. See
[Lifecycle Hooks](/guide/lifecycle-hooks) for when each hook fires and the
payloads.

### createResumeEvent

```typescript
createResumeEvent(
  target: { domain: string; workflowId: string; subjectId: string; instanceId: string; nodeId: string },
  data?: Record<string, unknown>,
  options?: { id?: string; time?: number }
): Event
```

Builds an instance-addressed `system:resume` event (`RESUME_EVENT_TYPE` from
`@omega-flow/types`) for `processEvent`: it resumes only the addressed
instance and only while it is still parked on `nodeId`. Used to re-drive an
instance whose node declined an event earlier; see
[Re-driving a declined action](/guide/lifecycle-hooks#re-driving-a-declined-action).

## Node Helpers

| Export | Description |
|--------|-------------|
| `evaluateConditions(conditions, facts, scope?)` | Evaluates the editor's `Conditions` format against a facts object. Custom Condition nodes use it to run the same rules over their own facts instead of `event.data`. With a `scope`, facts whose first segment is a scope namespace resolve against it |
| `findConditionScopeReferences(conditions)` | Scope namespaces a `Conditions` tree references (fact roots and value templates) — pass to `loadScope()` |
| `resolveTemplate(template, values)` | Resolves `{{path}}` placeholders against a values object |
| `resolveValue` / `resolveDeep` / `resolvePath` | Resolve one value / a params structure / a dot path against a scope |
| `buildResolutionScope(nodes, event, triggerEvent, extensions?)` | Builds a `ResolutionScope`; extension keys colliding with `event` / `trigger` / `state` are ignored |
| `findScopeReferences(value)` | Namespaces referenced by `{{…}}` templates anywhere in a value |
| `ENGINE_SCOPE_NAMESPACES` | `["event", "trigger", "state"]` |
| Types: `ResolutionScope`, `ScopeExtensions`, `ScopeNamespaceLoader`, `ScopeLoaderContext`, `WorkflowModelOptions` | See [Scope Extensions](/guide/scope-extensions) |

---

## Storage Interfaces

### WorkflowStore

Interface for workflow definition storage.

```typescript
interface WorkflowStore {
  getWorkflow(domain: string, workflowId: string): Promise<Workflow | null>;
  getAllWorkflows(domain: string): Promise<Workflow[]>;
}
```

| Method | Description |
|--------|-------------|
| `getWorkflow` | Retrieve a workflow definition by ID |
| `getAllWorkflows` | Get all workflow definitions for a domain |

### WorkflowMemory

Interface for workflow execution state storage.

```typescript
interface WorkflowMemory {
  getContexts(domain: string, workflowId: string, subjectId: string): Promise<Context[]>;
  saveContext(domain: string, workflowId: string, subjectId: string, context: Context): Promise<void>;
  deleteContext(domain: string, workflowId: string, subjectId: string, instanceId: string): Promise<void>;
  findContexts?(domain: string, query: ContextQuery): Promise<SubjectContext[]>;
  findContextsPage?(domain: string, query: ContextQuery): Promise<ContextPage>;
}
```

| Method | Description |
|--------|-------------|
| `getContexts` | Get all contexts for a workflow and subject |
| `saveContext` | Save a workflow context |
| `deleteContext` | Delete a specific workflow instance context |
| `findContexts` *(optional)* | Find contexts across subjects of a domain (`SubjectContext` = `Context & { subjectId }`) matching a [`ContextQuery`](/guide/instance-queries#contextquery). Used by `listInstancesOnNode` / `endInstancesOnNode`; without it the manager falls back to `getAllContexts` when present. With a `limit` it returns one page |
| `countActiveContexts` *(optional)* | Active contexts of a workflow per `currentNodeId` (`Record<string, number>`). Used by `countActiveInstancesByNode`; without it the manager counts the result of `findContexts` |
| `findContextsPage` *(optional, since 0.5.0)* | One page of `findContexts` and the cursor of the next (`ContextPage`). Used by `findInstances`. Helpers for implementers: `pageContexts`, `matchesContextQuery`, `encodeContextCursor` / `decodeContextCursor` |

### WorkflowScheduler

Interface for scheduling future events.

```typescript
interface WorkflowScheduler {
  schedule(event: Event, delayMs: number): Promise<string>;
  cancel(scheduleId: string): Promise<boolean>;
}
```

| Method | Description |
|--------|-------------|
| `schedule` | Schedule an event to be delivered after a delay |
| `cancel` | Cancel a scheduled event |

### SubscriptionStore

Interface for cross-subject [event subscription](/guide/event-subscriptions) storage. Optional — configure it via `WorkflowManagerConfig.subscriptionStore` to enable the feature.

```typescript
interface SubscriptionStore {
  put(subscription: Subscription): Promise<void>;
  match(domain: string, eventType: string, matchSubjectId: string): Promise<Subscription[]>;
  delete(subscriptions: SubscriptionRef[]): Promise<void>;
}
```

| Method | Description |
|--------|-------------|
| `put` | Register a subscription (same key + target overwrites) |
| `match` | Find subscriptions for `(domain, eventType, matchSubjectId)` **plus** wildcard (`"*"`) subscriptions; expired (`ttl`) entries excluded |
| `delete` | Delete the given subscriptions; missing entries are ignored |

```typescript
interface Subscription {
  domain: string;       // tenant
  eventType: string;    // e.g. "product.update"
  matchSubjectId: string;   // source subject id (e.g. "product:456"), "*" = wildcard
  workflowId: string;   // subscribing instance's workflow
  subjectId: string;    // subscribing instance's own subject (e.g. "client:5")
  instanceId: string;   // subscribing instance
  nodeId: string;       // parked node that declared the subscription
  createdAt: number;    // epoch ms
  ttl?: number;         // epoch seconds — orphan-cleanup safety net
}

// Identifying fields only (no createdAt/ttl)
type SubscriptionRef = Omit<Subscription, "createdAt" | "ttl">;
```

Helpers exported alongside the interface:

| Export | Description |
|--------|-------------|
| `SUBSCRIPTION_WILDCARD` | The `"*"` wildcard match subject id |
| `subscriptionKey(sub)` | `` `${domain}#${eventType}#${matchSubjectId}` `` — partition key |
| `subscriptionTarget(sub)` | `` `${workflowId}#${subjectId}#${instanceId}#${nodeId}` `` — sort key |

---

## Built-in Implementations

### InMemoryWorkflowStore

In-memory implementation of WorkflowStore for development and testing.

```typescript
new InMemoryWorkflowStore(workflows?: Array<{ domain: string; workflow: Workflow }>)
```

### InMemoryWorkflowMemory

In-memory implementation of WorkflowMemory for development and testing.

```typescript
new InMemoryWorkflowMemory()
```

### InMemoryWorkflowScheduler

In-memory implementation of WorkflowScheduler using setTimeout.

```typescript
const scheduler = new InMemoryWorkflowScheduler();
const manager = new WorkflowManager({ /* ... */ workflowScheduler: scheduler });
scheduler.setWorkflowManager(manager);
```

Due events are delivered back through `manager.processEvent()`, so
`setWorkflowManager()` must be called before anything is scheduled —
`schedule()` throws `WorkflowManager not set` otherwise.

### InMemorySubscriptionStore

In-memory implementation of SubscriptionStore for development and testing. Also exposes `getAll()` and `clear()` for inspection in tests.

```typescript
new InMemorySubscriptionStore()
```

### AWS Implementations

The `@omega-flow/store-aws` package provides production-ready implementations backed by DynamoDB and EventBridge Scheduler:

| Class | Implements | Backed by |
|-------|-----------|-----------|
| `DynamoDBWorkflowStore` | `WorkflowStore` | DynamoDB |
| `DynamoDBWorkflowMemory` | `WorkflowMemory` | DynamoDB |
| `DynamoDBSubscriptionStore` | `SubscriptionStore` | DynamoDB |
| `SqsFifoWorkflowScheduler` | `WorkflowScheduler` | EventBridge Scheduler → SQS FIFO |

See the [AWS Storage & Scheduler guide](/guide/store-aws) for configuration, table schemas, and IAM setup.

---

## Built-in Node Types

Available from `@omega-flow/engine`:

```typescript
import { defaultNodeModels } from "@omega-flow/engine";
// { Trigger, Action, Condition, Wait, TriggerOrTimeout, Exit }
```

### Trigger

Waits for a specific event type.

| Config | Type | Description |
|--------|------|-------------|
| `data.params.event` | `string` | Event type to listen for |
| `data.params.match` | `{ subjectId?: string }` *(optional)* | Cross-subject wait: subscribe to events from another subject space. `subjectId` is a template (double-curly-brace placeholders) resolved against the instance context at park time; omit for wildcard. See [Event Subscriptions](/guide/event-subscriptions) |

**acceptEvent:** Returns `true` if `event.type === params.event`

**nextNode:** Returns first connected node

**getSubscription:** Built from `params.match` (null without it)

### Action

Pass-through node that accepts all events.

| Config | Type | Description |
|--------|------|-------------|
| `data.action` | `string` | Action identifier |
| `data.params` | `object` | Action parameters |

**acceptEvent:** Always returns `true`

**nextNode:** Returns first connected node

### Condition

Evaluates conditions using the built-in evaluator.

| Config | Type | Description |
|--------|------|-------------|
| `data.conditions` | `Conditions` | Rule groups in the shared `Conditions` format from `@omega-flow/types` |

**acceptEvent:** Always returns `true`, stores result in state

**nextNode:** Returns node from `"true"` or `"false"` handle based on evaluation

### Wait

Pauses workflow for a duration.

| Config | Type | Description |
|--------|------|-------------|
| `data.params.duration` | `number` | Wait duration in milliseconds |

**acceptEvent:** The first event starts the wait and schedules an addressed
`system:timeout` (see [Timeouts are addressed](/guide/engine-execution#timeouts-are-addressed)).
Returns `true` when that timeout arrives past the deadline; any other event
leaves it pending (an overdue timeout is re-scheduled). Without a scheduler,
the first event past the deadline resolves it.

Overridable hooks: `isOwnTimeout(event)`, `resolvesWait(event)` (protected),
`scheduleTimeout(source, time, delayMs)` (protected).

**nextNode:** Returns first connected node

### TriggerOrTimeout

Waits for event or timeout, whichever comes first.

| Config | Type | Description |
|--------|------|-------------|
| `data.params.event` | `string` | Event type to listen for |
| `data.params.duration` | `number` | Timeout duration in milliseconds |
| `data.params.match` | `{ subjectId?: string }` *(optional)* | Cross-subject wait — same contract as on `Trigger`; the subscription's TTL safety net is derived from `duration`. See [Event Subscriptions](/guide/event-subscriptions) |

**acceptEvent:** Returns `true` on a matching event or on its own timeout past the deadline (same rule as `Wait`), recording which one resolved in state

**nextNode:** Returns node from `"trigger"` or `"timeout"` handle based on which path resolved

**getSubscription:** Built from `params.match` (null without it)

### Exit

Terminates the workflow.

**acceptEvent:** Always returns `true`

**nextNode:** Always returns `null`

---

## Enums

### WorkflowStatus

```typescript
enum WorkflowStatus {
  Idle = "idle",
  Waiting = "waiting",
  Processing = "processing",
  Transforming = "transforming",
  Completed = "completed"
}
```

| Value | Description |
|-------|-------------|
| `idle` | Workflow created but not started |
| `waiting` | Running, waiting for events |
| `processing` | Currently handling an event |
| `transforming` | Moving between nodes |
| `completed` | Workflow finished |

---

## Types

See [Types Reference](/api/types) for complete type definitions including:

- `Workflow`
- `WorkflowOptions`
- `WorkflowFrequency`
- `Context`
- `ContextSubscription`
- `NodeState`
- `Event`
- `EventDelivery`
- `Node`
- `Edge`
- `WorkflowHistoryItem`
