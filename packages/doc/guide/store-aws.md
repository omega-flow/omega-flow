# AWS Storage & Scheduler

The `@omega-flow/store-aws` package provides production-ready AWS implementations of the engine's pluggable interfaces:

| Class | Implements | Backed by |
|-------|-----------|-----------|
| `DynamoDBWorkflowStore` | `WorkflowStore` | DynamoDB |
| `DynamoDBWorkflowMemory` | `WorkflowMemory` | DynamoDB |
| `DynamoDBSubscriptionStore` | `SubscriptionStore` | DynamoDB |
| `SqsFifoWorkflowScheduler` | `WorkflowScheduler` | EventBridge Scheduler → SQS FIFO |

These are drop-in replacements for the `InMemory*` implementations used in development.

## Suggested Choice

Why DynamoDB and SQS FIFO + EventBridge Scheduler, and not a relational database and a job runner? Because the engine's own model maps onto these services almost one-to-one:

- **DynamoDB** — every access the engine makes on the event path is an exact-key read or write: definitions by `(domain, workflowId)`, contexts by `(contextKey, instanceId)`, subscriptions by their composite match key. There are no joins and no scans (the only exception is the admin-side `findContexts`, which reads a domain's partition of the GSI — see below) — so a key-value store gives single-digit-millisecond access with nothing wasted. Partition keys give free per-tenant isolation, conditional writes power the optimistic-locking guard on context saves, DynamoDB TTL garbage-collects orphaned subscriptions, and on-demand billing means an idle workflow system costs nothing.
- **SQS FIFO** — the engine's concurrency model is *one writer per subject*: all events for a subject must be processed in order, one at a time, while different subjects proceed in parallel. That is precisely what a FIFO queue's `MessageGroupId` provides (group = `${domain}#${subjectId}`) — ordering and serialization per subject without locks. With a Lambda event source you also get batching, retries, DLQ routing, and partial-batch failure handling for free, and a poison message blocks only its own group.
- **EventBridge Scheduler** — `Wait` nodes and timeouts need one-time timers at arbitrary future moments, potentially millions of them. EventBridge Scheduler holds them without any polling infrastructure, self-deletes each schedule after it fires, and delivers straight into the same FIFO queue with the same message group — so a timer wake-up stays serialized behind the subject's live events instead of racing them.

All three are serverless and pay-per-use, so the whole runtime scales to zero with your traffic. That said, nothing in the engine requires AWS — `WorkflowStore`, `WorkflowMemory`, `WorkflowScheduler`, and `SubscriptionStore` are plain interfaces, and any backend with exact-key lookups, per-key serialized delivery, and delayed messages can implement them.

## Installation

```bash
pnpm add @omega-flow/store-aws @omega-flow/engine @omega-flow/types
```

The package depends on the AWS SDK v3 clients — they are included as regular dependencies.

## Quick Start

```typescript
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { SchedulerClient } from "@aws-sdk/client-scheduler";
import { WorkflowManager, defaultNodeModels } from "@omega-flow/engine";
import {
  DynamoDBWorkflowStore,
  DynamoDBWorkflowMemory,
  SqsFifoWorkflowScheduler,
} from "@omega-flow/store-aws";

const ddb = new DynamoDBClient({ region: "eu-west-1" });

const manager = new WorkflowManager({
  workflowStore: new DynamoDBWorkflowStore({
    client: ddb,
    tableName: "omega-workflows",
  }),
  workflowMemory: new DynamoDBWorkflowMemory({
    client: ddb,
    tableName: "omega-contexts",
  }),
  workflowScheduler: new SqsFifoWorkflowScheduler({
    client: new SchedulerClient({ region: "eu-west-1" }),
    queueArn: "arn:aws:sqs:eu-west-1:123456789012:omega-events.fifo",
    roleArn: "arn:aws:iam::123456789012:role/OmegaSchedulerRole",
    // Must mirror the producer's MessageGroupId and the eventExtractor below.
    messageGroupIdExtractor: (event) => `default#${event.data.userId}`,
  }),
  nodeModels: defaultNodeModels,
  eventExtractor: (event) => ["default", event.data.userId],
});
```

## Required DynamoDB Tables

You need to create **two DynamoDB tables** in your AWS account — one for workflow definitions and one for execution contexts (plus an optional third one for [event subscriptions](/guide/event-subscriptions)). All use on-demand billing and a composite primary key (partition key + sort key). The exact table names are up to you — pass them via the `tableName` config option.

### Workflows Table

Stores workflow definitions. Each domain (tenant) can have many workflows.

| Attribute | Type | Key |
|-----------|------|-----|
| `domain` | String (S) | Partition key |
| `workflowId` | String (S) | Sort key |

### Contexts Table

Stores workflow execution state. Each context key (domain + workflow + subject combination) can have multiple instances.

| Attribute | Type | Key |
|-----------|------|-----|
| `contextKey` | String (S) | Partition key |
| `instanceId` | String (S) | Sort key |
| `domain` | String (S) | GSI partition key |
| `subjectId` | String (S) | GSI sort key |

The contexts table requires one **Global Secondary Index**:

| Index name | Partition key | Sort key | Projection |
|------------|--------------|----------|------------|
| `domain-subjectId-index` | `domain` (S) | `subjectId` (S) | ALL |

This GSI enables listing all contexts for a domain (`getAllContexts`, `findContexts`) and for a specific subject (`getAllContextsForSubject`).

A second, **optional** GSI makes [instance queries](/guide/instance-queries) of one workflow cheap and paginated (since 0.5.0, see [Workflow index](#workflow-index-domainworkflow)):

| Index name | Partition key | Sort key | Projection |
|------------|--------------|----------|------------|
| `domainWorkflow-startedAt-index` (any name, passed as `workflowIndexName`) | `domainWorkflow` (S) | `startedAt` (N) | ALL |

A third, **optional** sparse GSI holds only active instances, so queries for a workflow's active instances and per-node counts do not read its completed ones (since 0.7.0, see [Active-instances index](#active-instances-index-activeworkflow)):

| Index name | Partition key | Sort key | Projection |
|------------|--------------|----------|------------|
| `activeWorkflow-startedAt-index` (any name, passed as `activeIndexName`) | `activeWorkflow` (S) | `startedAt` (N) | INCLUDE `subjectId`, `currentNodeId` |

### Subscriptions Table (optional)

Stores cross-subject [event subscriptions](/guide/event-subscriptions). Only needed when you enable the feature by passing a `subscriptionStore` to the `WorkflowManager`.

| Attribute | Type | Key |
|-----------|------|-----|
| `subscriptionKey` | String (S) | Partition key |
| `target` | String (S) | Sort key |

Enable **DynamoDB TTL** on the `ttl` attribute — it garbage-collects orphaned subscriptions (crash between registration and context save). No GSI is needed: cleanup by instance uses the subscription keys recorded on the `Context`.

::: tip
All tables use PAY_PER_REQUEST billing mode — you only pay for what you use. The GSI index name is configurable via the `gsiName` config option (defaults to `domain-subjectId-index`).
:::

## DynamoDBWorkflowStore

Stores workflow definitions in DynamoDB.

### Config

```typescript
interface DynamoDBWorkflowStoreConfig {
  client: DynamoDBClient;
  tableName: string;
}
```

### Table Schema

| Attribute | Key | Description |
|-----------|-----|-------------|
| `domain` | Partition key (S) | Tenant identifier — e.g. an organization ID, company ID, or a fixed string like `"default"` for single-tenant setups. Maps to the `domain` parameter used throughout the engine. |
| `workflowId` | Sort key (S) | Workflow ID |
| `data` | — | Full `Workflow` JSON |
| `createdAt` | — | Epoch ms, set on first write |
| `updatedAt` | — | Epoch ms, updated on every write |

### Methods

In addition to the `WorkflowStore` interface methods (`getWorkflow`, `getAllWorkflows`), the DynamoDB store also supports:

| Method | Description |
|--------|-------------|
| `setWorkflow(domain, workflow)` | Create or update a workflow definition |
| `createWorkflow(domain, workflowData)` | Create a new workflow with an auto-generated ID. Throws `WorkflowAlreadyExistsError` on collision. |
| `deleteWorkflow(domain, workflowId)` | Delete a workflow. Returns `true` if it existed. |

## DynamoDBWorkflowMemory

Stores workflow execution contexts (per-subject state) in DynamoDB.

### Config

```typescript
interface DynamoDBWorkflowMemoryConfig {
  client: DynamoDBClient;
  tableName: string;
  gsiName?: string;  // default: "domain-subjectId-index"
  workflowIndexName?: string; // optional domainWorkflow/startedAt GSI (0.5.0)
  activeIndexName?: string;   // optional sparse activeWorkflow/startedAt GSI (0.7.0)
  completedTtlSeconds?: number; // expire completed contexts via DynamoDB TTL
  ttlAttributeName?: string;    // default: "expiresAt"
}
```

| Property | Required | Description |
|----------|----------|-------------|
| `client` | Yes | DynamoDB SDK client |
| `tableName` | Yes | Name of the contexts table |
| `gsiName` | No | Name of the `domain`/`subjectId` GSI (default: `"domain-subjectId-index"`) |
| `workflowIndexName` | No | Name of the optional `domainWorkflow`/`startedAt` GSI. Set it only once the index exists and is backfilled; without it, workflow queries fall back to reading the domain partition |
| `activeIndexName` | No | Name of the optional sparse `activeWorkflow`/`startedAt` GSI of active instances. Set it only once the index exists and is backfilled; without it, active-instance queries use the workflow GSI (or the domain partition) and filter out completed contexts |
| `completedTtlSeconds` | No | Retention of completed instances; see [Retention](#retention-of-completed-instances) |
| `ttlAttributeName` | No | TTL attribute written for completed contexts (default: `"expiresAt"`) |

### Retention of completed instances

With `completedTtlSeconds` set, every save of a completed context
(`isCompleted: true`) writes the TTL attribute (`expiresAt` by default) as
epoch **seconds** `now + completedTtlSeconds`. Active contexts never get it.
Enable TTL on the contexts table for that attribute:

```bash
aws dynamodb update-time-to-live --table-name <contexts-table> \
  --time-to-live-specification "Enabled=true, AttributeName=expiresAt"
