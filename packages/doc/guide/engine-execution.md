# Executing Workflows

This guide explains how to execute workflows using the `@omega-flow/engine` package.

## Overview

The engine provides the runtime execution environment for workflows. It processes events, manages workflow state, and coordinates multiple workflow instances across subjects.

The engine has three main layers:

1. **WorkflowManager** - Orchestrates multiple workflows across domains and subjects
2. **WorkflowModel** - Executes individual workflow instances
3. **NodeModel** - Individual node implementations that process events

## Installation

```bash
pnpm add @omega-flow/engine @omega-flow/types
```

## Quick Start

Here's a minimal example to execute a workflow:

```typescript
import {
  WorkflowManager,
  WorkflowModel,
  InMemoryWorkflowStore,
  InMemoryWorkflowMemory,
  InMemoryWorkflowScheduler,
  defaultNodeModels,
} from "@omega-flow/engine";
import type { Workflow, Event } from "@omega-flow/types";

// 1. Define a workflow
const myWorkflow: Workflow = {
  id: "welcome-flow",
  name: "Welcome Flow",
  flow: {
    nodes: [
      { id: "trigger", type: "Trigger", data: { params: { event: "user.signup" } }, position: { x: 0, y: 0 } },
      { id: "action", type: "Action", data: { action: "sendWelcomeEmail" }, position: { x: 0, y: 100 } },
      { id: "exit", type: "Exit", data: {}, position: { x: 0, y: 200 } },
    ],
    edges: [
      { id: "e1", source: "trigger", target: "action" },
      { id: "e2", source: "action", target: "exit" },
    ],
  },
  options: {
    frequency: { type: "one_time" }
  }
};

// 2. Create the manager
const scheduler = new InMemoryWorkflowScheduler();

const manager = new WorkflowManager({
  workflowStore: new InMemoryWorkflowStore([{ domain: "default", workflow: myWorkflow }]),
  workflowMemory: new InMemoryWorkflowMemory(),
  workflowScheduler: scheduler,
  nodeModels: defaultNodeModels,
  eventExtractor: (event) => ["default", event.data.userId],
});

// The in-memory scheduler delivers due events back through the manager
scheduler.setWorkflowManager(manager);

// 3. Process events
const event: Event = {
  id: "evt-1",
  type: "user.signup",
  time: Date.now(),
  data: { userId: "user-123" }
};

await manager.processEvent(event);
```

## Using WorkflowManager

`WorkflowManager` is the top-level coordinator that handles:

- Routing events to appropriate workflow instances
- Starting new workflow instances based on trigger matching
- Resuming existing workflow instances with new events
- Enforcing frequency rules (one_time, every_rematch, every_match)
- Persisting workflow state via WorkflowMemory

### Configuration

```typescript
interface WorkflowManagerConfig {
  // Storage for workflow definitions
  workflowStore: WorkflowStore;

  // Storage for workflow execution state (contexts)
  workflowMemory: WorkflowMemory;

  // Scheduler for time-based events (Wait nodes)
  workflowScheduler: WorkflowScheduler;

  // Map of node type names to their NodeModel classes
  nodeModels: NodeModelRegistry;

  // Optional storage for cross-subject event subscriptions.
  // Absent -> subscriptions disabled, zero behavior change.
  subscriptionStore?: SubscriptionStore;

  // Fallback routing for events without explicit envelope routing
  eventExtractor?: (event: Event) => [domain: string, subjectId: string];

  // Where the engine writes its lifecycle output. A function resolves a
  // logger per event -> see Logging below.
  logger?: Logger | ((event: Event) => Logger);

  // Extra services merged into every node's `this.services`
  // -> see Custom Nodes / Host-provided services.
  nodeServices?:
    | NodeServicesExtension
    | ((context: NodeServicesContext) => NodeServicesExtension);

  // Host namespaces (e.g. `order`) added to the dynamic value scope
  // -> see Scope Extensions.
  scopeExtensions?:
    | ScopeExtensions
    | ((context: NodeServicesContext) => ScopeExtensions);

  // Instance lifecycle hooks (0.5.0): refuse a start, count starts,
  // collect step / end statistics -> see Lifecycle Hooks.
  lifecycleHooks?:
    | LifecycleHooks
    | ((context: NodeServicesContext) => LifecycleHooks);

  // Cap on the history items kept per instance -> see Run History.
  maxHistoryItems?: number;

  // Cap on the transitions one event may drive one instance through
  // (default 100, 0 = off) -> see Cycles below.
  maxStepsPerEvent?: number;
  isRetryableError?: (error: unknown, info: RetryableErrorInfo) => boolean;
}
```

