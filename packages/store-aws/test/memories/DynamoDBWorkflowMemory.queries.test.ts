import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  BatchGetCommand,
  DynamoDBDocumentClient,
  PutCommand,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";
import { encodeContextCursor } from "@omega-flow/engine";
import type { Context } from "@omega-flow/types";
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBWorkflowMemory } from "../../src/memories/DynamoDBWorkflowMemory";

const ddbMock = mockClient(DynamoDBDocumentClient);
const TABLE = "test-contexts";
const WF_INDEX = "domainWorkflow-startedAt-index";
const ACTIVE_INDEX = "activeWorkflow-startedAt-index";

/** A stored item as DynamoDB would return it. */
const item = (
  workflowId: string,
  subjectId: string,
  instanceId: string,
  startedAt: number,
  extra: Partial<Context> = {}
) => {
  const data: Context = {
    workflowId,
    instanceId,
    currentNodeId: "n1",
    nodeState: {},
    history: [],
    startedAt,
    isCompleted: false,
    ...extra,
  };
  return {
    contextKey: `acme#${workflowId}#${subjectId}`,
    instanceId,
    domain: "acme",
    subjectId,
    domainWorkflow: `acme#${workflowId}`,
    data,
    isCompleted: Boolean(data.isCompleted),
    startedAt,
    updatedAt: startedAt,
    version: 1,
  };
};

const ids = (items: { instanceId: string }[]) => items.map((c) => c.instanceId);

