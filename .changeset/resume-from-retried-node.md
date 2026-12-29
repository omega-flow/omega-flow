---
"@omega-flow/types": minor
"@omega-flow/engine": minor
"@omega-flow/store-aws": minor
---

A node that throws `RetryableError` no longer makes the nodes before it run again.

**Behaviour change:** when a node throws a `RetryableError` (or any error with `retryable: true`), `WorkflowManager` now saves the instance parked on that node, with the new `context.pendingEvent`, before `processEvent` rejects. The redelivered event goes on from that node, also when it is a timeout or a subscription delivery. Until now nothing of the attempt was saved, so an action that had already run, such as an e-mail, ran again on every redelivery. The state the node set before throwing is saved too. Lifecycle hooks fire for the saved steps, once. Storage and scheduler failures are handled as before.

One instance asking for a retry no longer keeps the event from the workflow's other instances.

A lazy scope extension may throw `RetryableError`: it reaches the node that asked for the namespace, instead of the namespace resolving to `undefined`.