### Event Routing

Routing resolves in two steps, explicit first:

1. **Envelope routing** — when an event carries top-level `domain` and
   `subjectId`, those are used directly and the extractor is never called.
   Set them at ingest and you don't need an `eventExtractor` at all. The
   engine also sets them on the delivery copies it creates for
   [event subscriptions](/guide/event-subscriptions), which makes those
   copies self-routing.
2. **`eventExtractor`** — the fallback for events that arrive without
   explicit routing (e.g. raw webhooks):

```typescript
// Simple: all events go to same domain, subject from event data
eventExtractor: (event) => ["default", event.data.userId]

// Multi-tenant: domain and subject from event
eventExtractor: (event) => [event.data.tenantId, event.data.userId]

// Different subject types
eventExtractor: (event) => {
  if (event.type.startsWith("order.")) {
    return ["orders", event.data.orderId];
  }
  return ["users", event.data.userId];
}
```

An event with neither envelope routing nor a configured extractor is a
routing error.

### Processing Events

```typescript
const event: Event = {
  id: "unique-event-id",
  type: "user.signup",    // Event type - matched by Trigger nodes
  time: Date.now(),       // Unix timestamp in milliseconds
  data: {                 // Event payload
    userId: "user-123",
    email: "user@example.com"
  }
};

const result = await manager.processEvent(event);
```

`processEvent` is the single entry point for every incoming message:

1. If the event is addressed (`event.delivery` present: a subscription
   delivery copy or a `Wait` / `TriggerOrTimeout` timeout), resume exactly
   the addressed instance — targeted, never starts instances — and return
   `{ delivered, deliveries: [] }`.
2. Otherwise resolve routing, load all workflows for the domain, and for each:
   - Resume all active instances with the event
   - Check if a new instance should start
   - Start new instance if trigger accepts the event
3. When a `subscriptionStore` is configured, match the event against
   registered [event subscriptions](/guide/event-subscriptions) and schedule
   one delivery copy per subscriber through the `workflowScheduler`
   (delay 0). The scheduled deliveries are returned in
   `result.deliveries`.

### Targeted delivery (internal)

The delivery half of the pipeline is a private implementation detail of
`processEvent` — you never call it yourself. Where normal routing offers an
event to *every* workflow in the domain (and may start new instances), a
delivery copy triggers a **targeted resume — it never starts instances**:
the manager loads exactly the addressed context, lets the parked node accept
the event, and persists the result. The delivery is dropped with a log
when the instance is gone, already completed, or no longer parked on the
node recorded in `event.delivery.nodeId`, which makes redelivery idempotent.
`result.delivered` is `false` in those cases, and also when the parked node
did not accept the event (e.g. a stale timeout) or the instance was orphaned
and ended.

See the [Event Subscriptions guide](/guide/event-subscriptions) for the full
event flow and failure modes.

### Timeouts are addressed

`Wait` and `TriggerOrTimeout` schedule a `system:timeout` event
(`TIMEOUT_EVENT_TYPE` in `@omega-flow/types`) for their deadline. Since 0.4.0
it carries the same `delivery` envelope as a subscription delivery copy —
`workflowId`, `instanceId` and the `nodeId` that scheduled it — plus the
instance's `domain` / `subjectId`. When it fires, `processEvent` takes the
targeted path above: only that instance is resumed, and the timeout is dropped
(`delivery.dropped`, e.g. `reason: "node_advanced"`) if the instance has
completed or left the node in the meantime. Other instances of the same
subject — other workflows, or concurrent `every_match` instances — never see
it, and a timeout never starts a workflow.

A pending wait is resolved **by its timeout**, not by whatever event of the
subject arrives after the deadline:

| Event offered to a pending wait | Before the deadline | After the deadline |
| --- | --- | --- |
| Its own addressed `system:timeout` | stays pending (stale timeout of an earlier visit) | resolves the wait (`TriggerOrTimeout`: `timeout` handle) |
| Unaddressed `system:timeout` (scheduled before 0.4.0, or host-authored) | stays pending | resolves the wait, as before |
| Any other event (`TriggerOrTimeout`: one that is not its trigger) | stays pending | stays pending; the timeout is overdue, so the node **re-schedules it** with delay 0 (`wait.timeout.rearmed`, at most once a minute) |

