import {
  ConditionalCheckFailedException,
  type DynamoDBClient,
} from "@aws-sdk/client-dynamodb";
import {
  BatchGetCommand,
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  type ContextPage,
  type ContextQuery,
  type SubjectContext,
  type WorkflowMemory,
  decodeContextCursor,
  encodeContextCursor,
  matchesContextQuery,
  pageContexts,
} from "@omega-flow/engine";
import type { Context } from "@omega-flow/types";
import { OptimisticLockError } from "../errors";

export interface DynamoDBWorkflowMemoryConfig {
  client: DynamoDBClient;
  tableName: string;
  /**
   * Name of the GSI with `domain` as partition key and `subjectId` as sort key.
   * Required for `getAllContexts`, `getAllContextsForSubject` and
   * `findContexts`.
   * Defaults to `domain-subjectId-index`.
   */
  gsiName?: string;
  /**
   * Name of the optional GSI with `domainWorkflow` (S, `${domain}#${workflowId}`)
   * as partition key and `startedAt` (N) as sort key. When set,
   * `findContexts` / `findContextsPage` queries that name a `workflowId`
   * read only that workflow's contexts, already ordered by `startedAt`, and
   * page natively. When absent they read the domain partition of
   * {@link gsiName} and filter, sort and page in process.
   *
   * Every save writes the `domainWorkflow` attribute whether or not the
   * index exists. Contexts saved before 0.5.0 lack it until they are saved
   * again or backfilled; see the store-aws docs for the table change.
   */
  workflowIndexName?: string;
  /**
   * Name of the optional sparse GSI of active instances, with
   * `activeWorkflow` (S, `${domain}#${workflowId}`) as partition key and
   * `startedAt` (N) as sort key, projecting `subjectId` and `currentNodeId`
   * (INCLUDE). When set, `findContexts` / `findContextsPage` queries for the
   * active contexts of one workflow (`workflowId` + `isCompleted: false`)
   * read only active contexts: the index pages them (filtering
   * `currentNodeId` on its small items) and the page's full contexts are
   * fetched with BatchGetItem. `countActiveContexts` then reads the index
   * alone.
   *
   * Every save of an active context writes `activeWorkflow` and a top-level
   * `currentNodeId` whether or not the index exists; a completed context is
   * saved without them, so it drops out of the index. Contexts saved before
   * 0.7.0 lack them until they are saved again or backfilled: configure the
   * index only after the backfill; see the store-aws docs.
   */
  activeIndexName?: string;
  /**
   * Retention of completed instances, in seconds. When set, every save of a
   * completed context (`isCompleted: true`) writes {@link ttlAttributeName}
   * as epoch seconds `now + completedTtlSeconds`, so DynamoDB TTL removes the
   * item once that time passes (enable TTL on the table for that attribute).
   * Active contexts never get the attribute. Unset: contexts are kept forever.
   *
   * Note: a removed context no longer counts for `one_time` /
   * `every_rematch` frequency rules, so a `one_time` workflow may start again
   * for that subject after the retention period.
   */
  completedTtlSeconds?: number;
  /**
   * Name of the TTL attribute written for completed contexts (see
   * {@link completedTtlSeconds}). Defaults to `expiresAt`.
   */
  ttlAttributeName?: string;
}

interface ContextItem {
  contextKey: string;
  instanceId: string;
  domain: string;
  subjectId: string;
  /** `${domain}#${workflowId}`: partition key of the optional workflow GSI */
  domainWorkflow: string;
  /**
   * `${domain}#${workflowId}`, only while the context is active: partition
   * key of the optional sparse active-instances GSI
   */
  activeWorkflow?: string;
  /** Mirrored from `data.currentNodeId`, only while the context is active */
  currentNodeId?: string;
  data: Context;
  isCompleted: boolean;
  startedAt: number;
  updatedAt: number;
  /**
   * Optimistic-lock version. Mirrored from `data.version`; incremented on every
   * save and used as the conditional-write guard. Starts at 1 for a new item.
   */
  version: number;
  /**
   * Unique per `saveContext` call. When the conditional write fails and the
   * stored item carries this very id, the write had already succeeded and the
   * SDK repeated it after losing the response.
   */
  saveId: string;
}