```

```typescript
new DynamoDBWorkflowMemory({
  client,
  tableName: "workflow-contexts",
  completedTtlSeconds: 180 * 24 * 3600, // keep completed runs for 180 days
});
```

Notes:

- DynamoDB deletes expired items in the background, usually within a few
  days of expiry; reads may still return them until then.
- Contexts completed before the option was set have no TTL attribute and are
  kept until saved again or backfilled (set the attribute from `updatedAt`).
- A removed context no longer counts for `one_time` / `every_rematch`
  frequency rules, so a `one_time` workflow may start again for that subject
  after the retention period.

### Table Schema

| Attribute | Key | Description |
|-----------|-----|-------------|
| `contextKey` | Partition key (S) | Composite key: `{domain}#{workflowId}#{subjectId}` |
| `instanceId` | Sort key (S) | Workflow instance ID |
| `domain` | GSI partition key (S) | Tenant identifier (denormalised from contextKey for GSI queries) |
| `subjectId` | GSI sort key (S) | Subject identifier (denormalised from contextKey for GSI queries) |
| `data` | — | Full `Context` JSON |
| `isCompleted` | — | Mirrored from Context for filtering |
| `startedAt` | Workflow GSI sort key (N) | Mirrored from Context for sorting |
| `domainWorkflow` | Workflow GSI partition key (S) | `{domain}#{workflowId}`, written on every save since 0.5.0 |
| `activeWorkflow` | Active GSI partition key (S) | `{domain}#{workflowId}`, written only while the context is active, since 0.7.0 |
| `currentNodeId` | — | Mirrored from Context only while the context is active (projected into the active GSI), since 0.7.0 |
| `updatedAt` | — | Epoch ms, updated on every save |
| `saveId` | — | Unique per save; tells a repeated write from a conflicting one |
| `version` | — | Optimistic-lock counter; the save is a conditional write on it (also mirrored into `data.version`) |

