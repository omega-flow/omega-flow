# Scope Extensions

[Dynamic values](/guide/dynamic-values) resolve against a scope with three
engine-owned namespaces: `event`, `trigger` and `state`. A host can add its own
namespaces — say `order`, `client` or `product` — so workflow authors can write

```json
{ "fact": "order.sum", "operator": "greaterThan", "value": 100 }
```

or `"{{client.email}}"` in an action param, and the host decides where that
data comes from: the event payload, a database, or an API call made only when
a rule actually needs it.

## Configuring extensions

Pass `scopeExtensions` to the `WorkflowManager`, as an object or as a function
building the namespaces per event (same shape as `nodeServices`):

```typescript
const manager = new WorkflowManager({
  // ...stores, scheduler, nodeModels
  scopeExtensions: ({ event, domain, subjectId, workflowId }) => ({
    // Eager value: used as is
    shop: { domain },

    // Lazy loader: called only when a node references `order`
    order: async ({ event, triggerEvent, services }) => {
      const id = event.data.order_id ?? triggerEvent?.data.order_id;
      // `shopApi` is a host service passed via `nodeServices`; type it by
      // augmenting `NodeServices` (see Custom Nodes → Host-provided services)
      return id ? services.shopApi.getOrder(id) : undefined;
    },

    client: async ({ event }) => fetchClient(event.data.user_id),
  }),
});
```

- A **function** value is a lazy loader. Any other value is used as is.
- Extension namespaces are available wherever dynamic values are: condition
  facts (`order.tags`) and rule values (`{{order.sum}}`), action params, and
  subscription `match.subjectId` templates (`product:{{order.product_id}}`).
- `event`, `trigger` and `state` cannot be overridden. Such keys are dropped
  and a `scope.extension.reserved` warning is logged.

`WorkflowModel` takes the same option directly when a host drives it without
a manager: `new WorkflowModel(workflow, nodeModels, services, { scopeExtensions })`.

## Lazy loading

Condition evaluation and template resolution are synchronous, but host data
often needs an async fetch. The engine bridges the two by loading **before**
it evaluates:

1. Before a node evaluates its dynamic values, it collects the namespaces they
   reference: roots of condition facts, and roots of `{{…}}` templates in rule
   values, params or the match template.
2. The engine awaits the loaders of the referenced lazy namespaces. Namespaces
   nobody references are never loaded.
3. Evaluation then runs synchronously against a scope that already holds the
   loaded values.

Each loader runs **at most once per event per instance**. When a Condition and
a later Action in the same processing chain both reference `order`, it is
fetched once; the next event loads it again. Caching across instances (one
webhook can drive several workflows) is up to the host, for example in a
per-event `scopeExtensions` factory.

A loader receives:

| Field | Description |
| --- | --- |
| `event` | The event being processed |
| `triggerEvent` | The event that started the instance (the start node's candidate while it evaluates) |
| `state` | Every node's saved state, keyed by node id |
| `instance` | `{ workflowId, instanceId, domain?, subjectId?, triggerEvent? }` |
| `services` | The run's node services, host services included |

If a loader throws, the engine logs `scope.extension.failed` (warn, with the
namespace and error message) and the namespace resolves to `undefined` for the
rest of that event. Conditions on it see an `undefined` fact (most operators
are false; negative ones such as `notEqual` / `notIn` are true); the run goes on.

Throw a [`RetryableError`](/guide/engine-execution#choosing-what-is-retried)
when the value is only unavailable for now (since 0.12.0). It is not logged and
swallowed: the node fails with it, and the event is delivered again.

## Facts and legacy unprefixed facts

A condition fact whose first segment names a scope namespace resolves against
the scope; any other fact keeps its legacy meaning and resolves against the
current event's `data`. Adding an `order` extension therefore changes what
`order.sum` means: it is read from the extension, not from `event.data.order`.
Pick namespace names that don't collide with top-level keys your existing
workflows read unprefixed.

## Custom nodes

Built-in Condition, Action, Trigger and Trigger-or-Timeout nodes load what
they reference on their own. A custom node does it with `loadScope()`:

```typescript
class ScoreModel extends NodeModel {
  async acceptEvent(event: Event): Promise<boolean> {
    // Load namespaces explicitly (e.g. a custom data shape without templates)…
    const scope = await this.loadScope(["client"]);
    // …or omit the list to load whatever `{{…}}` templates in data reference
    // const scope = await this.loadScope();

    this.setState({ score: computeScore(scope.client) });
    return true;
  }
}
```

- `getScope()` stays synchronous. A lazy namespace that has not been loaded
  yet is `undefined` there.
- `resolveParamsAsync()` is `resolveParams()` with loading first.
- `getSubscription()` may be async (the manager awaits it), so a node can
  `await this.loadScope()` before building its subscription.

## TypeScript

Extension namespaces are typed as `unknown` on `ResolutionScope`. Narrow them
in your node, or wrap `getScope()` in a typed helper:

```typescript
type ShopScope = ResolutionScope & { order?: Order; client?: Client };
const scope = (await this.loadScope(["order"])) as ShopScope;
```