The re-arm covers timeouts that were lost, late, or dropped because the
workflow was disabled when they fired: the next event of the subject brings
the instance back on its own timeout instead of feeding an unrelated event to
the following nodes. Without a scheduler in the node services (e.g. a
`WorkflowModel` driven directly in unit tests without one) there is no timeout to wait for, and the first
event past the deadline still resolves the wait.

**Re-enabling a disabled workflow.** While a workflow is disabled
(`options.enabled === false`) its instances are frozen and timeouts that fire
meanwhile are dropped (`delivery.dropped`, `reason: "workflow_disabled"`).
After enabling it again, call `manager.rearmOverdueWaits(domain, workflowId)`:
every active instance parked on a wait whose deadline has passed gets its
timeout re-scheduled with delay 0 and resumes right away; waits still within
their deadline keep their original timeout. Without the call, such an
instance only resumes on the next event of its subject (re-arm above).

**Upgrading with timeouts already scheduled.** Timeouts scheduled by an
older version carry no `delivery`. They still route the old way — to every
active instance of the subject — and a pending wait past its deadline still
accepts them, so in-flight waits complete normally. They no longer start new
instances. No migration is needed; the last of them drain within the longest
configured wait duration.

## Using WorkflowModel Directly

For simpler use cases or testing, you can use `WorkflowModel` directly:

```typescript
import { WorkflowModel, defaultNodeModels } from "@omega-flow/engine";

// Create and start a workflow
const workflow = new WorkflowModel(myWorkflow, defaultNodeModels);
workflow.start();

// Process an event
await workflow.acceptEvent(event);

// Check status
console.log(workflow.getStatus());        // "waiting", "completed", etc.
console.log(workflow.getCurrentNode());   // Current node position
console.log(workflow.getContext());       // Full execution state
```

### Workflow Status

Workflows progress through these states:

| Status | Description |
|--------|-------------|
| `idle` | Created but not started |
| `waiting` | Running, waiting for events on current node |
| `processing` | Currently handling an event in a node |
| `transforming` | Moving from one node to another |
| `completed` | Workflow finished (reached Exit or null node) |

### Saving and Restoring State

To persist workflow state between events:

```typescript
// After processing, get the context
const savedContext = workflow.getContext();
// Save it to your database...

// Later, restore and continue
const restored = new WorkflowModel(myWorkflow, defaultNodeModels);
restored.setContext(savedContext);
restored.start();

// Process the next event
await restored.acceptEvent(nextEvent);
```

## Storage Interfaces

The engine uses four interfaces for pluggable storage:

### WorkflowStore

Provides workflow definitions:

```typescript
interface WorkflowStore {
  getWorkflow(domain: string, workflowId: string): Promise<Workflow | null>;
  getAllWorkflows(domain: string): Promise<Workflow[]>;
}
```

### WorkflowMemory

Persists execution state:

```typescript
interface WorkflowMemory {
  getContexts(domain: string, workflowId: string, subjectId: string): Promise<Context[]>;
  saveContext(domain: string, workflowId: string, subjectId: string, context: Context): Promise<void>;
  deleteContext(domain: string, workflowId: string, subjectId: string, instanceId: string): Promise<void>;
  // Optional: used by listInstancesOnNode / endInstancesOnNode
  // (the manager falls back to getAllContexts when a memory lacks it)
  findContexts?(domain: string, query: ContextQuery): Promise<Array<Context & { subjectId: string }>>;
  // Optional (0.5.0): one page + cursor, used by WorkflowManager.findInstances
  findContextsPage?(domain: string, query: ContextQuery): Promise<ContextPage>;
  // Optional: active contexts of a workflow per node, used by
  // countActiveInstancesByNode (falls back to counting findContexts)
  countActiveContexts?(domain: string, workflowId: string): Promise<Record<string, number>>;
}

interface ContextQuery {
  workflowId?: string;
  subjectId?: string;                            // 0.5.0
  currentNodeId?: string;
  isCompleted?: boolean;
  startedAt?: { from?: number; to?: number };    // 0.5.0, from incl., to excl.
  order?: "asc" | "desc";                        // 0.5.0, by startedAt
  limit?: number;                                // 0.5.0
  cursor?: string;                               // 0.5.0, opaque
}
```