The composite partition key groups all instances of a workflow for a given subject together, making `getContexts` a single partition query. The `domain` and `subjectId` attributes are written alongside every item to power the GSI.

::: warning
Domain, workflow ID, and subject ID must not contain the `#` character, as it is used as the delimiter in the partition key.
:::

### Methods

The store implements the full `WorkflowMemory` interface (`getContexts`, `saveContext`, `deleteContext`) plus:

| Method | Description |
|--------|-------------|
| `getContext(domain, workflowId, subjectId, instanceId)` | Fetch a single context by instance ID. |
| `getAllContextsForSubject(domain, subjectId)` | List all contexts for a subject across all workflows. Uses the GSI. |
| `getAllContexts(domain)` | List all contexts in a domain across all subjects. Returns contexts annotated with `subjectId`. Uses the GSI. |
| `findContexts(domain, query)` | `WorkflowMemory.findContexts`: contexts of a domain matching a [`ContextQuery`](/guide/instance-queries#contextquery), annotated with `subjectId` (one page when `limit` is given). See [Instance queries](#instance-queries). |
| `findContextsPage(domain, query)` | The same as one page plus `nextCursor`. Used by `WorkflowManager.findInstances`. |
| `countActiveContexts(domain, workflowId)` | `WorkflowMemory.countActiveContexts`: active contexts of a workflow per `currentNodeId`. Reads only the active GSI's small items when `activeIndexName` is set, otherwise counts the result of `findContexts`. Used by `WorkflowManager.countActiveInstancesByNode`. |

### Transient failures

DynamoDB answers a small share of requests with a 5xx error or throttles them.
The SDK client retries those itself; what still fails makes `processEvent`
reject, and the event has to come back from the queue (see
[Error Handling](/guide/engine-execution#error-handling)). You own the client,
so you decide how long it tries. The default is a handful of attempts within
well under a second; for a queue consumer give it more, within the consumer's
own timeout:

```typescript
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";

const client = new DynamoDBClient({
  maxAttempts: 6,
  requestHandler: {
    connectionTimeout: 1000,
    requestTimeout: 2000,
    throwOnRequestTimeout: true, // otherwise a slow request is only logged
  },
});
```

- A write that succeeded but whose response was lost is recognised when the
  SDK repeats it (each save stores a unique `saveId`).
- A `ValidationException` on a save, e.g. a context over 400 KB, is marked
  `retryable: false`: it is logged as `workflow.error` and the event is not
  retried. `maxHistoryItems` keeps contexts small.
- `OptimisticLockError` is retried: the redelivery reads the current context.

### Instance queries

How `findContexts` / `findContextsPage` read, by query:

| Query has | Reads | Cost |
|-----------|-------|------|
| `workflowId` + `subjectId` | Base table partition `{domain}#{workflowId}#{subjectId}` | One small partition |
| `workflowId` + `isCompleted: false`, with `activeIndexName` set | Active GSI: key condition on `activeWorkflow` and the `startedAt` range, `currentNodeId` filtered on the index items, native paging as below; then BatchGetItem (100 keys per call) for the page's full contexts | Proportional to the active instances on the page; completed contexts are never read |
| `workflowId`, with `workflowIndexName` set | Workflow GSI: key condition on `domainWorkflow` and the `startedAt` range (a closed range is `BETWEEN from AND to - 1`: `startedAt` is a key, so it cannot be filtered), filter for `isCompleted` / `currentNodeId`, `ScanIndexForward` from `order`; stops reading once the page is full and continues from the cursor (`ExclusiveStartKey`) | Proportional to the page (plus items skipped by filters) |
| `subjectId` | `domain-subjectId-index`, key condition on the subject | One subject's contexts |
| anything else (incl. `workflowId` without the workflow GSI) | The whole domain partition of `domain-subjectId-index`, narrowed by a filter expression (`contextKey` prefix, `isCompleted`, `data.currentNodeId`, `startedAt`) | The whole domain: fine for admin actions, not for a paginated list of a large tenant |

Except for the two GSIs, matches are sorted and paged in process. Cursors
are opaque and tied to the mode that issued them.

### Workflow index (`domainWorkflow`)

*Since 0.5.0.* Every save writes `domainWorkflow = "{domain}#{workflowId}"`
next to the existing `startedAt` (Number). A GSI on these two attributes lists
one workflow's instances in start order without reading the rest of the
domain. It is optional: until `workflowIndexName` is configured, nothing reads
it.

**Definition**

```yaml
# CloudFormation, in the contexts table
AttributeDefinitions:
  - { AttributeName: domainWorkflow, AttributeType: S }
  - { AttributeName: startedAt, AttributeType: N }
GlobalSecondaryIndexes:
  - IndexName: domainWorkflow-startedAt-index
    KeySchema:
      - { AttributeName: domainWorkflow, KeyType: HASH }
      - { AttributeName: startedAt, KeyType: RANGE }
    Projection: { ProjectionType: ALL }
```

**Adding it to an existing table**

1. Deploy a library version that writes `domainWorkflow` (0.5.0+). New and
   re-saved contexts get the attribute from then on.
2. Add the GSI. With CloudFormation, add the two attribute definitions and the
   index above to the table and deploy (CloudFormation adds one GSI per
   stack update). With the CLI:

   ```bash
   aws dynamodb update-table --table-name <contexts-table> \
     --attribute-definitions AttributeName=domainWorkflow,AttributeType=S AttributeName=startedAt,AttributeType=N \
     --global-secondary-index-updates '[{"Create":{"IndexName":"domainWorkflow-startedAt-index","KeySchema":[{"AttributeName":"domainWorkflow","KeyType":"HASH"},{"AttributeName":"startedAt","KeyType":"RANGE"}],"Projection":{"ProjectionType":"ALL"}}}]'
   ```

   The table stays available while DynamoDB builds the index (`IndexStatus`
   `CREATING` → `ACTIVE`); on-demand tables need no capacity settings.
3. Backfill items written before step 1: the index is sparse, so they are
   invisible to it until they carry `domainWorkflow`. Scan the table for items
   without the attribute and set it from the item's own key
   (`contextKey` = `{domain}#{workflowId}#{subjectId}`):

   ```typescript
   // one-off, after step 1 is deployed
   let ExclusiveStartKey;
   do {
     const page = await doc.send(new ScanCommand({
       TableName, ExclusiveStartKey,
       FilterExpression: "attribute_not_exists(domainWorkflow)",
       ProjectionExpression: "contextKey, instanceId",
     }));
     for (const { contextKey, instanceId } of page.Items ?? []) {
       const [domain, workflowId] = contextKey.split("#");
       await doc.send(new UpdateCommand({
         TableName, Key: { contextKey, instanceId },
         UpdateExpression: "SET domainWorkflow = :dw",
         ConditionExpression: "attribute_exists(contextKey)",
         ExpressionAttributeValues: { ":dw": `${domain}#${workflowId}` },
       }));
     }
     ExclusiveStartKey = page.LastEvaluatedKey;
   } while (ExclusiveStartKey);
   ```

   The update leaves `version` alone, so it does not conflict with the
   engine's optimistic lock.
4. Once the index is `ACTIVE` and the backfill is done, set
   `workflowIndexName: "domainWorkflow-startedAt-index"` on the
   `DynamoDBWorkflowMemory`. Grant `dynamodb:Query` on
   `<table-arn>/index/domainWorkflow-startedAt-index` if your IAM policy lists
   indexes one by one.

Without steps 2–4 everything keeps working: workflow queries read the domain
partition of `domain-subjectId-index` instead.

### Active-instances index (`activeWorkflow`)

*Since 0.7.0.* The workflow index still holds a workflow's completed
instances, which with a long retention far outnumber the active ones; a query
for the active instances (`isCompleted: false`) reads them all and filters.
`WorkflowManager.listInstancesOnNode`, `endInstancesOnNode`,
`rearmOverdueWaits` and `countActiveInstancesByNode` all ask that question, so
their time grows with the workflow's history.

Every save of an **active** context therefore writes
`activeWorkflow = "{domain}#{workflowId}"` and a top-level copy of
`currentNodeId`; a **completed** context is saved without them. The save is a
`Put` of the whole item, so a context drops out of a GSI keyed on
`activeWorkflow` the moment it completes: the index is sparse and holds only
active instances. With `activeIndexName` set:

- `findContexts` / `findContextsPage` with `workflowId` + `isCompleted: false`
  (optionally `currentNodeId`, a `startedAt` range, `order`, `limit`,
  `cursor`) query the index, filter `currentNodeId` on its small items, page
  natively and then fetch the page's full contexts with BatchGetItem
  (unprocessed keys are retried). A context that completes or moves off the
  node between the two reads is left out, so a page may come back short.
- `countActiveContexts` reads only the index items (`currentNodeId`); no
  context is fetched.

The attributes are written whether or not the index exists, so it is optional:
until `activeIndexName` is configured, nothing reads it.

**Definition**

```yaml
# CloudFormation, in the contexts table
AttributeDefinitions:
  - { AttributeName: activeWorkflow, AttributeType: S }
  - { AttributeName: startedAt, AttributeType: N }   # already there with the workflow index
