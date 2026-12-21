---
"@omega-flow/engine": minor
"@omega-flow/types": minor
---

Cycles no longer hang a run. A node's state is now reset when the run enters it again (`NodeModel.enter(event)`, overridable to keep part of it), so a `Wait` / `TriggerOrTimeout` re-entered through a cycle waits anew instead of resolving at once on its previous visit's state, which looped forever inside one `processEvent`. A new per-event step cap, `WorkflowManagerConfig.maxStepsPerEvent` / `WorkflowModelOptions.maxStepsPerEvent` (default `100`, `0` = off), ends an instance that still loops without parking (e.g. a `Trigger` on the event being processed) with `endReason: "step_limit"` and an `instance.step_limit` error log, rather than hanging the caller.