`findContexts` is not on the event path, so a backend may implement it with a
secondary index or a filtered scan; `matchesContextQuery(context, query)` and
`pageContexts(contexts, query)` are exported for in-process filtering and
paging. See [Instance Queries](/guide/instance-queries).

### WorkflowScheduler

Schedules future events:

```typescript
interface WorkflowScheduler {
  // Deliver `event` back to manager.processEvent() after `delayMs`;
  // resolves to an id that can be passed to cancel()
  schedule(event: Event, delayMs: number): Promise<string>;
  cancel(scheduleId: string): Promise<boolean>;
}
```

### SubscriptionStore (optional)

Stores cross-subject event subscriptions (see
[Event Subscriptions](/guide/event-subscriptions)):

```typescript
interface SubscriptionStore {
  put(subscription: Subscription): Promise<void>;
  match(domain: string, eventType: string, matchSubjectId: string): Promise<Subscription[]>;
  delete(subscriptions: SubscriptionRef[]): Promise<void>;
}
```

### Built-in Implementations

The engine includes in-memory implementations for development and testing:

- `InMemoryWorkflowStore` - Stores workflows in memory
- `InMemoryWorkflowMemory` - Stores contexts in memory
- `InMemoryWorkflowScheduler` - Basic `setTimeout` scheduler (call `scheduler.setWorkflowManager(manager)` before use)
- `InMemorySubscriptionStore` - Stores event subscriptions in memory

For production, implement these interfaces with your preferred storage (database, Redis, etc.).

## Event Processing Flow

Understanding how events flow through the system:

```
Event arrives
    │
    ▼
WorkflowManager.processEvent(event)
    │
    ├── Delivery copy (event.delivery)? → targeted resume of that
    │   one instance (deliverEvent), done
    │
    ├── Resolve routing: event.domain/subjectId, else eventExtractor
    │
    ├── For each workflow in domain:
    │   │
    │   ├── Resume active instances with event
    │   │   └── WorkflowModel.acceptEvent(event)
    │   │
    │   └── Try to start new instance
    │       └── WorkflowModel.acceptEvent(event)
    │
    ├── Save updated contexts to WorkflowMemory
    │
    └── Match subscriptions → schedule delivery copies
        via workflowScheduler (when subscriptionStore is set)
```

### Inside WorkflowModel.acceptEvent

```
acceptEvent(event)
    │
    ├── Current node's acceptEvent(event) called
    │   │
    │   ├── Returns false → Stay on node, workflow remains "waiting"
    │   │
    │   └── Returns true → Event accepted
    │       │
    │       ├── Call node's nextNode(event)
    │       │
    │       ├── Move to next node (or complete if null)
    │       │
    │       └── Recursively call acceptEvent on new node
    │           (continues until false or completed)
```

### Cycles

Edges may lead back to an earlier node, so a run can loop
(`start -> cond --false--> wait (1 min) -> cond`). Two rules keep one event
from running an instance round such a cycle forever:

1. **A node's state is reset when the run enters it again.** Every move onto
   a node calls `NodeModel.enter(event)`, which clears the node's state by
   default. A re-entered `Wait` therefore starts a new wait (and schedules a
   new timeout) instead of resolving at once on the previous visit's
   `waitStartsAt`; `TriggerOrTimeout` likewise. A node that stays pending
   keeps its state between events (a declined action re-driven later is not
   re-entered). Custom nodes can keep part of their state across visits by
   overriding `enter` — see
   [Custom Nodes (Engine)](./engine-custom-nodes#state-on-re-entry-cycles).
2. **A per-event step cap ends a run that still loops.** Some cycles never
   park, whatever the state: a `Trigger` on the very event type being
   processed, or a `Condition` ↔ `Action` loop with no waiting node. After
   `maxStepsPerEvent` transitions (default `100`) for one event the instance
   is ended where it stands: `isCompleted: true`, `endReason: "step_limit"`,
   an `ended` history item, `onInstanceEnded` with `reason: "step_limit"`,
   and an `instance.step_limit` error in the log. `processEvent` returns
   normally, so a queue consumer acknowledges the message instead of
   redelivering it into the same loop. Set `maxStepsPerEvent: 0` to turn the
   guard off.

The cap counts transitions per event and per instance, not over the life of
the instance: a loop that parks on a `Wait` each lap can run indefinitely,
a few steps per timeout. Nodes run before the cap is reached have run, so
actions in a never-parking cycle execute up to about half the cap times —
lower it if a run's actions are costly. `WorkflowModel` takes the same
option (`new WorkflowModel(def, models, services, { maxStepsPerEvent })`).

## Workflow Frequency

Control how often subjects can enter workflows:

### One Time

```typescript
options: {
  frequency: { type: "one_time" }
}
```

Subject enters only once, ever. Ideal for:
- Welcome emails
- Account activation flows
- One-time onboarding

### Every Rematch

```typescript
options: {
  frequency: {
    type: "every_rematch",
    interval: 86400  // Seconds (24 hours)
  }
}
```

Subject can re-enter when:
- No active instance exists
- Interval has passed since last instance started

Ideal for:
- Re-engagement campaigns
- Periodic notifications
- Recurring workflows

### Every Match

```typescript
options: {
  frequency: {
    type: "every_match",
    interval: 60  // Optional, seconds
  }
}
```

A new instance starts for every event the start node accepts, concurrently
with active instances. For each workflow the Manager first resumes the active
instances with the event, then offers it to the start node — so one event can
both move instance A and start instance B. The optional `interval` is counted
from the most recent start of any instance.

Ideal for:
- Per-order or per-ticket flows where one Subject has several in flight

## Context Structure

The `Context` object contains all execution state:

```typescript
interface Context {
  workflowId: string;           // ID of the workflow
  instanceId: string;           // Unique instance identifier
  currentNodeId: string | null; // Current node position
  nodeState: NodeState;         // State data for each node
  history: WorkflowHistoryItem[]; // Execution log
  isCompleted?: boolean;        // Completion flag
  startedAt: number;            // Start timestamp (ms)
  triggerEvent?: Event;         // Event that started the instance
  subscriptions?: ContextSubscription[]; // Managed by the WorkflowManager
  endReason?: string;           // Set when the instance was ended early
  version?: number;             // Optimistic lock, managed by the memory backend
}
```

### Execution History

The `history` array tracks all state transitions:

```typescript
interface WorkflowHistoryItem {
  time: number;                 // Timestamp (ms)
  type: "started" | "step" | "completed" | "ended" | "outcome";
  fromNodeId?: string | null;
  toNodeId?: string | null;
  reason?: string;              // Why the instance was ended (`ended` only)
  eventId?: string;             // Event processed when the item was recorded
  eventType?: string;
  outcome?: NodeOutcome;        // What the node at fromNodeId reported
}
```

Nodes report outcomes (condition branch, action result, trigger vs timeout)
with `reportOutcome`; the history can be capped with `maxHistoryItems`. See
[Run History](./run-history).

## Orphaned instances and ending instances

An instance parks on a node; if that node is later deleted from the workflow,
the instance has nowhere to resume. When such an instance is offered an event
(normal routing, a subscription delivery or its timeout), the manager **ends
it** instead of failing: the context is marked completed where it stands with
`endReason: "orphaned"` and an `ended` history item, its subscriptions are
removed, and `instance.orphaned` is logged (warn). The context is kept, so
`one_time` and interval rules still count it.

To handle this before it happens — e.g. warn an editor user that instances
wait on the node they are deleting — the host lists and ends them explicitly:

```typescript
const waiting = await manager.listInstancesOnNode(domain, workflowId, nodeId);
// "3 instances wait in this node" -> user confirms "delete and end them"
await manager.endInstancesOnNode(domain, workflowId, nodeId, {
  reason: "node_deleted",
});
// then save the workflow without the node
```

Ended instances run nothing further: no node downstream of the parked one is
executed. Both calls use `WorkflowMemory.findContexts` (the in-memory and
DynamoDB memories implement it); a memory without it falls back to
`getAllContexts` when present, otherwise the call throws.

## Logging

The engine writes lifecycle output through a small `Logger` interface:

```typescript
interface Logger {
  debug(event: string, meta?: Record<string, unknown>): void;
  info(event: string, meta?: Record<string, unknown>): void;
  warn(event: string, meta?: Record<string, unknown>): void;
  error(event: string, meta?: Record<string, unknown>): void;
}
```

The first argument is a short, stable event name — not prose — so hosts can
filter and aggregate on it:

| Event | Level | Emitted when |
| --- | --- | --- |
| `instance.started` | info | The start node fired and an instance was created |
| `instance.step` | info | The instance moved from one node to the next |
| `instance.completed` | info | The instance reached the end of the graph |
| `instance.skipped` | debug / info | The workflow is disabled, or frequency blocked a new instance (debug); `beforeStartInstance` refused the start, or the instance already handled this very event (`already_processed`) (info) |
| `instance.orphaned` | warn | An instance was offered an event while parked on a deleted node; it is ended |
| `instance.ended` | info | An instance was ended where it stood (`meta.reason`: `orphaned` or the host's reason) |
| `instance.step_limit` | error | One event drove an instance through `maxStepsPerEvent` transitions (a cycle that never parks); it is ended with `endReason: "step_limit"` |
| `instance.rearm_failed` | warn | `rearmOverdueWaits` could not re-schedule one instance's timers |
| `instance.end_failed` | warn | `endInstancesOnNode` / `endInstance` could not save an ended context |
| `instance.error` | error | A node threw while starting, resuming or on delivery |
| `workflow.error` | error | One workflow failed; the manager continued with the others. `meta.retryable` says whether `processEvent` rejects for it afterwards |
| `subscription.registered` | info | An instance parked on a node that declared a subscription |
| `subscription.removed` | info | The instance advanced and the subscription was dropped |
| `subscription.cleanup_failed` | warn | Removing the subscriptions of an instance that ended or moved on failed (they expire by TTL) |
| `subscription.matched` | info | An event matched a subscription and a delivery was scheduled |
| `subscription.unresolved` | warn | A `match.subjectId` template could not be resolved |
| `delivery.delivered` | info | A delivery copy reached its target instance |
| `delivery.dropped` | warn | A delivery or addressed timeout was discarded (see `meta.reason`) |
| `wait.timeout.rearmed` | info | A pending wait found its timeout overdue and re-scheduled it |

Every line carries the correlation ids it has available: `domain`, `subjectId`,
`workflowId`, `instanceId`, plus `eventId` / `eventType` and `nodeId` where
known. The trigger event payload is deliberately never included.

### Configuring a logger

```typescript
const manager = new WorkflowManager({
  // ...
  logger: {
    debug: (event, meta) => log.debug({ evt: event, ...meta }),
    info: (event, meta) => log.info({ evt: event, ...meta }),
    warn: (event, meta) => log.warn({ evt: event, ...meta }),
    error: (event, meta) => log.error({ evt: event, ...meta }),
  },
});
```

A long-lived manager serving many tenants usually wants the correlation fields
attached before the engine logs anything. Pass a function and return a child
logger per event:

```typescript
const manager = new WorkflowManager({
  // ...
  logger: (event) =>
    baseLogger.child({ shop: event.data.storeId, traceId: event.id }),
});
```

::: tip
Without a `logger`, the engine uses `defaultLogger`: silent at debug and info
level, warnings and errors on the console. That matches how the engine behaved
before loggers were configurable, so adding one is purely additive.
:::

## Error Handling

One workflow's error does not stop the others: it is logged as
`workflow.error` and processing goes on. What happens next depends on whether
delivering the event again can help:

| The error comes from | `processEvent` |
| --- | --- |
| Reading or saving a context, registering a subscription, scheduling a timeout, a throwing `beforeStartInstance` | Rejects with `ProcessEventError`, after the other workflows were handled |
| A node, a condition, an invalid workflow definition | Resolves; it would fail the same way again |
| Any error with a boolean `retryable` property | As the property says |

Reading the workflow definitions and scheduling subscription deliveries are
not tied to one workflow; their errors reject with the original error. So do
the errors of events addressed to one instance (timeouts, subscription
deliveries, resumes).

```typescript
import { ProcessEventError } from "@omega-flow/engine";

try {
  await manager.processEvent(event);
} catch (error) {
  if (error instanceof ProcessEventError) {
    // error.failures: [{ workflowId, error }]
  }
  throw error; // let the transport deliver the event again
}
```

With a queue, let the error fail the message. Give the queue a dead-letter
queue, so that an event that never succeeds does not block it forever.

### Redelivering an event

Hand the event to `processEvent` again with the same `id` and `time`:

- an instance that already handled it is skipped (`instance.skipped`,
  `already_processed`), and its lifecycle hooks do not fire again;
- it does not start a second instance, whatever the frequency rule;
- a workflow that failed handles it from where its last saved context stands;
- an instance whose node threw a `RetryableError` goes on from that node
  (since 0.12.0), see [Choosing what is retried](#choosing-what-is-retried).

This relies on three things in the context: `instanceId` is derived from the
domain, workflow, subject and event, `lastEvent` names the last event the
instance was given, and `pendingEvent` the one it is part way through.

What it does **not** cover:

- **Actions of the failed attempt run again.** When an action ran and saving
  the context then failed, nothing records that it ran. Make side effects
  idempotent: `services.instance.instanceId` together with the node id is the
  same on every attempt. In a graph with cycles, add a visit counter.
- **Only the last event is remembered.** Process the events of a subject in
  order, and do not re-drive an old event past newer ones.
- **Notification hooks may be missed** when the process dies between saving
  the context and calling them.

### Choosing what is retried

Throw `RetryableError` from a node to ask for a redelivery, e.g. when a
service it calls is throttled:

```typescript
import { RetryableError } from "@omega-flow/engine";

throw new RetryableError("Mail service throttled", { cause: error });
```

Since 0.12.0 the manager then saves the instance parked on that node, with
`context.pendingEvent` set, and logs `instance.pending_retry`. When the event
comes back, the instance goes on from there: the nodes before it do not run
again, and this holds for timeouts and subscription deliveries too. Up to
0.11 nothing of the attempt was saved and every node ran again.

- The node itself runs again from `acceptEvent`. The state it set before
  throwing is saved, so it can note there that a side effect was attempted
  and check for it on the next run.
- A lazy [scope extension](/guide/scope-extensions) can throw it as well; the
  error reaches the node that asked for the namespace.
- Hold back later events of the subject until the retried one succeeds, e.g.
  with a FIFO queue grouped by subject. A parked node is given any event that
  reaches the instance.
- Give up in the node when the event is too old, by not throwing any more.
  An event the transport drops leaves the instance parked on the node.
- If saving the progress fails (`instance.progress_not_saved`), the redelivery
  repeats the whole attempt.

`isRetryableError` overrules the engine's decision. To only log errors, as
before 0.11.0 (a failed workflow then misses the event for good):

```typescript
const manager = new WorkflowManager({
  // ...
  isRetryableError: () => false,
});
```

### Direct use of WorkflowModel

```typescript
try {
  await workflow.acceptEvent(event);
} catch (error) {
  console.error("Workflow error:", error);
  // Handle error (retry, alert, etc.)
}
```

::: warning A node that throws loses the run's progress
When `acceptEvent` throws, the manager logs `instance.error` and re-throws
before the context is persisted — so every step the instance took during that
run is discarded, not just the failing one.

Nodes that call out to the outside world should therefore handle their own
failures (retry, then record the outcome in node state and continue, or route
to an error branch) rather than letting the error escape.
:::

## Testing Workflows

Use the built-in in-memory implementations for testing:

```typescript
import { describe, it, expect, beforeEach } from "vitest";
import { WorkflowModel, defaultNodeModels } from "@omega-flow/engine";

describe("My Workflow", () => {
  let workflow: WorkflowModel;

  beforeEach(() => {
    workflow = new WorkflowModel(myWorkflow, defaultNodeModels);
    workflow.start();
  });

  it("should trigger on user.signup event", async () => {
    const event = {
      id: "1",
      type: "user.signup",
      time: Date.now(),
      data: { userId: "user-1" }
    };

    await workflow.acceptEvent(event);

    expect(workflow.getStatus()).toBe("completed");
    expect(workflow.getContext().history).toHaveLength(4);
  });

  it("should not trigger on wrong event type", async () => {
    const event = {
      id: "1",
      type: "wrong.event",
      time: Date.now(),
      data: {}
    };

    await workflow.acceptEvent(event);

    expect(workflow.getStatus()).toBe("waiting");
    expect(workflow.getCurrentNode()?.getId()).toBe("trigger");
  });
});
```

## Next Steps

- Learn to [create custom nodes for the engine](/guide/engine-custom-nodes)
- Understand [core concepts](/guide/core-concepts) in depth
- Set up the [visual workflow editor](/guide/editor-setup)
