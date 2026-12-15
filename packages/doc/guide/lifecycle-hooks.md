# Lifecycle Hooks

*Since 0.5.0.*

Lifecycle hooks let the host take part in the life of every workflow instance:
refuse a start (usage limits, a paused tenant), count starts, and keep
statistics per workflow, node and edge. Pass them to the `WorkflowManager` as
`lifecycleHooks`:

```typescript
import { WorkflowManager } from "@omega-flow/engine";

const manager = new WorkflowManager({
  // ...stores, scheduler, nodeModels
  lifecycleHooks: ({ domain }) => ({
    beforeStartInstance: async ({ workflowId }) =>
      (await usage.tryCount(domain, "starts"))
        ? undefined
        : { allow: false, reason: "limit_reached" },
    onInstanceStarted: ({ workflowId, startedAt }) =>
      stats.add(domain, workflowId, day(startedAt), "started"),
    onStep: ({ workflowId, fromNodeId, toNodeId, time }) =>
      stats.add(domain, workflowId, day(time), `${fromNodeId}->${toNodeId}`),
    onInstanceEnded: ({ workflowId, reason, endedAt }) =>
      stats.add(domain, workflowId, day(endedAt), `ended:${reason}`),
  }),
});
```

## Per-event resolution

`lifecycleHooks` is either a `LifecycleHooks` object or a function returning
one, exactly like `nodeServices` and `scopeExtensions`. The function receives
a `NodeServicesContext` (`{ event, domain, subjectId, workflowId }`) and is
called once per workflow an event is routed to, so a long-lived manager that
serves many tenants can close over tenant-scoped clients or a child logger.
`WorkflowManager.endInstance` resolves it with a synthetic
`system:end_instance` event.

## The hooks

| Hook | When | Can change the outcome |
|------|------|------------------------|
| `beforeStartInstance(payload)` | The start node of a **new** instance has accepted the event and the workflow's `frequency` allows a new instance. Nothing past the start node has run, nothing is persisted. | Yes: refuse the start |
| `onInstanceStarted(payload)` | A new instance was created and its context saved | No |
| `onStep(payload)` | An instance moved along an edge (saved) | No |
| `onInstanceEnded(payload)` | An instance ended (saved) | No |

### What fires when

- **New instance**: `beforeStartInstance`, then `onInstanceStarted`, one
  `onStep` per transition and, if the instance also ends while processing the
  same event, `onInstanceEnded`. An instance that ends at once (e.g. a
  condition routes it straight to an Exit) still fires `onInstanceStarted`,
  so a host that counts starts counts it.