GlobalSecondaryIndexes:
  - IndexName: activeWorkflow-startedAt-index
    KeySchema:
      - { AttributeName: activeWorkflow, KeyType: HASH }
      - { AttributeName: startedAt, KeyType: RANGE }
    Projection:
      ProjectionType: INCLUDE
      NonKeyAttributes: [subjectId, currentNodeId]
```

The table keys (`contextKey`, `instanceId`) are projected automatically.

**Adding it to an existing table**

1. Deploy a library version that writes `activeWorkflow` (0.7.0+) to **every**
   process that saves contexts. An older writer saves an active context
   without the attribute and so removes it from the index.
2. Add the GSI (CloudFormation as above, one GSI per stack update; or
   `aws dynamodb update-table` as for the workflow index, with the
   `INCLUDE` projection).
3. Backfill active contexts saved before step 1: they carry neither
   `activeWorkflow` nor the top-level `currentNodeId` until they are saved
   again, and are invisible to the index until then. Completed contexts need
   nothing.

   ```typescript
   // one-off, after step 1 is deployed everywhere
   let ExclusiveStartKey;
   do {
     const page = await doc.send(new ScanCommand({
       TableName, ExclusiveStartKey,
       FilterExpression: "isCompleted = :false AND attribute_not_exists(activeWorkflow)",
       ProjectionExpression: "contextKey, instanceId, #version, #data.currentNodeId",
       ExpressionAttributeNames: { "#version": "version", "#data": "data" },
       ExpressionAttributeValues: { ":false": false },
     }));
     for (const it of page.Items ?? []) {
       const [domain, workflowId] = it.contextKey.split("#");
       const nodeId = it.data?.currentNodeId;
       try {
         await doc.send(new UpdateCommand({
           TableName, Key: { contextKey: it.contextKey, instanceId: it.instanceId },
           UpdateExpression: nodeId
             ? "SET activeWorkflow = :aw, currentNodeId = :node"
             : "SET activeWorkflow = :aw",
           // Only if nobody saved it since the scan: a context that completed
           // in between must not re-enter the index.
           ConditionExpression: "#version = :v AND isCompleted = :false",
           ExpressionAttributeNames: { "#version": "version" },
           ExpressionAttributeValues: {
             ":aw": `${domain}#${workflowId}`, ":v": it.version, ":false": false,
             ...(nodeId ? { ":node": nodeId } : {}),
           },
         }));
       } catch (err) {
         // Saved in the meantime: the engine wrote the attributes itself.
         if (err.name !== "ConditionalCheckFailedException") throw err;
       }
     }
     ExclusiveStartKey = page.LastEvaluatedKey;
   } while (ExclusiveStartKey);
   ```

   The update leaves `version` alone, so it does not conflict with the
   engine's optimistic lock. The scan reads the whole table once; run it
   off-peak on a large one. A context saved by the engine after step 1
   already has the attributes.
4. Once the index is `ACTIVE` and the backfill is done, set
   `activeIndexName: "activeWorkflow-startedAt-index"` on the
   `DynamoDBWorkflowMemory` (and grant `dynamodb:Query` on the index and
   `dynamodb:BatchGetItem` on the table if your IAM policy lists actions one
   by one). Enabling it before the backfill would hide the instances not yet
   backfilled from every active-instance query.

Without steps 2–4 everything keeps working: active-instance queries take the
workflow index (or the domain partition) and filter out completed contexts.

## DynamoDBSubscriptionStore

Stores cross-subject [event subscriptions](/guide/event-subscriptions) in DynamoDB. Pass it as `subscriptionStore` in the `WorkflowManagerConfig` to enable the feature — that is the only wiring: subscription delivery copies travel through the configured `WorkflowScheduler` (delay 0) and come back through `processEvent` like any other message. Delivery copies carry explicit top-level `domain`/`subjectId` (envelope routing), so a FIFO transport groups them with the subscriber's own events automatically.

::: tip Delivery transport with `SqsFifoWorkflowScheduler`
Delivery copies are scheduled with delay 0, which takes the scheduler's **immediate-send fast path**: a direct `sqs:SendMessage` with an explicit per-subscriber `MessageDeduplicationId` — no EventBridge schedule, no minute-granularity latency, no CreateSchedule TPS pressure under wildcard match storms. Two requirements: the **caller's** IAM role needs `sqs:SendMessage` on the queue (the scheduler's `roleArn` only covers delayed schedules), and the queue should still run `ContentBasedDeduplication` for the delayed path (EventBridge's SQS target cannot set a dedup id).
:::

### Config

```typescript
interface DynamoDBSubscriptionStoreConfig {
  client: DynamoDBClient;
  tableName: string;
}
```

### Table Schema

| Attribute | Key | Description |
|-----------|-----|-------------|
| `subscriptionKey` | Partition key (S) | Composite key: `{domain}#{eventType}#{matchSubjectId}` (`matchSubjectId` is `*` for wildcard subscriptions) |
| `target` | Sort key (S) | Composite key: `{workflowId}#{subjectId}#{instanceId}#{nodeId}` |
| `domain`, `eventType`, `matchSubjectId`, `workflowId`, `subjectId`, `instanceId`, `nodeId` | — | Denormalised subscription fields |
| `createdAt` | — | Epoch ms, set on registration |
| `ttl` | — | Epoch seconds; enable DynamoDB TTL on this attribute (orphan-cleanup safety net) |

