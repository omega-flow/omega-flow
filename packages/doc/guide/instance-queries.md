# Instance Queries

*Since 0.5.0.*

List workflow instances across the subjects of a domain: all runs of a
workflow, all runs of one subject, the instances waiting on a node, the runs
started in a period, one page at a time.

```typescript
const page = await manager.findInstances("shop-1", {
  workflowId: "abandoned-cart",
  isCompleted: false,
  startedAt: { from: Date.parse("2026-12-01"), to: Date.parse("2027-01-01") },
  order: "desc",
  limit: 20,
});

render(page.items);                 // SubjectContext[]: Context & { subjectId }
const next = await manager.findInstances("shop-1", {
  /* same filters */ order: "desc", limit: 20, cursor: page.nextCursor,
});
```

## ContextQuery

| Field | Type | Description |
|-------|------|-------------|
| `workflowId` | `string` | Only instances of this workflow |
| `subjectId` | `string` | Only instances of this subject |
| `currentNodeId` | `string` | Only instances parked on this node |
| `isCompleted` | `boolean` | Only active (`false`) or only completed (`true`) instances |
| `startedAt` | `{ from?: number; to?: number }` | Only instances started in this range (epoch ms): `from` inclusive, `to` exclusive |
| `order` | `"asc" \| "desc"` | Order by `startedAt`; default `"asc"`. Ties are broken by workflow, subject and instance id |
| `limit` | `number` | Page size. Omit for every match |
| `cursor` | `string` | `nextCursor` of the previous page |

Filters combine with AND; an omitted field matches anything.

## Pages and cursors

`findInstances` (and a memory's `findContextsPage`) returns a `ContextPage`:

```typescript
interface ContextPage {
  items: SubjectContext[];
  nextCursor?: string; // absent on the last page
}
```

The cursor is **opaque**: pass it back unchanged with the same filters and
order. It marks the position after the last returned instance (not an offset),
so instances added or removed in the meantime do not shift the next page. A
cursor is only valid on the backend and configuration that issued it; a
malformed one is rejected with an error. A page may be shorter than `limit`
even when more pages follow, and with the DynamoDB workflow index the last
page may be empty.

## Where it runs

`WorkflowManager.findInstances(domain, query)` uses the configured memory:

1. `findContextsPage(domain, query)` when the memory has it (all built-in
   memories do);
2. otherwise `findContexts(domain, filters)` and pages in process;
3. otherwise a `getAllContexts(domain)` method, filtered and paged in process.

`findContexts(domain, query)` itself also takes the new fields; with a `limit`
it returns one page of items (use `findContextsPage` to get the cursor).

| Memory | How it reads |
|--------|--------------|
| `InMemoryWorkflowMemory` | In process |
| `DynamoDBWorkflowMemory` | By query: workflow + subject → the base table partition; workflow with the optional [`domainWorkflow` index](/guide/store-aws#workflow-index-domainworkflow) → that index, natively paged; active instances of a workflow with the optional [active-instances index](/guide/store-aws#active-instances-index-activeworkflow) → that sparse index plus BatchGetItem; subject → the `domain-subjectId-index`; otherwise the domain partition of `domain-subjectId-index` with a filter expression. See [AWS](/guide/store-aws#instance-queries) |

`listInstancesOnNode`, `endInstancesOnNode` and `rearmOverdueWaits` keep
working as before; they use `findContexts` without a limit.
`countActiveInstancesByNode(domain, workflowId)` returns the number of active
instances per node (`{ [nodeId]: count }`); a memory with
`countActiveContexts` answers it without loading contexts.

## Building a custom memory

Implement `findContextsPage` with whatever index your store offers. If you
read candidates in bulk, `pageContexts(candidates, query)` from
`@omega-flow/engine` filters, sorts and pages them and makes the cursor;
`matchesContextQuery(context, query)` is the filter alone (it needs the
context's `subjectId` for a `subjectId` filter). For a native cursor of your
own, `encodeContextCursor` / `decodeContextCursor` wrap any JSON value in an
opaque URL-safe string.