/** Whether the item that failed a conditional write is the one `saveId` wrote. */
function isOwnWrite(
  err: ConditionalCheckFailedException,
  saveId: string
): boolean {
  // The error is not unmarshalled by the document client: `saveId` is an
  // attribute value (`{ S }`).
  const stored: unknown = err.Item?.saveId;
  return (
    stored === saveId ||
    (typeof stored === "object" &&
      stored !== null &&
      (stored as { S?: string }).S === saveId)
  );
}

/**
 * DynamoDB-backed implementation of WorkflowMemory.
 *
 * Table layout (dedicated contexts table):
 *   contextKey (pk) = `${domain}#${workflowId}#${subjectId}`
 *   instanceId (sk) = workflow instance id
 *   domain = tenant identifier (denormalised for GSI)
 *   subjectId = subject identifier (denormalised for GSI)
 *   data = full Context JSON
 *   isCompleted, startedAt = mirrored from Context for filtering/sorting
 *   updatedAt = epoch ms, set on every save
 *
 *   domainWorkflow = `${domain}#${workflowId}` (for the optional workflow GSI)
 *   activeWorkflow = `${domain}#${workflowId}`, currentNodeId = mirrored from
 *     Context — both only while the context is active (sparse active GSI)
 *
 * GSI (domain-subjectId-index):
 *   domain (pk), subjectId (sk) — enables getAllContexts, getAllContextsForSubject
 *   and findContexts queries.
 *
 * Optional GSI (`workflowIndexName`, e.g. `domainWorkflow-startedAt-index`):
 *   domainWorkflow (pk), startedAt (sk) — paginated, time-ordered instance
 *   lists of one workflow.
 *
 * Optional sparse GSI (`activeIndexName`, e.g. `activeWorkflow-startedAt-index`):
 *   activeWorkflow (pk), startedAt (sk), INCLUDE subjectId, currentNodeId —
 *   holds only active contexts: active-instance lists and per-node counts
 *   that do not read completed contexts.
 *
 * Assumes domain / workflowId / subjectId do not contain '#'.
 */
export class DynamoDBWorkflowMemory implements WorkflowMemory {
  private docClient: DynamoDBDocumentClient;
  private tableName: string;
  private gsiName: string;
  private workflowIndexName?: string;
  private activeIndexName?: string;
  private completedTtlSeconds?: number;
  private ttlAttributeName: string;

  constructor(config: DynamoDBWorkflowMemoryConfig) {
    this.docClient = DynamoDBDocumentClient.from(config.client, {
      // Contexts/items may carry optional fields set to undefined (e.g. a
      // cleared context.subscriptions); drop them instead of throwing.
      marshallOptions: { removeUndefinedValues: true },
    });
    this.tableName = config.tableName;
    this.gsiName = config.gsiName ?? "domain-subjectId-index";
    this.workflowIndexName = config.workflowIndexName;
    this.activeIndexName = config.activeIndexName;
    this.completedTtlSeconds =
      config.completedTtlSeconds && config.completedTtlSeconds > 0
        ? Math.floor(config.completedTtlSeconds)
        : undefined;
    this.ttlAttributeName = config.ttlAttributeName ?? "expiresAt";
  }

  private buildContextKey(
    domain: string,
    workflowId: string,
    subjectId: string
  ): string {
    return `${domain}#${workflowId}#${subjectId}`;
  }

