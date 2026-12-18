import type { Context } from "@omega-flow/types";

/**
 * Filter (and page) for {@link WorkflowMemory.findContexts} and
 * {@link WorkflowMemory.findContextsPage}. Every given filter must match;
 * omitted fields match anything.
 *
 * Results are ordered by `startedAt` (ties broken by workflow, subject and
 * instance id), ascending unless `order` is `"desc"`.
 */
export interface ContextQuery {
  /** Only contexts of this workflow */
  workflowId?: string;
  /** Only contexts of this subject */
  subjectId?: string;
  /** Only contexts parked on this node */
  currentNodeId?: string;
  /** Only active (`false`) or only completed (`true`) contexts */
  isCompleted?: boolean;
  /**
   * Only contexts started in this range (epoch ms): `from` inclusive, `to`
   * exclusive, either side optional.
   */
  startedAt?: { from?: number; to?: number };
  /** Sort order by `startedAt`. Default `"asc"`. */
  order?: "asc" | "desc";
  /**
   * Page size: at most this many contexts are returned. Omit for all
   * matching contexts.
   */
  limit?: number;
  /**
   * Opaque cursor from a previous page's `nextCursor`, to continue after
   * it. Only valid with the same filters and order, and only on the backend
   * that issued it.
   */
  cursor?: string;
}

/** One page of {@link WorkflowMemory.findContextsPage}. */
export interface ContextPage {
  /** The page's contexts, in query order */
  items: SubjectContext[];
  /**
   * Pass as `cursor` to get the next page. Absent when there are no more
   * matching contexts.
   */
  nextCursor?: string;
}

/** A context together with the subject it lives under. */
export type SubjectContext = Context & { subjectId: string };

/**
 * Interface for workflow context storage backend
 * Responsible for persisting and retrieving workflow execution state for each subject
 */
export interface WorkflowMemory {
  /**
   * Retrieve all workflow contexts for a specific subject in a domain
   * Supports multiple concurrent instances of the same workflow for a subject
   * @param domain - The domain identifier (tenant, organization, etc.)
   * @param workflowId - The unique identifier of the workflow
   * @param subjectId - The unique identifier of the subject (user, order, device, etc.)
   * @returns Promise resolving to an array of contexts (empty if none found)
   */
  getContexts(
    domain: string,
    workflowId: string,
    subjectId: string,
  ): Promise<Context[]>;

  /**
   * Save workflow context for a specific subject in a domain
   * @param domain - The domain identifier (tenant, organization, etc.)
   * @param workflowId - The unique identifier of the workflow
   * @param subjectId - The unique identifier of the subject
   * @param context - The context to save (identified by context.instanceId)
   */
  saveContext(
    domain: string,
    workflowId: string,
    subjectId: string,
    context: Context,
  ): Promise<void>;

  /**
   * Delete workflow context for a specific subject and instance in a domain
   * @param domain - The domain identifier (tenant, organization, etc.)
   * @param workflowId - The unique identifier of the workflow
   * @param subjectId - The unique identifier of the subject
   * @param instanceId - The unique identifier of the workflow instance
   */
  deleteContext(
    domain: string,
    workflowId: string,
    subjectId: string,
    instanceId: string,
  ): Promise<void>;

  /**
   * Optional: find contexts across all subjects of a domain.
   *
   * Used by the manager's instance-management API
   * (`WorkflowManager.listInstancesOnNode` / `endInstancesOnNode`), e.g. to
   * warn before deleting a node that instances wait on. Not on the event
   * path, so a backend may implement it with a secondary index or a filtered
   * scan. When absent, the manager falls back to a `getAllContexts(domain)`
   * method if the backend has one.
   *
   * @param domain - The domain identifier
   * @param query - Filter; see {@link ContextQuery}
   * @returns Matching contexts, each annotated with its `subjectId`
   */
  findContexts?(domain: string, query: ContextQuery): Promise<SubjectContext[]>;

  /**
   * Optional: like {@link findContexts}, but returns one page and the cursor
   * of the next one. Backends that implement it honour `limit` / `cursor`
   * efficiently; `WorkflowManager.findInstances` falls back to paging the
   * result of `findContexts` in process when it is absent.
   *
   * @param domain - The domain identifier
   * @param query - Filter and page; see {@link ContextQuery}
   */
  findContextsPage?(domain: string, query: ContextQuery): Promise<ContextPage>;

