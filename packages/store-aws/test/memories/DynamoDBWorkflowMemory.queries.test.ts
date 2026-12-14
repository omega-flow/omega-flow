import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  PutCommand,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";
import type { Context } from "@omega-flow/types";
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBWorkflowMemory } from "../../src/memories/DynamoDBWorkflowMemory";

const ddbMock = mockClient(DynamoDBDocumentClient);
const TABLE = "test-contexts";
const WF_INDEX = "domainWorkflow-startedAt-index";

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
          "domainWorkflow = :domainWorkflow AND startedAt BETWEEN :startedFrom AND :startedTo",
        FilterExpression: "startedAt < :startedTo AND isCompleted = :isCompleted",
        ExpressionAttributeValues: {
          ":domainWorkflow": "acme#wf-1",
          ":startedFrom": 100,
          ":startedTo": 300,
          ":isCompleted": false,
        },
        ScanIndexForward: false,
        ExclusiveStartKey: undefined,
      });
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
});