describe("DynamoDBWorkflowMemory instance queries", () => {
  beforeEach(() => ddbMock.reset());

  const memoryWith = (workflowIndexName?: string) =>
    new DynamoDBWorkflowMemory({
      client: new DynamoDBClient({}),
      tableName: TABLE,
      ...(workflowIndexName ? { workflowIndexName } : {}),
    });

  it("writes the domainWorkflow attribute on save", async () => {
    ddbMock.on(PutCommand).resolves({});
    await memoryWith().saveContext("acme", "wf-1", "user-1", item("wf-1", "user-1", "i1", 1).data);
    expect(ddbMock.commandCalls(PutCommand)[0].args[0].input.Item).toMatchObject({
      domainWorkflow: "acme#wf-1",
      startedAt: 1,
    });
  });

  describe("with the workflow GSI", () => {
    it("queries the GSI with a startedAt key condition, filters and order", async () => {
      ddbMock.on(QueryCommand).resolves({
        Items: [item("wf-1", "u2", "i2", 200), item("wf-1", "u1", "i1", 100)],
      });

      const page = await memoryWith(WF_INDEX).findContextsPage("acme", {
        workflowId: "wf-1",
        isCompleted: false,
        startedAt: { from: 100, to: 300 },
        order: "desc",
      });

      expect(ids(page.items)).toEqual(["i2", "i1"]);
      expect(page.items[0].subjectId).toBe("u2");
      expect(page.nextCursor).toBeUndefined();
      expect(ddbMock.commandCalls(QueryCommand)[0].args[0].input).toEqual({
        TableName: TABLE,
        IndexName: WF_INDEX,
        KeyConditionExpression:
          "domainWorkflow = :domainWorkflow AND startedAt BETWEEN :startedFrom AND :startedLast",
        // No filter on `startedAt`: DynamoDB rejects a filter on a key attribute.
        FilterExpression: "isCompleted = :isCompleted",
        ExpressionAttributeValues: {
          ":domainWorkflow": "acme#wf-1",
          ":startedFrom": 100,
          ":startedLast": 299,
          ":isCompleted": false,
        },
        ScanIndexForward: false,
        ExclusiveStartKey: undefined,
      });
    });

    it("reads nothing for an empty closed range", async () => {
      ddbMock.on(QueryCommand).resolves({ Items: [] });
      const memory = memoryWith(WF_INDEX);
      const page = await memory.findContextsPage("acme", {
        workflowId: "wf-1",
        startedAt: { from: 300, to: 300 },
      });
      expect(page.items).toEqual([]);
      expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(0);
    });

    it("uses one-sided key conditions for an open range", async () => {
      ddbMock.on(QueryCommand).resolves({ Items: [] });
      const memory = memoryWith(WF_INDEX);
      await memory.findContextsPage("acme", { workflowId: "wf-1", startedAt: { from: 5 } });
      await memory.findContextsPage("acme", { workflowId: "wf-1", startedAt: { to: 9 } });
      const [a, b] = ddbMock.commandCalls(QueryCommand).map((c) => c.args[0].input);
      expect(a.KeyConditionExpression).toBe(
        "domainWorkflow = :domainWorkflow AND startedAt >= :startedFrom"
      );
      expect(b.KeyConditionExpression).toBe(
        "domainWorkflow = :domainWorkflow AND startedAt < :startedTo"
      );
      expect(a.ScanIndexForward).toBe(true);
    });

    it("pages with Limit when nothing is filtered and continues from the cursor", async () => {
      ddbMock
        .on(QueryCommand)
        .resolvesOnce({
          Items: [item("wf-1", "u1", "i1", 100), item("wf-1", "u2", "i2", 200)],
          LastEvaluatedKey: { opaque: true },
        })
        .resolvesOnce({ Items: [item("wf-1", "u3", "i3", 300)] });
      const memory = memoryWith(WF_INDEX);

      const first = await memory.findContextsPage("acme", { workflowId: "wf-1", limit: 2 });
      expect(ids(first.items)).toEqual(["i1", "i2"]);
      expect(first.nextCursor).toBeDefined();
      expect(ddbMock.commandCalls(QueryCommand)[0].args[0].input.Limit).toBe(2);

      const second = await memory.findContextsPage("acme", {
        workflowId: "wf-1",
        limit: 2,
        cursor: first.nextCursor,
      });
      expect(ids(second.items)).toEqual(["i3"]);
      expect(second.nextCursor).toBeUndefined();
      // The cursor is the last returned item's index + table key.
      expect(ddbMock.commandCalls(QueryCommand)[1].args[0].input.ExclusiveStartKey).toEqual({
        domainWorkflow: "acme#wf-1",
        startedAt: 200,
        contextKey: "acme#wf-1#u2",
        instanceId: "i2",
      });
    });

    it("with filters, reads on until the page is full and cuts mid-response", async () => {
      ddbMock
        .on(QueryCommand)
        .resolvesOnce({
          Items: [item("wf-1", "u1", "i1", 100)],
          LastEvaluatedKey: { k: 1 },
        })
        .resolvesOnce({
          Items: [
            item("wf-1", "u2", "i2", 200),
            item("wf-1", "u3", "i3", 300),
            item("wf-1", "u4", "i4", 400),
          ],
        });

      const page = await memoryWith(WF_INDEX).findContextsPage("acme", {
        workflowId: "wf-1",
        currentNodeId: "n1",
        limit: 2,
      });

      expect(ids(page.items)).toEqual(["i1", "i2"]);
      const calls = ddbMock.commandCalls(QueryCommand);
      expect(calls).toHaveLength(2);
      expect(calls[0].args[0].input.Limit).toBeUndefined();
      expect(calls[1].args[0].input.ExclusiveStartKey).toEqual({ k: 1 });
      expect(page.nextCursor).toBeDefined();

      ddbMock.reset();
      ddbMock.on(QueryCommand).resolves({ Items: [] });
      await memoryWith(WF_INDEX).findContextsPage("acme", {
        workflowId: "wf-1",
        currentNodeId: "n1",
        limit: 2,
        cursor: page.nextCursor,
      });
      expect(ddbMock.commandCalls(QueryCommand)[0].args[0].input.ExclusiveStartKey).toMatchObject({
        instanceId: "i2",
        startedAt: 200,
      });
    });

    it("rejects a cursor of another workflow or of the in-process mode", async () => {
      ddbMock.on(QueryCommand).resolves({
        Items: [item("wf-1", "u1", "i1", 1), item("wf-1", "u2", "i2", 2)],
        LastEvaluatedKey: { k: 1 },
      });
      const memory = memoryWith(WF_INDEX);
      const { nextCursor } = await memory.findContextsPage("acme", { workflowId: "wf-1", limit: 1 });
      await expect(
        memory.findContextsPage("acme", { workflowId: "wf-2", cursor: nextCursor })
      ).rejects.toThrow(/cursor/);

      ddbMock.reset();
      ddbMock.on(QueryCommand).resolves({
        Items: [item("wf-1", "u1", "i1", 1), item("wf-1", "u2", "i2", 2)],
      });
      const inProcess = await memoryWith().findContextsPage("acme", { workflowId: "wf-1", limit: 1 });
      await expect(
        memory.findContextsPage("acme", { workflowId: "wf-1", cursor: inProcess.nextCursor })
      ).rejects.toThrow(/cursor/);
    });
  });

  describe("without the workflow GSI", () => {
    it("falls back to the domain partition with startedAt filters and pages in process", async () => {
      ddbMock.on(QueryCommand).resolves({
        Items: [
          item("wf-1", "u2", "i3", 300),
          item("wf-1", "u1", "i1", 100),
          item("wf-1", "u1", "i2", 200),
        ],
      });
      const memory = memoryWith();

      const first = await memory.findContextsPage("acme", {
        workflowId: "wf-1",
        startedAt: { from: 100, to: 1000 },
        limit: 2,
      });

      expect(ids(first.items)).toEqual(["i1", "i2"]);
      expect(ddbMock.commandCalls(QueryCommand)[0].args[0].input).toMatchObject({
        IndexName: "domain-subjectId-index",
        KeyConditionExpression: "#domain = :domain",
        FilterExpression:
          "begins_with(contextKey, :workflowPrefix) AND startedAt >= :startedFrom AND startedAt < :startedTo",
      });

      const second = await memory.findContextsPage("acme", {
        workflowId: "wf-1",
        startedAt: { from: 100, to: 1000 },
        limit: 2,
        cursor: first.nextCursor,
      });
      expect(ids(second.items)).toEqual(["i3"]);
      expect(second.nextCursor).toBeUndefined();
    });

    it("a subject query uses the subject GSI key", async () => {
      ddbMock.on(QueryCommand).resolves({
        Items: [item("wf-2", "u1", "b", 2), item("wf-1", "u1", "a", 1)],
      });
      const page = await memoryWith(WF_INDEX).findContextsPage("acme", {
        subjectId: "u1",
        order: "desc",
      });
      expect(ids(page.items)).toEqual(["b", "a"]);
      expect(page.items[0].subjectId).toBe("u1");
      expect(ddbMock.commandCalls(QueryCommand)[0].args[0].input).toMatchObject({
        IndexName: "domain-subjectId-index",
        KeyConditionExpression: "#domain = :domain AND subjectId = :subjectId",
        ExpressionAttributeValues: { ":domain": "acme", ":subjectId": "u1" },
      });
    });

    it("workflow + subject reads the base table partition", async () => {
      ddbMock.on(QueryCommand).resolves({
        Items: [item("wf-1", "u1", "a", 1, { isCompleted: true }), item("wf-1", "u1", "b", 2)],
      });
      const page = await memoryWith(WF_INDEX).findContextsPage("acme", {
        workflowId: "wf-1",
        subjectId: "u1",
        isCompleted: false,
      });
      expect(ids(page.items)).toEqual(["b"]);
      const input = ddbMock.commandCalls(QueryCommand)[0].args[0].input;
      expect(input.IndexName).toBeUndefined();
      expect(input.ExpressionAttributeValues).toEqual({ ":contextKey": "acme#wf-1#u1" });
    });
  });

  describe("with the active-instances GSI", () => {
    const activeMemory = (withWorkflowIndex = true) =>
      new DynamoDBWorkflowMemory({
        client: new DynamoDBClient({}),
        tableName: TABLE,
        activeIndexName: ACTIVE_INDEX,
        ...(withWorkflowIndex ? { workflowIndexName: WF_INDEX } : {}),
      });

    /** An item of the sparse index: keys plus the INCLUDE projection. */
    const indexItem = (subjectId: string, instanceId: string, startedAt: number, node = "n1") => ({
      activeWorkflow: "acme#wf-1",
      startedAt,
      contextKey: `acme#wf-1#${subjectId}`,
      instanceId,
      subjectId,
      currentNodeId: node,
    });

    /** BatchGet answers with the full items of the requested keys. */
    const serveBatchGet = (store: ReturnType<typeof item>[]) =>
      ddbMock.on(BatchGetCommand).callsFake((input) => {
        const keys = input.RequestItems[TABLE].Keys as { contextKey: string; instanceId: string }[];
        return {
          Responses: {
            [TABLE]: store.filter((it) =>
              keys.some((k) => k.contextKey === it.contextKey && k.instanceId === it.instanceId)
            ),
          },
        };
      });

    it("writes activeWorkflow and currentNodeId only for an active context", async () => {
      ddbMock.on(PutCommand).resolves({});
      const memory = activeMemory();
      await memory.saveContext("acme", "wf-1", "u1", item("wf-1", "u1", "i1", 1, { currentNodeId: "wait" }).data);
      await memory.saveContext(
        "acme",
        "wf-1",
        "u1",
        item("wf-1", "u1", "i1", 1, { isCompleted: true, version: 1 }).data
      );
      const [active, completed] = ddbMock.commandCalls(PutCommand).map((c) => c.args[0].input.Item!);
      expect(active).toMatchObject({ activeWorkflow: "acme#wf-1", currentNodeId: "wait" });
      expect(completed).not.toHaveProperty("activeWorkflow");
      expect(completed).not.toHaveProperty("currentNodeId");
      expect(completed.domainWorkflow).toBe("acme#wf-1");
    });

    it("writes the attributes even without the index configured", async () => {
      ddbMock.on(PutCommand).resolves({});
      await memoryWith().saveContext("acme", "wf-1", "u1", item("wf-1", "u1", "i1", 1).data);
      expect(ddbMock.commandCalls(PutCommand)[0].args[0].input.Item).toMatchObject({
        activeWorkflow: "acme#wf-1",
        currentNodeId: "n1",
      });
    });

    it("queries the sparse index, filters the node there and batch-gets the page", async () => {
      ddbMock.on(QueryCommand).resolves({
        Items: [indexItem("u2", "i2", 200, "n2"), indexItem("u1", "i1", 100, "n2")],
      });
      serveBatchGet([
        item("wf-1", "u1", "i1", 100, { currentNodeId: "n2" }),
        item("wf-1", "u2", "i2", 200, { currentNodeId: "n2" }),
      ]);

      const page = await activeMemory().findContextsPage("acme", {
        workflowId: "wf-1",
        isCompleted: false,
        currentNodeId: "n2",
        startedAt: { from: 100 },
        order: "desc",
      });

      // Index order is kept, whatever order BatchGet answers in.
      expect(ids(page.items)).toEqual(["i2", "i1"]);
      expect(page.items[0].subjectId).toBe("u2");
      expect(page.nextCursor).toBeUndefined();
      expect(ddbMock.commandCalls(QueryCommand)[0].args[0].input).toEqual({
        TableName: TABLE,
        IndexName: ACTIVE_INDEX,
        KeyConditionExpression: "activeWorkflow = :activeWorkflow AND startedAt >= :startedFrom",
        FilterExpression: "currentNodeId = :currentNodeId",
        ExpressionAttributeValues: {
          ":activeWorkflow": "acme#wf-1",
          ":startedFrom": 100,
          ":currentNodeId": "n2",
        },
        ScanIndexForward: false,
        ExclusiveStartKey: undefined,
      });
      expect(ddbMock.commandCalls(BatchGetCommand)[0].args[0].input).toEqual({
        RequestItems: {
          [TABLE]: {
            Keys: [
              { contextKey: "acme#wf-1#u2", instanceId: "i2" },
              { contextKey: "acme#wf-1#u1", instanceId: "i1" },
            ],
          },
        },
      });
    });

    it("pages natively with Limit and an index cursor", async () => {
      ddbMock
        .on(QueryCommand)
        .resolvesOnce({
          Items: [indexItem("u1", "i1", 100), indexItem("u2", "i2", 200)],
          LastEvaluatedKey: { opaque: true },
        })
        .resolvesOnce({ Items: [indexItem("u3", "i3", 300)] });
      serveBatchGet([
        item("wf-1", "u1", "i1", 100),
        item("wf-1", "u2", "i2", 200),
        item("wf-1", "u3", "i3", 300),
      ]);
      const memory = activeMemory();
      const query = { workflowId: "wf-1", isCompleted: false, limit: 2 } as const;

      const first = await memory.findContextsPage("acme", query);
      expect(ids(first.items)).toEqual(["i1", "i2"]);
      expect(ddbMock.commandCalls(QueryCommand)[0].args[0].input.Limit).toBe(2);

      const second = await memory.findContextsPage("acme", { ...query, cursor: first.nextCursor });
      expect(ids(second.items)).toEqual(["i3"]);
      expect(second.nextCursor).toBeUndefined();
      expect(ddbMock.commandCalls(QueryCommand)[1].args[0].input.ExclusiveStartKey).toEqual({
        activeWorkflow: "acme#wf-1",
        startedAt: 200,
        contextKey: "acme#wf-1#u2",
        instanceId: "i2",
      });

      // A workflow-index cursor is not valid on the active index.
      await expect(
        memory.findContextsPage("acme", { ...query, cursor: encodeContextCursor({ g: { domainWorkflow: "acme#wf-1" } }) })
      ).rejects.toThrow(/cursor/);
    });

    it("leaves out contexts that completed, moved or vanished between the two reads", async () => {
      ddbMock.on(QueryCommand).resolves({
        Items: [indexItem("u1", "i1", 100), indexItem("u2", "i2", 200), indexItem("u3", "i3", 300), indexItem("u4", "i4", 400)],
      });
      serveBatchGet([
        item("wf-1", "u1", "i1", 100, { isCompleted: true }),
        item("wf-1", "u2", "i2", 200, { currentNodeId: "n9" }),
        item("wf-1", "u4", "i4", 400),
      ]);
      const page = await activeMemory().findContexts("acme", {
        workflowId: "wf-1",
        isCompleted: false,
        currentNodeId: "n1",
      });
      expect(ids(page)).toEqual(["i4"]);
    });

    it("batch-gets at most 100 keys per call and retries unprocessed keys", async () => {
      const many = Array.from({ length: 150 }, (_, i) => indexItem(`u${i}`, `i${i}`, i));
      ddbMock.on(QueryCommand).resolves({ Items: many });
      const store = many.map((m) => item("wf-1", m.subjectId, m.instanceId, m.startedAt));
      let calls = 0;
      ddbMock.on(BatchGetCommand).callsFake((input) => {
        calls++;
        const keys = input.RequestItems[TABLE].Keys as { contextKey: string; instanceId: string }[];
        // First call: answer half, leave the rest unprocessed.
        const answered = calls === 1 ? keys.slice(0, 50) : keys;
        return {
          Responses: {
            [TABLE]: store.filter((it) => answered.some((k) => k.instanceId === it.instanceId)),
          },
          ...(calls === 1 ? { UnprocessedKeys: { [TABLE]: { Keys: keys.slice(50) } } } : {}),
        };
      });

      const found = await activeMemory().findContexts("acme", { workflowId: "wf-1", isCompleted: false });

      expect(found).toHaveLength(150);
      expect(ids(found)).toEqual(many.map((m) => m.instanceId));
      const sizes = ddbMock
        .commandCalls(BatchGetCommand)
        .map((c) => c.args[0].input.RequestItems![TABLE].Keys!.length);
      expect(sizes).toEqual([100, 50, 50]);
    });

    it("other queries keep using the workflow index", async () => {
      ddbMock.on(QueryCommand).resolves({ Items: [] });
      const memory = activeMemory();
      await memory.findContextsPage("acme", { workflowId: "wf-1", isCompleted: true });
      await memory.findContextsPage("acme", { workflowId: "wf-1" });
      for (const call of ddbMock.commandCalls(QueryCommand)) {
        expect(call.args[0].input.IndexName).toBe(WF_INDEX);
      }
      expect(ddbMock.commandCalls(BatchGetCommand)).toHaveLength(0);
    });

    it("counts active contexts per node from the index alone", async () => {
      ddbMock
        .on(QueryCommand)
        .resolvesOnce({
          Items: [{ currentNodeId: "a" }, { currentNodeId: "b" }, { currentNodeId: "a" }],
          LastEvaluatedKey: { k: 1 },
        })
        .resolvesOnce({ Items: [{ currentNodeId: "a" }, {}] });

      expect(await activeMemory().countActiveContexts("acme", "wf-1")).toEqual({ a: 3, b: 1 });

      const calls = ddbMock.commandCalls(QueryCommand).map((c) => c.args[0].input);
      expect(calls[0]).toMatchObject({
        IndexName: ACTIVE_INDEX,
        KeyConditionExpression: "activeWorkflow = :activeWorkflow",
        ProjectionExpression: "currentNodeId",
        ExpressionAttributeValues: { ":activeWorkflow": "acme#wf-1" },
      });
      expect(calls[1].ExclusiveStartKey).toEqual({ k: 1 });
      expect(ddbMock.commandCalls(BatchGetCommand)).toHaveLength(0);
    });

    it("counts through the fallback query without the index", async () => {
      ddbMock.on(QueryCommand).resolves({
        Items: [
          item("wf-1", "u1", "i1", 1, { currentNodeId: "a" }),
          item("wf-1", "u2", "i2", 2, { currentNodeId: "a" }),
          item("wf-1", "u3", "i3", 3, { currentNodeId: "b", isCompleted: true }),
        ],
      });
      expect(await memoryWith(WF_INDEX).countActiveContexts("acme", "wf-1")).toEqual({ a: 2 });
      expect(ddbMock.commandCalls(QueryCommand)[0].args[0].input.IndexName).toBe(WF_INDEX);
    });
  });
});
