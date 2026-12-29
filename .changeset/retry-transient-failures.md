---
"@omega-flow/types": minor
"@omega-flow/engine": minor
"@omega-flow/store-aws": minor
---

A transient storage failure no longer loses events silently.

**Behaviour change:** `WorkflowManager.processEvent` used to log every workflow's error as `workflow.error` and resolve. When a workflow fails because the memory, the subscription store or the scheduler failed, or because `beforeStartInstance` threw, it now still handles the other workflows and then rejects with a `ProcessEventError` (`failures`, `retryable: true`), so an at-least-once transport delivers the event again. Errors thrown by nodes and invalid definitions are only logged, as before. An error with a boolean `retryable` property decides for itself; throw the new `RetryableError` from a node to ask for a redelivery. The new `isRetryableError` option overrules the decision; `() => false` restores the old behaviour.

Handing the same event (same `id` and `time`) to `processEvent` again is safe: instances that already handled it are skipped (`instance.skipped`, `already_processed`), it does not start a second instance, and lifecycle hooks do not fire twice. For this, `instanceId` is now derived from the domain, workflow, subject and event instead of being random, and contexts carry `lastEvent` / `lastDelivery`. Work done by the attempt that failed runs again, so actions with side effects should be idempotent.

A failure to delete a stale subscription after the context was saved is now logged as `subscription.cleanup_failed` instead of failing the event.

`DynamoDBWorkflowMemory.saveContext` recognises its own write when the SDK repeats it after a lost response, instead of throwing `OptimisticLockError`, and marks a `ValidationException` (e.g. an item over 400 KB) as `retryable: false`.
