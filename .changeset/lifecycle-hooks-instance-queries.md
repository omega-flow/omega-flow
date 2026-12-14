---
"@omega-flow/types": minor
"@omega-flow/engine": minor
"@omega-flow/store-aws": minor
---

Instance lifecycle hooks and instance queries.

**Lifecycle hooks** (engine)

- New `WorkflowManagerConfig.lifecycleHooks` (an object, or a function
  resolving it per event like `nodeServices`):
  - `beforeStartInstance` runs after the start node of a new instance accepted
    the event and before anything else runs, and may refuse the start
    (`false` or `{ allow: false, reason }`). A refused start is logged as
    `instance.skipped` with the hook's reason and leaves no context.
  - `onInstanceStarted`, `onStep` (per transition, with node types, edge id and
    source handle) and `onInstanceEnded` (`"completed"`, `"orphaned"` or the
    host's end reason) fire after the context is saved. A throwing hook is
    logged as `hook.failed` and does not stop processing.
- `WorkflowModelOptions.startGate` and `WorkflowModel.startRefusal` carry the
  gate for hosts that drive `WorkflowModel` directly.
- types: `RESUME_EVENT_TYPE` (`"system:resume"`); engine:
  `createResumeEvent(target)` builds an instance-addressed resume event, to
  re-drive an instance whose node declined an event earlier.

**Instance queries** (types, engine, store-aws)

- `ContextQuery` gains `subjectId`, a `startedAt` range (`from` inclusive,
  `to` exclusive), `order`, `limit` and an opaque `cursor`.
- `WorkflowMemory.findContextsPage` (optional) returns `{ items, nextCursor }`;
  `WorkflowManager.findInstances(domain, query)` uses it, or pages
  `findContexts` / `getAllContexts` in process. Helpers: `pageContexts`,
  `encodeContextCursor`, `decodeContextCursor`.
- `InMemoryWorkflowMemory` and `DynamoDBWorkflowMemory` implement it.
  `DynamoDBWorkflowMemory` writes a new `domainWorkflow` attribute on every
  save and, with the new optional `workflowIndexName` config, queries a
  `domainWorkflow` / `startedAt` GSI for workflow queries (natively paged).
  Without it, it falls back to the domain partition. Adding the GSI to an
  existing table is described in the AWS guide.
