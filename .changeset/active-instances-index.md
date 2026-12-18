---
"@omega-flow/store-aws": minor
"@omega-flow/engine": minor
---

Sparse index of active instances (S1). `DynamoDBWorkflowMemory` writes `activeWorkflow` (`{domain}#{workflowId}`) and a top-level `currentNodeId` on every save of an active context, and drops them when the context completes. With the new optional `activeIndexName` (GSI `activeWorkflow` + `startedAt`, INCLUDE `subjectId`, `currentNodeId`), queries for a workflow's active instances (`workflowId` + `isCompleted: false`) read only active contexts: the index pages them and BatchGetItem fetches the page. New optional `WorkflowMemory.countActiveContexts` and `WorkflowManager.countActiveInstancesByNode(domain, workflowId)` return active instances per node; the DynamoDB memory answers it from the index alone. Enable the index only after backfilling existing active contexts (see the store-aws guide).