  async getContexts(
    domain: string,
    workflowId: string,
    subjectId: string
  ): Promise<Context[]> {
    const contextKey = this.buildContextKey(domain, workflowId, subjectId);
    const contexts: Context[] = [];
    let lastKey: Record<string, unknown> | undefined;

    do {
      const result = await this.docClient.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: "contextKey = :contextKey",
          ExpressionAttributeValues: { ":contextKey": contextKey },
          ExclusiveStartKey: lastKey,
        })
      );
      for (const item of result.Items ?? []) {
        contexts.push((item as ContextItem).data);
      }
      lastKey = result.LastEvaluatedKey;
    } while (lastKey);

    return contexts;
  }

  /**
   * Persist a context with an optimistic-lock guard.
   *
   * The guard compares the stored item's `version` against the version that was
   * read into `context` (round-tripped through the engine). A concurrent writer
   * that already bumped the version makes the conditional write fail and a
   * {@link OptimisticLockError} is thrown — the caller should re-read and retry.
   * `version` is incremented on every successful save (a brand-new item, with
   * no stored version, is accepted via `attribute_not_exists`).
   *
   * A write that succeeded but whose response was lost is recognised when the
   * SDK repeats it, and counts as saved. A `ValidationException` (e.g. an item
   * over 400 KB) is rethrown with `retryable: false`: the same context would
   * be refused again, so the engine does not ask for a redelivery.
   */
  async saveContext(
    domain: string,
    workflowId: string,
    subjectId: string,
    context: Context
  ): Promise<void> {
    // Version we read; `undefined`/0 means the instance was never persisted.
    const expectedVersion = context.version ?? 0;
    const nextVersion = expectedVersion + 1;
    const saveId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;

    const item: ContextItem & Record<string, unknown> = {
      contextKey: this.buildContextKey(domain, workflowId, subjectId),
      instanceId: context.instanceId,
      domain,
      subjectId,
      domainWorkflow: `${domain}#${workflowId}`,
      // Mirror the new version into the persisted context so the next read
      // hands the engine the current version to round-trip back here.
      data: { ...context, version: nextVersion },
      isCompleted: !!context.isCompleted,
      startedAt: context.startedAt,
      updatedAt: Date.now(),
      version: nextVersion,
      saveId,
    };
    if (!context.isCompleted) {
      // Sparse active-instances GSI: a completed context is saved without
      // these, and the Put replaces the whole item, so it leaves the index.
      item.activeWorkflow = `${domain}#${workflowId}`;
      item.currentNodeId = context.currentNodeId ?? undefined;
    }
    if (this.completedTtlSeconds && context.isCompleted) {
      item[this.ttlAttributeName] =
        Math.floor(Date.now() / 1000) + this.completedTtlSeconds;
    }

    try {
      await this.docClient.send(
        new PutCommand({
          TableName: this.tableName,
          Item: item,
          // `version` is a DynamoDB reserved word -> alias it.
          ConditionExpression:
            "attribute_not_exists(#version) OR #version = :expected",
          ExpressionAttributeNames: { "#version": "version" },
          ExpressionAttributeValues: { ":expected": expectedVersion },
          ReturnValuesOnConditionCheckFailure: "ALL_OLD",
        })
      );
    } catch (err) {
      if (err instanceof ConditionalCheckFailedException) {
        if (isOwnWrite(err, saveId)) {
          return;
        }
        throw new OptimisticLockError(
          domain,
          workflowId,
          subjectId,
          context.instanceId
        );
      }
      if (err instanceof Error && err.name === "ValidationException") {
        throw Object.assign(err, { retryable: false });
      }
      throw err;
    }
  }

  async deleteContext(
    domain: string,
    workflowId: string,
    subjectId: string,
    instanceId: string
  ): Promise<void> {
    await this.docClient.send(
      new DeleteCommand({
        TableName: this.tableName,
        Key: {
          contextKey: this.buildContextKey(domain, workflowId, subjectId),
          instanceId,
        },
      })
    );
  }

  /**
   * Fetch a single Context by instance id.
   */
  async getContext(
    domain: string,
    workflowId: string,
    subjectId: string,
    instanceId: string
  ): Promise<Context | null> {
    const result = await this.docClient.send(
      new GetCommand({
        TableName: this.tableName,
        Key: {
          contextKey: this.buildContextKey(domain, workflowId, subjectId),
          instanceId,
        },
      })
    );
    if (!result.Item) {
      return null;
    }
    return (result.Item as ContextItem).data;
  }

  /**
   * List all contexts for a given subject across all workflows in a domain.
   * Uses the `domain-subjectId-index` GSI.
   */
  async getAllContextsForSubject(
    domain: string,
    subjectId: string
  ): Promise<Context[]> {
    const contexts: Context[] = [];
    let lastKey: Record<string, unknown> | undefined;

    do {
      const result = await this.docClient.send(
        new QueryCommand({
          TableName: this.tableName,
          IndexName: this.gsiName,
          KeyConditionExpression: "#domain = :domain AND subjectId = :subjectId",
          ExpressionAttributeNames: { "#domain": "domain" },
          ExpressionAttributeValues: { ":domain": domain, ":subjectId": subjectId },
          ExclusiveStartKey: lastKey,
        })
      );
      for (const item of result.Items ?? []) {
        contexts.push((item as ContextItem).data);
      }
      lastKey = result.LastEvaluatedKey;
    } while (lastKey);

    return contexts;
  }

  /**
   * List all contexts across all subjects and workflows in a domain.
   * Uses the `domain-subjectId-index` GSI.
   * Returns contexts annotated with `subjectId`.
   */
  async getAllContexts(
    domain: string
  ): Promise<Array<Context & { subjectId: string }>> {
    const contexts: Array<Context & { subjectId: string }> = [];
    let lastKey: Record<string, unknown> | undefined;

    do {
      const result = await this.docClient.send(
        new QueryCommand({
          TableName: this.tableName,
          IndexName: this.gsiName,
          KeyConditionExpression: "#domain = :domain",
          ExpressionAttributeNames: { "#domain": "domain" },
          ExpressionAttributeValues: { ":domain": domain },
          ExclusiveStartKey: lastKey,
        })
      );
      for (const item of result.Items ?? []) {
        const ci = item as ContextItem;
        contexts.push({ ...ci.data, subjectId: ci.subjectId });
      }
      lastKey = result.LastEvaluatedKey;
    } while (lastKey);

    return contexts;
  }

  /**
   * Find contexts across all subjects of a domain (`WorkflowMemory.findContexts`):
   * the items of {@link findContextsPage} (one page when `limit` is given,
   * otherwise every match).
   */
  async findContexts(
    domain: string,
    query: ContextQuery
  ): Promise<SubjectContext[]> {
    return (await this.findContextsPage(domain, query)).items;
  }

  /**
   * One page of contexts matching a {@link ContextQuery}, ordered by
   * `startedAt`, with the cursor of the next page.
   *
   * How it reads, by query:
   * - `workflowId` + `subjectId`: the base table partition of that workflow
   *   and subject;
   * - `workflowId` + `isCompleted: false` with `activeIndexName` configured:
   *   the sparse active-instances GSI (only active contexts are read), key
   *   condition on `startedAt`, `currentNodeId` filtered on the index items,
   *   native paging; the page's full contexts come from BatchGetItem;
   * - `workflowId` with `workflowIndexName` configured: the workflow GSI,
   *   key condition on `startedAt`, filters for the rest, native paging
   *   (reads stop once the page is full);
   * - `subjectId`: the `domain-subjectId-index` for that subject;
   * - otherwise: the whole domain partition of `domain-subjectId-index`,
   *   narrowed by a filter expression (saves transfer, not read capacity).
   *
   * All but the two GSIs read every match and sort and page in process.
   * A cursor is only valid for the same query on the same configuration.
   */
  async findContextsPage(
    domain: string,
    query: ContextQuery
  ): Promise<ContextPage> {
    if (query.workflowId !== undefined && query.subjectId !== undefined) {
      const contexts = await this.getContexts(
        domain,
        query.workflowId,
        query.subjectId
      );
      return pageContexts(
        contexts.map((ctx) => ({ ...ctx, subjectId: query.subjectId! })),
        query
      );
    }
    if (
      query.workflowId !== undefined &&
      query.isCompleted === false &&
      this.activeIndexName
    ) {
      return this.queryActiveIndex(
        domain,
        query.workflowId,
        this.activeIndexName,
        query
      );
    }
    if (query.workflowId !== undefined && this.workflowIndexName) {
      return this.queryWorkflowIndex(
        domain,
        query.workflowId,
        this.workflowIndexName,
        query
      );
    }
    if (query.subjectId !== undefined) {
      const contexts = await this.getAllContextsForSubject(
        domain,
        query.subjectId
      );
      return pageContexts(
        contexts.map((ctx) => ({ ...ctx, subjectId: query.subjectId! })),
        query
      );
    }
    return pageContexts(await this.scanDomain(domain, query), query);
  }

  /**
   * Read the domain partition of the `domain-subjectId-index`, narrowed with
   * a filter expression (`contextKey` prefix for the workflow, `isCompleted`,
   * `data.currentNodeId`, `startedAt`). The whole partition is read: fine for
   * an occasional admin action but not for the event path.
   */
  private async scanDomain(
    domain: string,
    query: ContextQuery
  ): Promise<SubjectContext[]> {
    const filters: string[] = [];
    const names: Record<string, string> = { "#domain": "domain" };
    const values: Record<string, unknown> = { ":domain": domain };

    if (query.workflowId !== undefined) {
      filters.push("begins_with(contextKey, :workflowPrefix)");
      values[":workflowPrefix"] = `${domain}#${query.workflowId}#`;
    }
    this.addCommonFilters(query, filters, names, values, true);

    const contexts: SubjectContext[] = [];
    let lastKey: Record<string, unknown> | undefined;

    do {
      const result = await this.docClient.send(
        new QueryCommand({
          TableName: this.tableName,
          IndexName: this.gsiName,
          KeyConditionExpression: "#domain = :domain",
          ...(filters.length > 0
            ? { FilterExpression: filters.join(" AND ") }
            : {}),
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values,
          ExclusiveStartKey: lastKey,
        })
      );
      for (const item of result.Items ?? []) {
        const ci = item as ContextItem;
        // Re-check in process: authoritative for any backend quirk (e.g. a
        // context saved before isCompleted was mirrored on the item).
        if (matchesContextQuery({ ...ci.data, subjectId: ci.subjectId }, query)) {
          contexts.push({ ...ci.data, subjectId: ci.subjectId });
        }
      }
      lastKey = result.LastEvaluatedKey;
    } while (lastKey);

    return contexts;
  }

  /**
   * Filter clauses shared by the domain scan and the workflow GSI:
   * `isCompleted`, `data.currentNodeId` and (for the scan, where it is not a
   * key) the `startedAt` range.
   */
  private addCommonFilters(
    query: ContextQuery,
    filters: string[],
    names: Record<string, string>,
    values: Record<string, unknown>,
    withStartedAt: boolean
  ): void {
    if (query.isCompleted !== undefined) {
      filters.push("isCompleted = :isCompleted");
      values[":isCompleted"] = query.isCompleted;
    }
    if (query.currentNodeId !== undefined) {
      filters.push("#data.#currentNodeId = :currentNodeId");
      names["#data"] = "data";
      names["#currentNodeId"] = "currentNodeId";
      values[":currentNodeId"] = query.currentNodeId;
    }
    if (withStartedAt && query.startedAt?.from !== undefined) {
      filters.push("startedAt >= :startedFrom");
      values[":startedFrom"] = query.startedAt.from;
    }
    if (withStartedAt && query.startedAt?.to !== undefined) {
      filters.push("startedAt < :startedTo");
      values[":startedTo"] = query.startedAt.to;
    }
  }

  /**
   * Page through the workflow GSI (`domainWorkflow` + `startedAt`), whose
   * items carry the full context.
   */
  private async queryWorkflowIndex(
    domain: string,
    workflowId: string,
    indexName: string,
    query: ContextQuery
  ): Promise<ContextPage> {
    const names: Record<string, string> = {};
    const values: Record<string, unknown> = {};
    const filters: string[] = [];
    this.addCommonFilters(query, filters, names, values, false);

    const { items, nextCursor } = await this.queryIndexPage({
      indexName,
      partitionKey: "domainWorkflow",
      partitionValue: `${domain}#${workflowId}`,
      cursorTag: "g",
      query,
      filters,
      names,
      values,
      accept: (ci) =>
        matchesContextQuery({ ...ci.data, subjectId: ci.subjectId }, query),
    });
    return {
      items: items.map((ci) => ({ ...ci.data, subjectId: ci.subjectId })),
      ...(nextCursor !== undefined ? { nextCursor } : {}),
    };
  }

  /**
   * Page through the sparse active-instances GSI (`activeWorkflow` +
   * `startedAt`), which holds only active contexts and projects
   * `subjectId` / `currentNodeId`; the page's full contexts are then fetched
   * from the table. A context that completed or moved off the node between
   * the two reads is left out, so a page may come back short.
   */
  private async queryActiveIndex(
    domain: string,
    workflowId: string,
    indexName: string,
    query: ContextQuery
  ): Promise<ContextPage> {
    const names: Record<string, string> = {};
    const values: Record<string, unknown> = {};
    const filters: string[] = [];
    if (query.currentNodeId !== undefined) {
      filters.push("currentNodeId = :currentNodeId");
      values[":currentNodeId"] = query.currentNodeId;
    }

    const { items, nextCursor } = await this.queryIndexPage({
      indexName,
      partitionKey: "activeWorkflow",
      partitionValue: `${domain}#${workflowId}`,
      cursorTag: "a",
      query,
      filters,
      names,
      values,
      accept: (ci) =>
        (query.currentNodeId === undefined ||
          ci.currentNodeId === query.currentNodeId) &&
        (query.startedAt?.from === undefined ||
          ci.startedAt >= query.startedAt.from) &&
        (query.startedAt?.to === undefined || ci.startedAt < query.startedAt.to),
    });

    const full = await this.batchGetItems(
      items.map((ci) => ({ contextKey: ci.contextKey, instanceId: ci.instanceId }))
    );
    const contexts: SubjectContext[] = [];
    for (const ci of items) {
      const stored = full.get(`${ci.contextKey}\u0000${ci.instanceId}`);
      if (!stored) {
        continue;
      }
      const context = { ...stored.data, subjectId: stored.subjectId };
      if (matchesContextQuery(context, query)) {
        contexts.push(context);
      }
    }
    return {
      items: contexts,
      ...(nextCursor !== undefined ? { nextCursor } : {}),
    };
  }

  /**
   * One page of a GSI keyed by `partitionKey` + `startedAt`: key condition
   * on the partition and the `startedAt` range, the given filters,
   * `ScanIndexForward` from `order`. Reads on until `limit` items passed
   * `accept`, and returns them with a cursor carrying the last returned
   * item's index and table keys (the next query's `ExclusiveStartKey`).
   */
  private async queryIndexPage(options: {
    indexName: string;
    partitionKey: "domainWorkflow" | "activeWorkflow";
    partitionValue: string;
    cursorTag: "g" | "a";
    query: ContextQuery;
    filters: string[];
    names: Record<string, string>;
    values: Record<string, unknown>;
    accept: (item: ContextItem) => boolean;
  }): Promise<{ items: ContextItem[]; nextCursor?: string }> {
    const { indexName, partitionKey, partitionValue, cursorTag, query, accept } =
      options;
    const filters = [...options.filters];
    const names = { ...options.names };
    const values: Record<string, unknown> = {
      [`:${partitionKey}`]: partitionValue,
      ...options.values,
    };

    let keyCondition = `${partitionKey} = :${partitionKey}`;
    const { from, to } = query.startedAt ?? {};
    if (from !== undefined && to !== undefined) {
      // BETWEEN is inclusive on both ends and `to` is exclusive. `startedAt`
      // is a key of the index, so DynamoDB refuses it in a filter expression:
      // end the range at the last whole millisecond before `to` instead.
      const last = Math.ceil(to) - 1;
      if (last < from) {
        return { items: [] };
      }
      keyCondition += " AND startedAt BETWEEN :startedFrom AND :startedLast";
      values[":startedFrom"] = from;
      values[":startedLast"] = last;
    } else if (from !== undefined) {
      keyCondition += " AND startedAt >= :startedFrom";
      values[":startedFrom"] = from;
    } else if (to !== undefined) {
      keyCondition += " AND startedAt < :startedTo";
      values[":startedTo"] = to;
    }

    let exclusiveStartKey: Record<string, unknown> | undefined;
    if (query.cursor !== undefined) {
      const decoded = decodeContextCursor<Record<string, Record<string, unknown>>>(
        query.cursor
      );
      const key = decoded?.[cursorTag];
      if (!key || key[partitionKey] !== partitionValue) {
        throw new Error("Invalid context query cursor");
      }
      exclusiveStartKey = key;
    }

    const limit = query.limit;
    const items: ContextItem[] = [];
    let lastItem: ContextItem | undefined;
    let more = false;

    do {
      const remaining = limit === undefined ? undefined : limit - items.length;
      const result = await this.docClient.send(
        new QueryCommand({
          TableName: this.tableName,
          IndexName: indexName,
          KeyConditionExpression: keyCondition,
          ...(filters.length > 0
            ? { FilterExpression: filters.join(" AND ") }
            : {}),
          ...(Object.keys(names).length > 0
            ? { ExpressionAttributeNames: names }
            : {}),
          ExpressionAttributeValues: values,
          ScanIndexForward: query.order !== "desc",
          // Without a filter every read item is returned: read just enough.
          ...(remaining !== undefined && filters.length === 0
            ? { Limit: remaining }
            : {}),
          ExclusiveStartKey: exclusiveStartKey,
        })
      );
      const page = (result.Items ?? []) as ContextItem[];
      let index = 0;
      for (; index < page.length; index++) {
        if (limit !== undefined && items.length >= limit) {
          break;
        }
        const ci = page[index];
        lastItem = ci;
        if (accept(ci)) {
          items.push(ci);
        }
      }
      exclusiveStartKey = result.LastEvaluatedKey;
      more = index < page.length || exclusiveStartKey !== undefined;
      if (limit !== undefined && items.length >= limit) {
        break;
      }
    } while (exclusiveStartKey);

    if (!more || !lastItem || limit === undefined) {
      return { items };
    }
    return {
      items,
      nextCursor: encodeContextCursor({
        [cursorTag]: {
          [partitionKey]: partitionValue,
          startedAt: lastItem.startedAt,
          contextKey: lastItem.contextKey,
          instanceId: lastItem.instanceId,
        },
      }),
    };
  }

  /**
   * Fetch full items by table key with BatchGetItem: up to 100 keys per call,
   * retrying `UnprocessedKeys` with backoff. Returns the found items keyed
   * by `contextKey` + NUL + `instanceId`; missing (deleted) items are absent.
   */
  private async batchGetItems(
    keys: Array<{ contextKey: string; instanceId: string }>
  ): Promise<Map<string, ContextItem>> {
    const found = new Map<string, ContextItem>();
    for (let start = 0; start < keys.length; start += BATCH_GET_MAX_KEYS) {
      let pending: Array<Record<string, unknown>> = keys.slice(
        start,
        start + BATCH_GET_MAX_KEYS
      );
      for (let attempt = 0; pending.length > 0; attempt++) {
        if (attempt > 0) {
          if (attempt > BATCH_GET_MAX_RETRIES) {
            throw new Error(
              `BatchGetItem left ${pending.length} keys unprocessed after ${BATCH_GET_MAX_RETRIES} retries`
            );
          }
          await sleep(Math.min(50 * 2 ** (attempt - 1), 1000));
        }
        const result = await this.docClient.send(
          new BatchGetCommand({
            RequestItems: { [this.tableName]: { Keys: pending } },
          })
        );
        for (const item of (result.Responses?.[this.tableName] ??
          []) as ContextItem[]) {
          found.set(`${item.contextKey}\u0000${item.instanceId}`, item);
        }
        pending = result.UnprocessedKeys?.[this.tableName]?.Keys ?? [];
      }
    }
    return found;
  }

  /**
   * Count the active contexts of a workflow per `currentNodeId`
   * (`WorkflowMemory.countActiveContexts`). With `activeIndexName`
   * configured this reads only the small items of the sparse active GSI;
   * without it, the active contexts found by {@link findContexts}.
   */
  async countActiveContexts(
    domain: string,
    workflowId: string
  ): Promise<Record<string, number>> {
    const counts: Record<string, number> = {};
    const add = (nodeId: string | null | undefined) => {
      if (nodeId) {
        counts[nodeId] = (counts[nodeId] ?? 0) + 1;
      }
    };

    if (!this.activeIndexName) {
      for (const ctx of await this.findContexts(domain, {
        workflowId,
        isCompleted: false,
      })) {
        add(ctx.currentNodeId);
      }
      return counts;
    }

    let lastKey: Record<string, unknown> | undefined;
    do {
      const result = await this.docClient.send(
        new QueryCommand({
          TableName: this.tableName,
          IndexName: this.activeIndexName,
          KeyConditionExpression: "activeWorkflow = :activeWorkflow",
          ProjectionExpression: "currentNodeId",
          ExpressionAttributeValues: {
            ":activeWorkflow": `${domain}#${workflowId}`,
          },
          ExclusiveStartKey: lastKey,
        })
      );
      for (const item of result.Items ?? []) {
        add((item as Pick<ContextItem, "currentNodeId">).currentNodeId);
      }
      lastKey = result.LastEvaluatedKey;
    } while (lastKey);
    return counts;
  }
}

/** BatchGetItem accepts at most 100 keys per call. */
const BATCH_GET_MAX_KEYS = 100;
/** Retries of `UnprocessedKeys` before a BatchGetItem gives up. */
const BATCH_GET_MAX_RETRIES = 8;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
