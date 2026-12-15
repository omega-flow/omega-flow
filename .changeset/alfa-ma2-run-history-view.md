---
"@omega-flow/types": minor
"@omega-flow/engine": minor
"@omega-flow/store-aws": minor
"@omega-flow/editor": minor
---

Run history and run view (Alfa MA2).

- Engine: history items carry `eventId`, `eventType` and an optional `NodeOutcome` reported by nodes via `NodeModel.reportOutcome` (condition branch, trigger vs timeout, action result; `done` by default). A node that reports an outcome without moving leaves an `outcome` item (e.g. a declined action). `WorkflowManagerConfig.maxHistoryItems` caps the history (keeps `started`, counts drops in `context.historyDropped`). `onStep` / `onInstanceEnded` payloads carry the outcome.
- store-aws: `DynamoDBWorkflowMemory` `completedTtlSeconds` / `ttlAttributeName` expire completed contexts with DynamoDB TTL.
- Editor: `readOnly` mode (with `useFlowProps()` for `<ReactFlow>`), `nodeBadges` / `edgeBadges`, and `highlightPath` with `pathFromHistory()` to show the path of one run.