- **Resume** (a later event, a timeout, a subscription delivery, an
  instance-addressed [`system:resume`](#re-driving-a-declined-action)):
  `onStep` per transition and `onInstanceEnded` if it ends. Never
  `beforeStartInstance` or `onInstanceStarted`, so resumes and timeouts never
  count as starts.
- **Ended by the host or orphaned** (`endInstance`, `endInstancesOnNode`, an
  instance parked on a deleted node): `onInstanceEnded` only.
- An event the current node does not accept fires nothing.

### Refusing a start

`beforeStartInstance` returns a `StartDecision`:

| Return value | Effect |
|--------------|--------|
| `undefined`, `true`, `{ allow: true }` | The start goes on |
| `false` | Refused, logged with `reason: "start_refused"` |
| `{ allow: false, reason }` | Refused, logged with the hook's `reason` |

A refused start leaves **no context**: the engine logs

```json
{ "event": "instance.skipped", "reason": "limit_reached", "refusedBy": "beforeStartInstance",
  "domain": "...", "subjectId": "...", "workflowId": "...", "eventId": "...", "eventType": "..." }
```

at `info` level and moves on to the next workflow. No node after the start
node runs, so no action is executed and no timeout is scheduled. Because no
context is saved, the next matching event is evaluated again as a new start.

If `beforeStartInstance` **throws**, the error is handled like a node error
(`instance.error`, then `workflow.error`) and nothing is persisted. Throw when
the decision cannot be made (e.g. the usage store is down) and you want the
transport to retry the event.

::: tip Counting starts atomically
Count inside `beforeStartInstance`, with a conditional write that both counts
and enforces the limit (e.g. DynamoDB `ADD starts :1` with
`starts < :limit`). Concurrent starts then race in the store, not in your
code, and exactly the ones under the limit pass.
:::

### Notification hooks

`onInstanceStarted`, `onStep` and `onInstanceEnded` fire **after** the context
is saved, in history order, and each is awaited before the next. A hook that
throws is logged as `hook.failed` (`warn`, with `hook`, the instance ids and
the error) and does not undo or stop anything: the context is already saved.
If saving the context fails, none of them fire.

## Payloads

Every payload carries `domain`, `subjectId`, `workflowId`, `instanceId` and
`event` (the event being processed).

```typescript
interface BeforeStartInstancePayload extends InstanceHookBase {
  workflow: Workflow;     // the definition about to start
  startNodeId: string;    // the start node that accepted the event
}

interface InstanceStartedPayload extends InstanceHookBase {
  startedAt: number;      // context.startedAt (epoch ms)
  startNodeId: string;
}

interface InstanceStepPayload extends InstanceHookBase {
  fromNodeId: string;
  toNodeId: string;
  fromNodeType?: string;  // e.g. "Condition"
  toNodeType?: string;
  edgeId?: string;        // when exactly one edge connects the two nodes
  sourceHandle?: string;  // of that edge, e.g. "true" / "false"
  time: number;           // as recorded in the history
  outcome?: NodeOutcome;  // what fromNodeId reported (see Run History)
}

interface InstanceEndedPayload extends InstanceHookBase {
  reason: "completed" | string; // "completed", "orphaned" or the host's endReason
  lastNodeId: string | null;    // the node the instance was on
  startedAt: number;
  endedAt: number;
  outcome?: NodeOutcome;        // what the last node reported (completed only)
  context: Context;             // the final, saved context
}
```

`onStep` reports the start node's own transition too (`start -> next`), so
"passed this node in a period" can be counted per node from `toNodeId` and per
edge from `edgeId` (or `fromNodeId -> toNodeId`).

## Re-driving a declined action

A node may decline an event and stay where it is: `acceptEvent` returns
`false`, the instance stays parked on the node and is saved as is. For an
action this is the way to freeze an instance, e.g. a send that hits a usage
limit. Once the reason is gone, re-drive the frozen instances with an
**instance-addressed** `system:resume` event:

```typescript
import { createResumeEvent } from "@omega-flow/engine";

for (const ref of await manager.listInstancesOnNode(domain, workflowId, "send-email")) {
  await manager.processEvent(createResumeEvent({ ...ref, nodeId: "send-email" }));
}
```

`createResumeEvent` builds an event of type `RESUME_EVENT_TYPE`
(`"system:resume"`, exported by `@omega-flow/types`) with the instance's
`domain` / `subjectId` and `delivery` addressing. `processEvent` treats it
like a timeout or a subscription delivery:

- only the addressed instance is loaded; nothing is started and no other
  instance sees the event;
- it is dropped (`delivery.dropped`) if the instance is gone, completed,
  orphaned, its workflow is disabled, or it is no longer parked on `nodeId`,
  so re-driving the same instance twice is harmless;
- `result.delivered` says whether the instance moved on.

The engine gives `system:resume` no meaning of its own; the parked node
decides. The built-in nodes ignore it (the built-in `Action` never declines).
A custom action that declines should keep in mind:

- **Which events retry it.** While parked, the node also receives every
  ordinary event routed to its subject's instances of that workflow. Accept
  only `system:resume` there (e.g. after recording `declined: true` in node
  state) if a retry must wait for the host's go-ahead.
- **`event.` in templates.** During the resume, the resolution scope's
  `event` is the resume event, not the event the node declined. Read values
  that must survive a resume from `trigger.` or node state.