Matching an event is two cheap exact-key Queries — one for the event's own subject id and one for wildcard subscriptions — both usually empty. Expired items are additionally filtered out of query results, since DynamoDB TTL deletion can lag.

::: warning
`domain` and `eventType` must not contain the `#` character, as it is used as the delimiter in the partition key.
:::

### Methods

The store implements the `SubscriptionStore` interface: `put(subscription)`, `match(domain, eventType, matchSubjectId)` (includes wildcard matches), and `delete(subscriptions)`.

### IAM Permissions

The caller needs:

```json
{
  "Effect": "Allow",
  "Action": [
    "dynamodb:PutItem",
    "dynamodb:Query",
    "dynamodb:DeleteItem"
  ],
  "Resource": "arn:aws:dynamodb:*:*:table/<subscriptionsTable>"
}
```

## SqsFifoWorkflowScheduler

Schedules delayed workflow events using [EventBridge Scheduler](https://docs.aws.amazon.com/scheduler/latest/UserGuide/what-is-scheduler.html) targeting an SQS **FIFO** queue directly. Scheduled events land on the *same* FIFO queue as your ordinary events, with the *same* `MessageGroupId` — so a `Wait` wake-up or a `TriggerOrTimeout` timeout stays strictly ordered and serialized with the live events for the same subject. A downstream consumer (typically a Lambda on the queue) deserializes each message and calls `WorkflowManager.processEvent`.

### Config

```typescript
interface SqsFifoWorkflowSchedulerConfig {
  client: SchedulerClient;
  queueArn: string;
  roleArn: string;
  scheduleGroupName?: string;                              // default: "default"
  sqsClient?: SQSClient;                                   // default: derived from queueArn region
  queueUrl?: string;                                       // default: derived from queueArn
  messageGroupIdExtractor?: (event: Event) => string;
  messageDeduplicationIdExtractor?: (event: Event) => string;
}
```

| Property | Required | Description |
|----------|----------|-------------|
| `client` | Yes | AWS Scheduler SDK client |
| `queueArn` | Yes | ARN of the target SQS **FIFO** queue (must end with `.fifo`) |
| `roleArn` | Yes | IAM role assumed by EventBridge Scheduler to `sqs:SendMessage` to the queue |
| `scheduleGroupName` | No | Schedule group name (default: `"default"`) |
| `sqsClient` | No | SQS client for the immediate-send fast path (default: a client in the queue's region) |
| `queueUrl` | No | Queue URL for the fast path (default: derived from `queueArn`; set explicitly for non-standard partitions/endpoints) |
| `messageGroupIdExtractor` | No | Derives the FIFO `MessageGroupId` for events without envelope routing — see below |
| `messageDeduplicationIdExtractor` | No | Derives the FIFO `MessageDeduplicationId` for the fast path — see below |

### Two Delivery Paths

The scheduler picks a path by delay:

- **Immediate send (`delayMs` < 1 s)** — used for [subscription delivery copies](/guide/event-subscriptions), re-armed overdue timeouts (scheduled with delay 0) and `Wait` durations under 1 s: a direct `sqs:SendMessage` to the queue. No EventBridge resource is created, there is no minute-granularity latency, and a burst of matches (e.g. a wildcard subscription during a bulk import) creates no `CreateSchedule` TPS pressure. `cancel()` returns `false` for these — the message is already on the queue.
- **Real delays (`Wait` wake-ups, timeouts)** — a one-time EventBridge schedule with `ActionAfterCompletion: DELETE` (auto-cleans after firing), clamped to fire **at least 1 minute ahead**: EventBridge rejects `at()` times in the past, and FIFO queues do not support per-message `DelaySeconds`, so even short delays must be schedules. Firing late is safer than firing early.

### MessageGroupId

The FIFO group is resolved **envelope-first**, matching the engine's routing precedence:

1. When the event carries top-level `domain` and `subjectId` (explicit envelope routing — e.g. subscription delivery copies and, since 0.4.0, timeouts scheduled by `Wait` / `TriggerOrTimeout` nodes under the `WorkflowManager`), the group is `${event.domain}#${event.subjectId}`. The extractor is never called.
2. Otherwise `messageGroupIdExtractor(event)` is used. It **must** produce the same key your event producer and the consumer's `eventExtractor` use (`${domain}#${subjectId}`), or a wake-up and a live event for the same subject would land in different groups and lose their ordering guarantee. Since engine-scheduled timeouts carry envelope routing, this now matters only for host-authored events (and timeouts from a `WorkflowModel` driven outside the manager).
3. An event with neither is an error.

### Deduplication

- The **immediate-send path** sets an explicit `MessageDeduplicationId`. The default is delivery-aware: `${event.id}#${delivery.instanceId}#${delivery.nodeId}` for every event carrying `delivery` — subscription delivery copies (two copies of one source event addressed at different subscribers must **not** dedup each other) and, since 0.4.0, addressed timeouts — and plain `event.id` otherwise.
- The **EventBridge path** cannot set a dedup id (the SQS target does not expose it), so the queue must have `ContentBasedDeduplication` enabled.

### Queue Requirements

```
FifoQueue: true
ContentBasedDeduplication: true        # EventBridge target can't set a dedup id
DeduplicationScope: messageGroup
FifoThroughputLimit: perMessageGroupId
VisibilityTimeout: >= 6x consumer timeout
```

### IAM Permissions

The scheduler role (`roleArn`, assumed by EventBridge Scheduler) needs:

```json
{
  "Effect": "Allow",
  "Action": "sqs:SendMessage",
  "Resource": "<queueArn>"
}
```

The caller creating schedules needs:

```json
{
  "Effect": "Allow",
  "Action": [
    "scheduler:CreateSchedule",
    "scheduler:DeleteSchedule"
  ],
  "Resource": "arn:aws:scheduler:*:*:schedule/<groupName>/*"
}
```

plus `iam:PassRole` for the scheduler role, **and** — because the immediate-send fast path bypasses EventBridge — `sqs:SendMessage` on the queue for the caller itself (the `roleArn` only covers the delayed path).

## Mixing Implementations

You can mix AWS and in-memory implementations. For example, use DynamoDB for storage but keep the in-memory scheduler during local development:

```typescript
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  WorkflowManager,
  InMemoryWorkflowScheduler,
  defaultNodeModels,
} from "@omega-flow/engine";
import {
  DynamoDBWorkflowStore,
  DynamoDBWorkflowMemory,
} from "@omega-flow/store-aws";

const ddb = new DynamoDBClient({ region: "eu-west-1" });
const scheduler = new InMemoryWorkflowScheduler();

const manager = new WorkflowManager({
  workflowStore: new DynamoDBWorkflowStore({ client: ddb, tableName: "workflows" }),
  workflowMemory: new DynamoDBWorkflowMemory({ client: ddb, tableName: "contexts" }),
  workflowScheduler: scheduler,
  nodeModels: defaultNodeModels,
  eventExtractor: (event) => ["default", event.data.userId],
});

// The in-memory scheduler delivers due events through the manager.
scheduler.setWorkflowManager(manager);
```
