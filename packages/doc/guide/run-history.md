# Run History

Every workflow instance keeps a `history` on its `Context`: one item per
transition, with the event that caused it and what the node reported doing.
Hosts use it to show *why* a run went the way it did (e.g. "the condition went
**no**", "the e-mail was **declined**: limit reached").

## History items

```typescript
interface WorkflowHistoryItem {
  time: number;
  type: "started" | "step" | "completed" | "ended" | "outcome";
  fromNodeId?: string | null;
  toNodeId?: string | null;
  reason?: string;        // ended items only
  eventId?: string;       // the event processed when the item was recorded
  eventType?: string;
  outcome?: NodeOutcome;  // what the node at fromNodeId reported
}

interface NodeOutcome {
  branch?: string;        // source handle taken: "true"/"false", "trigger"/"timeout"
  result?: "done" | "failed" | "skipped" | "declined" | string;
  reason?: string;        // e.g. "limit_reached"
  data?: Record<string, unknown>; // small host details
}
```

| `type` | Meaning |
|--------|---------|
| `started` | The start node accepted the trigger event |
| `step` | The instance moved from `fromNodeId` to `toNodeId`; `outcome` describes `fromNodeId` |
| `completed` | The instance ran off the end of the graph at `fromNodeId` |
| `ended` | Ended where it stood (orphaned or by the host), see `reason` |
| `outcome` | The node at `fromNodeId` reported an outcome but the instance **stayed** on it (e.g. a declined action) |

Events a node ignores without reporting anything leave no item, so a parked
node does not fill the history with unrelated traffic.

## What built-in nodes report

| Node | Outcome |
|------|---------|
| `Condition` | `{ branch: "true" }` or `{ branch: "false" }` |
| `TriggerOrTimeout` | `{ branch: "trigger" }` or `{ branch: "timeout" }` |
| `Action` | `{ result: "done" }` when it moves on, unless the node reported another result |

## Reporting an outcome from a custom node

Call `reportOutcome` from `acceptEvent` or `nextNode`. Later calls for the
same event merge into earlier ones. The outcome is not part of the node's
persisted state.

```typescript
class SendEmailAction extends ActionModel {
  async acceptEvent(event: Event) {
    if (await usage.limitReached()) {
      // Stay on the node; the host re-drives it later (createResumeEvent).
      this.reportOutcome({ result: "declined", reason: "limit_reached" });
      return false;
    }
    const sent = await mailer.send(/* ... */);
    if (!sent.ok) {
      this.reportOutcome({ result: "failed", reason: sent.code });
    }
    return true; // moves on; ActionModel adds { result: "done" } if nothing else was reported
  }
}
```

`onStep` and `onInstanceEnded` [lifecycle hooks](./lifecycle-hooks) receive the
same `outcome` in their payloads, so stats can count branches and failures
without reading history later.

## Capping the history

A long-running instance (a loop, or a node that keeps reporting `outcome`
items) would otherwise grow its context without bound, and persistent
backends limit item size (DynamoDB: 400 KB). Set a cap:

```typescript
new WorkflowManager({
  // ...
  maxHistoryItems: 200,
});
```

When the cap is reached the first (`started`) item is kept and the oldest
items after it are dropped. `context.historyDropped` counts the dropped
items. Lifecycle hooks still receive exactly the items each event added.
Without the option the history is not capped.

## Retention of completed instances

`DynamoDBWorkflowMemory` can expire completed contexts with DynamoDB TTL, see
[AWS: retention](./store-aws#retention-of-completed-instances).

## Showing a run

The editor can render a run read-only with the path highlighted; build the
highlight from the history with `pathFromHistory`. See
[Run View](./run-view).