  /**
   * Optional: count the active (not completed) contexts of a workflow per
   * node they are parked on, across all subjects of the domain.
   *
   * Used by `WorkflowManager.countActiveInstancesByNode`, e.g. for "waiting
   * here" badges or a warning before deleting a node. A backend implements it
   * when it can count cheaper than loading the contexts (e.g. from a sparse
   * index of active instances); when absent, the manager counts the result
   * of `findContexts`.
   *
   * @param domain - The domain identifier
   * @param workflowId - The workflow definition id
   * @returns Number of active contexts keyed by `currentNodeId`; nodes with
   *          none are left out
   */
  countActiveContexts?(
    domain: string,
    workflowId: string,
  ): Promise<Record<string, number>>;
}

/**
 * Whether a context matches the filters of a {@link ContextQuery} (`limit`,
 * `cursor` and `order` are ignored). Shared by memory backends that filter in
 * process. A `subjectId` filter needs the context's `subjectId`; a context
 * without one does not match it.
 */
export function matchesContextQuery(
  context: Context & { subjectId?: string },
  query: ContextQuery
): boolean {
  if (query.workflowId !== undefined && context.workflowId !== query.workflowId) {
    return false;
  }
  if (query.subjectId !== undefined && context.subjectId !== query.subjectId) {
    return false;
  }
  if (
    query.currentNodeId !== undefined &&
    context.currentNodeId !== query.currentNodeId
  ) {
    return false;
  }
  if (
    query.isCompleted !== undefined &&
    Boolean(context.isCompleted) !== query.isCompleted
  ) {
    return false;
  }
  const range = query.startedAt;
  if (range?.from !== undefined && !(context.startedAt >= range.from)) {
    return false;
  }
  if (range?.to !== undefined && !(context.startedAt < range.to)) {
    return false;
  }
  return true;
}

/** Sort key of a context in query order: startedAt, workflow, subject, instance. */
type ContextSortKey = [number, string, string, string];

function sortKey(context: SubjectContext): ContextSortKey {
  return [
    context.startedAt,
    context.workflowId,
    context.subjectId,
    context.instanceId,
  ];
}

function compareKeys(a: ContextSortKey, b: ContextSortKey): number {
  for (let i = 0; i < a.length; i++) {
    if (a[i] < b[i]) return -1;
    if (a[i] > b[i]) return 1;
  }
  return 0;
}

/** Encode an opaque cursor (base64url JSON). */
export function encodeContextCursor(value: unknown): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(JSON.stringify(value))) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Decode a cursor made by {@link encodeContextCursor}.
 * @throws Error when the cursor is malformed
 */
export function decodeContextCursor<T = unknown>(cursor: string): T {
  try {
    const binary = atob(cursor.replace(/-/g, "+").replace(/_/g, "/"));
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  } catch {
    throw new Error("Invalid context query cursor");
  }
}

/**
 * Filter, sort and page contexts in process according to a
 * {@link ContextQuery}. Memory backends that read candidates in bulk use it
 * to implement {@link WorkflowMemory.findContextsPage}; the cursor is a
 * keyset position (the last returned context's sort key), so a page stays
 * stable while contexts are added or removed.
 *
 * @param contexts - Candidate contexts (any order); filtered here
 * @param query - Filter and page
 */
export function pageContexts(
  contexts: SubjectContext[],
  query: ContextQuery
): ContextPage {
  const direction = query.order === "desc" ? -1 : 1;
  let items = contexts
    .filter((ctx) => matchesContextQuery(ctx, query))
    .sort((a, b) => direction * compareKeys(sortKey(a), sortKey(b)));

  if (query.cursor !== undefined) {
    const after = decodeContextCursor<{ k?: ContextSortKey }>(query.cursor).k;
    if (!Array.isArray(after) || after.length !== 4) {
      throw new Error("Invalid context query cursor");
    }
    items = items.filter(
      (ctx) => direction * compareKeys(sortKey(ctx), after) > 0
    );
  }

  if (query.limit === undefined || items.length <= query.limit) {
    return { items };
  }
  const page = items.slice(0, Math.max(0, query.limit));
  const last = page[page.length - 1];
  return {
    items: page,
    ...(last ? { nextCursor: encodeContextCursor({ k: sortKey(last) }) } : {}),
  };
}
