# @omega-flow/editor

## 0.12.0

### Patch Changes

- Updated dependencies [[`a15fd16`](https://github.com/omega-flow/omega-flow/commit/a15fd163b438b07bc5f2218125cf4fa5c555cccf)]:
  - @omega-flow/types@0.12.0

## 0.11.0

### Patch Changes

- Updated dependencies [[`486338c`](https://github.com/omega-flow/omega-flow/commit/486338c87e74052078423a59fea9a27dd9cd1723)]:
  - @omega-flow/types@0.11.0

## 0.10.1

### Patch Changes

- Updated dependencies [[`da52099`](https://github.com/omega-flow/omega-flow/commit/da5209919053ebef854a44356aec3f5aa0e42bed)]:
  - @omega-flow/types@0.10.1

## 0.10.0

### Minor Changes

- [#103](https://github.com/omega-flow/omega-flow/pull/103) [`0df162e`](https://github.com/omega-flow/omega-flow/commit/0df162e05158dfdf40c5f741207d26456b33450e) Thanks [@fones](https://github.com/fones)! - Editor now requires `@xyflow/react` 13 (peer dependency `^13.0.0`, was `^12.0.0`). Upgrade `@xyflow/react` in your app together with the editor.
  
  - `onNodesChange` / `onEdgesChange` from `useNodes()` and `useEdges()` now take xyflow's `NodeChangeset` / `EdgeChangeset` (what `<ReactFlow>` 13 passes) instead of an array. Passing them straight to `<ReactFlow>` keeps working; code that called them with an array of changes must wrap it: `onNodesChange(new NodeChangeset(changes))`.
  - Check the `<ReactFlow>` props you set yourself against the xyflow 13 migration notes, e.g. a number in `fitViewOptions.padding` now means pixels (use a percentage such as `"8%"`), and the color mode follows the system by default (`forceColorMode` to opt out).
  - React Flow 13 puts its styles in `@layer xyflow`. Unlayered CSS always beats layered CSS, so a global reset in the host page (e.g. `*{margin:0;padding:0;border:0}`) now overrides React Flow's panel margins, handle and control borders and the selection box. Load the host reset in a lower layer, or unwrap the layer when bundling `@xyflow/react/dist/style.css`.
  - `@xyflow/react` 13 ships ES modules only. The editor's CommonJS build still loads it with `require()`, which needs Node 20.19+ / 22.12+ (bundlers are not affected). Jest setups must let their transformer handle `@xyflow/*`, `d3-*`, `zustand`, `classcat` and `react-compiler-runtime`.

### Patch Changes

- Updated dependencies []:
  - @omega-flow/types@0.10.0

## 0.9.0

### Patch Changes

- Updated dependencies []:
  - @omega-flow/types@0.9.0

## 0.8.0

### Minor Changes

- [#101](https://github.com/omega-flow/omega-flow/pull/101) [`c076c5b`](https://github.com/omega-flow/omega-flow/commit/c076c5bd536ddfb776a498b1da552cb1d0bc23a1) Thanks [@fones](https://github.com/fones)! - A node added to the canvas is named after its type's display label, translated through `labelKey` like in the `NodesPanel` ("Trigger or Timeout", or "Wyzwalacz lub limit czasu" with Polish translations), instead of the raw type ("TriggerOrTimeout"). Names stay unique ("Action 2") and remain display-only. The `DetailPanel` header and type line also translate the type label now (they printed the raw `label`), and renaming an unnamed node starts from that label. New helper `defaultNodeName(nodeType, t, nodes)`. Nodes saved earlier keep their names.

### Patch Changes

- Updated dependencies [[`9a725fd`](https://github.com/omega-flow/omega-flow/commit/9a725fdba1a31fa8133d41155047167f1e3926ae)]:
  - @omega-flow/types@0.8.0

## 0.7.0

### Patch Changes

- Updated dependencies []:
  - @omega-flow/types@0.7.0

## 0.6.0

### Minor Changes

- [#91](https://github.com/omega-flow/omega-flow/pull/91) [`31ff9d5`](https://github.com/omega-flow/omega-flow/commit/31ff9d541293a0c318d9fa4f6bba8db18f9b9fe2) Thanks [@fones](https://github.com/fones)! - Run history and run view (Alfa MA2).
  
  - Engine: history items carry `eventId`, `eventType` and an optional `NodeOutcome` reported by nodes via `NodeModel.reportOutcome` (condition branch, trigger vs timeout, action result; `done` by default). A node that reports an outcome without moving leaves an `outcome` item (e.g. a declined action). `WorkflowManagerConfig.maxHistoryItems` caps the history (keeps `started`, counts drops in `context.historyDropped`). `onStep` / `onInstanceEnded` payloads carry the outcome.
  - store-aws: `DynamoDBWorkflowMemory` `completedTtlSeconds` / `ttlAttributeName` expire completed contexts with DynamoDB TTL.
  - Editor: `readOnly` mode (with `useFlowProps()` for `<ReactFlow>`), `nodeBadges` / `edgeBadges`, and `highlightPath` with `pathFromHistory()` to show the path of one run.

### Patch Changes

- Updated dependencies [[`31ff9d5`](https://github.com/omega-flow/omega-flow/commit/31ff9d541293a0c318d9fa4f6bba8db18f9b9fe2)]:
  - @omega-flow/types@0.6.0

## 0.5.0

### Patch Changes

- Updated dependencies [[`0a61c23`](https://github.com/omega-flow/omega-flow/commit/0a61c237ae9b3725f84f8f9948f2eccc4ab1a68c)]:
  - @omega-flow/types@0.5.0

## 0.4.0

### Minor Changes

- [#85](https://github.com/omega-flow/omega-flow/pull/85) [`f71476d`](https://github.com/omega-flow/omega-flow/commit/f71476d75b8784342c1e8c1e6714a7e6ed80a24a) Thanks [@fones](https://github.com/fones)! - Dynamic values: host scope extensions, a shared state-fields contract,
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
  
  **Addressed timeouts** (engine, types; closes [#61](https://github.com/omega-flow/omega-flow/issues/61))
  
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
  - **Branch labels** ([#60](https://github.com/omega-flow/omega-flow/issues/60)): the outputs of multi-output nodes are named on the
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

- [#85](https://github.com/omega-flow/omega-flow/pull/85) [`25a45af`](https://github.com/omega-flow/omega-flow/commit/25a45af1400a2bfc8540fa5438843afd6c9c0dd8) Thanks [@fones](https://github.com/fones)! - Make node services host-extensible and engine logging configurable.
  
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

### Patch Changes

- Updated dependencies [[`f71476d`](https://github.com/omega-flow/omega-flow/commit/f71476d75b8784342c1e8c1e6714a7e6ed80a24a)]:
  - @omega-flow/types@0.4.0

## 0.3.0

### Minor Changes

- [#68](https://github.com/omega-flow/omega-flow/pull/68) [`bfb754a`](https://github.com/omega-flow/omega-flow/commit/bfb754aa6422f51f9f859d02f4256bd21eb0600f) Thanks [@fones](https://github.com/fones)! - Align all published package versions and cut a maintenance release.
  
  - The four packages are now a `fixed` changesets group, so they version and
    publish together from here on.
  - Refresh `pnpm` audit overrides: `fast-uri` `>=4.1.3`, `qs` `>=6.16.0`, and a
    new `browserslist` `>=4.28.7` pin, clearing the high-severity advisories that
    `pnpm audit --audit-level=high` reports against transitive dependencies.
  - Roll in the batched production and dev dependency updates.

### Patch Changes

- Updated dependencies [[`bfb754a`](https://github.com/omega-flow/omega-flow/commit/bfb754aa6422f51f9f859d02f4256bd21eb0600f)]:
  - @omega-flow/types@0.3.0

## 0.2.0

### Minor Changes

- [#43](https://github.com/omega-flow/omega-flow/pull/43) [`1de8d8d`](https://github.com/omega-flow/omega-flow/commit/1de8d8d36ecb241ece8b931ed09313bf4a84412b) Thanks [@fones](https://github.com/fones)! - Add **event subscriptions** — cross-subject event routing (the classic workflow-engine "signal" pattern). An instance parked on a trigger node can now wait for events from _another_ subject space (e.g. a `client:5` journey waiting for `product:456`'s `product.update`), which strict per-subject routing previously made impossible.

  - **Engine**: when a `Trigger`/`TriggerOrTimeout` node with a `match` section parks, the manager registers a subscription `(domain, eventType, matchSubjectId)`; `match.subjectId` is a template (e.g. `"product:{{trigger.payload.products[0].product_id}}"`) resolved once at park time against the instance's trigger event — omit it for an explicit wildcard. `processEvent(event)` remains the host's single entry point: it routes the event normally, matches it against subscriptions, and relays one targeted **delivery copy** per subscriber through the `workflowScheduler` (delay 0), so copies re-enter in the subscriber's own FIFO group. A delivery copy resumes exactly the addressed instance (never starts new ones; redelivery is idempotent). Subscriptions are diffed on every context save (put before save, delete after) and mirrored on `context.subscriptions`; crash windows leave only TTL-cleaned orphans, never a deaf instance. Custom nodes can declare interest via the new overridable `NodeModel.getSubscription(context)`. New: `SubscriptionStore` interface + `InMemorySubscriptionStore`, `matchSubscriptions`, `createDeliveryEvent`, `deliverEvent`, `getSubscriptionStore`; `WorkflowManagerConfig.subscriptionStore` (presence enables the feature — absent means zero behavior change).
  - **Types**: events gained optional envelope routing fields — `Event.domain`, `Event.subjectId`, and the engine-authored `Event.delivery` (`EventDelivery`). Explicit envelope fields always win over the `eventExtractor`, which is now **optional** config; delivery copies therefore route themselves regardless of how the host derives routing, and payload contents can never impersonate a delivery copy.
  - **store-aws**: new `DynamoDBSubscriptionStore` (pk `subscriptionKey`, sk `target`, no GSI; enable DynamoDB TTL on `ttl` as the orphan-cleanup safety net). `SqsFifoWorkflowScheduler` doubles as the delivery transport: sub-second delays (all subscription deliveries) take an immediate `sqs:SendMessage` fast path with a delivery-aware `MessageDeduplicationId` (`event.id#instanceId#nodeId`, so two copies of one source event never dedup each other) instead of creating an EventBridge schedule; `MessageGroupId` is envelope-first. Callers need `sqs:SendMessage` on the queue for the fast path. DynamoDB document clients now marshal with `removeUndefinedValues: true`.
  - **Editor**: trigger-node inspectors (non-start only) gained the match UI — a subject-id template input with wildcard-cost copy and validation (no `match` on start triggers, warn when the match targets the node's own subject space).

- [`1e3100d`](https://github.com/omega-flow/omega-flow/commit/1e3100d16b392e28986da52563a8be42204bf2a7) Thanks [@fones](https://github.com/fones)! - Localize the `NodesPanel` palette. The panel now resolves each node type's display name and description through the editor's translation function instead of rendering the raw `label`/`description`, so the existing `nodeTypes.*` translation keys finally reach the palette. Adds optional `labelKey`/`descriptionKey` fields to `NodeTypeDefinition` (set on all `defaultNodeTypes`); both fall back to the raw `label`/`description` when the key is unset or has no registered translation, so custom nodes and untranslated setups are unaffected.

### Patch Changes

- Updated dependencies [[`27c74ec`](https://github.com/omega-flow/omega-flow/commit/27c74ecf2990604a1421aa6274879c2380c52568), [`1de8d8d`](https://github.com/omega-flow/omega-flow/commit/1de8d8d36ecb241ece8b931ed09313bf4a84412b), [`27c74ec`](https://github.com/omega-flow/omega-flow/commit/27c74ecf2990604a1421aa6274879c2380c52568)]:
  - @omega-flow/types@0.2.0

## 0.1.1

### Patch Changes

- [#25](https://github.com/omega-flow/omega-flow/pull/25) [`6b560f7`](https://github.com/omega-flow/omega-flow/commit/6b560f7debce16c9c3fc083c4139c048d5c59b44) Thanks [@fones](https://github.com/fones)! - Add per-package README files so each package displays documentation on npm.

- Updated dependencies [[`6b560f7`](https://github.com/omega-flow/omega-flow/commit/6b560f7debce16c9c3fc083c4139c048d5c59b44)]:
  - @omega-flow/types@0.1.1
