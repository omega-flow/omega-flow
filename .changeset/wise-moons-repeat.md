---
"@omega-flow/engine": minor
"@omega-flow/editor": minor
---

Make node services host-extensible and engine logging configurable.

Everything here is additive — existing hosts keep their current behaviour.

- **`WorkflowManagerConfig.nodeServices`** — hosts can now merge their own
  services (API clients, credentials, per-request context) into every node's
  `this.services`. Pass an object, or a function to build them per event. The
  engine-owned keys are applied last and always win. Until now `NodeServices`
  was documented as extensible but the manager hardcoded `{ scheduler }`, so a
  host had no way in.
- **`NodeServices.instance`** — nodes can read the identity of the run they
  belong to: `{ workflowId, instanceId, domain?, subjectId?, triggerEvent? }`.
  Maintained by `WorkflowModel` (the instance id only exists after `start()`)
  and shared by every node of the run.
- **`WorkflowManagerConfig.logger`** — the engine's lifecycle output now goes
  through a small `Logger` interface instead of bare `console.*`, and is also
  handed to nodes as `services.logger`. Pass a function to resolve a logger per
  event, so a shared manager can log through a per-tenant child logger. Emits
  `instance.started` / `.step` / `.completed` / `.skipped` / `.error`,
  `workflow.error`, `subscription.registered` / `.removed` / `.matched` /
  `.unresolved`, `delivery.delivered` / `.dropped`, each stamped with the
  correlation ids it has. `defaultLogger` keeps the previous behaviour: quiet
  below warn level, console above it.
- **`evaluateConditions` is exported** — custom Condition nodes can run the
  editor's `Conditions` format against their own facts instead of `event.data`.
- **`TriggerModel.matchesTriggerEvent` / `TriggerOrTimeoutModel.matchesTriggerEvent`**
  — the built-in triggers now route their acceptance test through an
  overridable method, so a subclass can add domain-specific matching (validate
  the event name against a catalog, require the same entity the instance was
  started for) without reimplementing the node's wait/timeout bookkeeping. An
  event the override rejects can still complete the timeout.

**editor:** `SelectOption` gains an optional `group`, so `SelectField`
renders `<optgroup>`s. Needed for pickers with many options grouped by
entity (orders / customers / products).
