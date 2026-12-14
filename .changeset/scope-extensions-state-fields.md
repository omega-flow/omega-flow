---
"@omega-flow/types": minor
"@omega-flow/engine": minor
"@omega-flow/editor": minor
"@omega-flow/store-aws": minor
---

Dynamic values: host scope extensions, a shared state-fields contract,
`every_match` frequency, and editor fixes.

**Frequency `every_match`** (types, engine, editor)

- New `WorkflowFrequency.type` **`every_match`**: every event that matches the
  start node starts a new instance, concurrently with the subject's active
  instances (e.g. one instance per order of the same customer). Active
  instances are resumed first, so one event can both resume instance A and
  start instance B. `interval` (optional) is counted from the most recent
  start of any instance, active or completed. `one_time` stays the default.
- types: new `WorkflowFrequencyType`; `WorkflowSchema` now validates
  `options.frequency` (`type` enum, `interval >= 0`).
- editor: the Options panel offers "Every match" (key
  `panels.options.frequencyEveryMatch`) and shows the interval field for it.

**Addressed timeouts** (engine, types; closes #61)

- `Wait` / `TriggerOrTimeout` schedule `system:timeout` with `delivery`
  addressing (`workflowId`, `instanceId`, `nodeId`) and the instance's
  `domain` / `subjectId`. `processEvent` routes it like a subscription delivery:
  only that instance resumes, and the timeout is dropped if the instance has
  completed or left the node. Timeout ids are now
  `timeout_<nodeId>_<instanceId>_<deadline>` (stable for transport dedup;
  re-armed ones add `_rearm_<time>`).
- **Behaviour change:** a pending wait is resolved by its own timeout, no
  longer by any event that arrives after the deadline. An unrelated event past
  the deadline re-schedules the overdue timeout (delay 0, at most once a
  minute, `wait.timeout.rearmed`) and the wait stays pending. Without a
  scheduler the old rule (first event past the deadline) still applies.
- `system:timeout` never starts a workflow.
- Backward compatible with timeouts already scheduled by older versions: an
  unaddressed `system:timeout` is still broadcast to the subject's active
  instances and still resolves a pending wait past its deadline.
- `WorkflowManager.rearmOverdueWaits(domain, workflowId)`: call after
  re-enabling a disabled workflow; instances parked on a wait whose deadline
  passed while their timeout was dropped get it re-scheduled (delay 0). New
  node hook `NodeModel.rearmTimers(event)` (default no-op; implemented by
  `WaitModel`).
- types: `TIMEOUT_EVENT_TYPE`. engine: `WaitModel.isOwnTimeout()`, protected
  `resolvesWait()` / `scheduleTimeout()` / `rearmOverdueTimeout()`.

**Orphaned instances and ending instances** (engine, types, store-aws)

- An instance parked on a node that no longer exists is ended (completed
  where it stands, `endReason: "orphaned"`, `ended` history item, subscriptions
  removed, `instance.orphaned` warn) instead of throwing on every resume.
- Host API on `WorkflowManager`: `listInstancesOnNode(domain, workflowId,
  nodeId)`, `endInstancesOnNode(domain, workflowId, nodeId, { reason })` and
  `endInstance(domain, workflowId, subjectId, instanceId, { reason,
  expectedNodeId })` — e.g. to warn before deleting a node instances wait on.
- `WorkflowMemory.findContexts(domain, query)` (optional; `ContextQuery`,
  `SubjectContext`, `matchesContextQuery` exported). Implemented by
  `InMemoryWorkflowMemory` and `DynamoDBWorkflowMemory` (existing
  `domain-subjectId` GSI + filter expression, no table change); the manager
  falls back to `getAllContexts` when a memory lacks it.
- types: `Context.endReason`; `WorkflowHistoryItem.type` gains `"ended"` with
  an optional `reason`.

**engine**

- **`WorkflowManagerConfig.scopeExtensions`** (object or per-event factory,
  like `nodeServices`) adds host namespaces such as `order` or `client` to the
  resolution scope, next to `event`, `trigger` and `state`. They work in
  condition facts and values, action params and subscription match templates.
  A function value is a lazy loader (sync or async), called only when a node
  references the namespace and at most once per event per instance; a failing
  loader logs `scope.extension.failed` and resolves to `undefined`. `event`,
  `trigger` and `state` cannot be overridden (`scope.extension.reserved`).
  `WorkflowModel` takes the same option as a new 4th constructor argument.
- `NodeModel.loadScope()` and `resolveParamsAsync()` load lazy namespaces in
  custom nodes; `getScope()` stays synchronous. `getSubscription()` may now
  return a Promise (the manager awaits it). New exports: `findScopeReferences`,
  `findConditionScopeReferences`, `scopeNamespaceOf`,
  `ENGINE_SCOPE_NAMESPACES` and the extension types.
- **One trigger event.** The scope's `trigger` and
  `services.instance.triggerEvent` now always hold the same event: the
  captured trigger event, or — while the start node evaluates — the trigger
  candidate (cleared again if the start node does not fire). Behaviour
  changes: `services.instance.triggerEvent` is now set on the start node, and
  a context without a trigger event (saved by older versions) gets an empty
  `trigger` instead of the current event.
- `{{path}}` placeholders are parsed in linear time; the previous pattern
  backtracked polynomially on `{{` followed by many spaces (CodeQL
  js/polynomial-redos). Spaces inside the braces are still trimmed.
- Node models accept `static stateFields` (the editor's declaration), read
  with `getStateFields()`.

**types**

- `StateFieldDefinition`, `StateFieldType`, `StateFieldsDeclaration` and
  `resolveStateFields` move here from the editor, so engine and editor share
  one declaration.

**editor**

- Re-exports `StateFieldDefinition` (unchanged) and `StateFieldsDeclaration`.
- The dynamic value picker menu is portaled into the theme container with
  `position: fixed`, flips upwards when needed and closes on scroll / resize;
  it is no longer clipped inside the condition builder dialog or scrolling
  panels. New theme variable `--of-popover-z-index`.
- The Condition node on the canvas shows the rule count of the `groups`
  format instead of "No rules".
- Opening a workflow no longer marks it as having unsaved changes (ReactFlow's
  initial node measurements were counted as edits).
- **Branch labels** (#60): the outputs of multi-output nodes are named on the
  canvas. Edges leaving a branching handle (Condition `True` / `False`,
  Trigger or Timeout `Trigger` / `Timeout`) carry the branch name as an edge
  label (display only, never saved); outputs not connected yet show the name
  below their dot. Branch dots and names are tinted with the new theme
  variables `--of-handle-positive-color` / `--of-handle-negative-color`
  (`--of-handle-size`, `--of-edge-label-size|color|bg` too); handle names are
  also the hover tooltip and `aria-label`.
- `HandleDefinition` gains `color` and `labelKey` (translation key);
  `NodeTypeDefinition` gains `sourceHandles` / `targetHandles`, which
  `useEdges` reads to label edges. New exports: `defaultSourceHandles`,
  `defaultTargetHandles`, `conditionSourceHandles`,
  `triggerOrTimeoutSourceHandles`, `resolveHandleLabel(s)`,
  `resolveTranslation`.
