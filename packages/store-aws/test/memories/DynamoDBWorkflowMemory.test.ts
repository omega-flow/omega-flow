import {
  ConditionalCheckFailedException,
  DynamoDBClient,
} from "@aws-sdk/client-dynamodb";
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";
import type { Context } from "@omega-flow/types";
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBWorkflowMemory } from "../../src/memories/DynamoDBWorkflowMemory";
import { OptimisticLockError } from "../../src/errors";

const ddbMock = mockClient(DynamoDBDocumentClient);
const TABLE = "test-contexts";

const sampleContext: Context = {
  workflowId: "wf-1",
  instanceId: "inst-1",
  currentNodeId: "node-1",
  nodeState: { foo: "bar" },
  history: [{ time: 1000, type: "started" }],
  startedAt: 1000,
};

describe("DynamoDBWorkflowMemory", () => {
  let memory: DynamoDBWorkflowMemory;

  beforeEach(() => {
    ddbMock.reset();
    memory = new DynamoDBWorkflowMemory({
      client: new DynamoDBClient({}),
      tableName: TABLE,
    });
  });

  describe("getContexts", () => {
    it("queries with composite contextKey and returns contexts", async () => {
      ddbMock.on(QueryCommand).resolves({
        Items: [
          {
            contextKey: "acme#wf-1#user-1",
            instanceId: "inst-1",
            data: sampleContext,
            isCompleted: false,
            startedAt: 1000,
            updatedAt: 1000,
          },
        ],
      });

      const result = await memory.getContexts("acme", "wf-1", "user-1");

      expect(result).toEqual([sampleContext]);
      const calls = ddbMock.commandCalls(QueryCommand);
      expect(calls).toHaveLength(1);
      expect(calls[0].args[0].input).toMatchObject({
        TableName: TABLE,
        KeyConditionExpression: "contextKey = :contextKey",
        ExpressionAttributeValues: { ":contextKey": "acme#wf-1#user-1" },
      });
    });

    it("returns empty array when no items match", async () => {
      ddbMock.on(QueryCommand).resolves({});
      const result = await memory.getContexts("acme", "wf-1", "user-1");
      expect(result).toEqual([]);
    });

    it("paginates through multiple pages", async () => {
      const ctx2: Context = { ...sampleContext, instanceId: "inst-2" };
      ddbMock
        .on(QueryCommand)
        .resolvesOnce({
          Items: [
            {
              contextKey: "acme#wf-1#user-1",
              instanceId: "inst-1",
              data: sampleContext,
              isCompleted: false,
              startedAt: 1000,
              updatedAt: 1000,
            },
          ],
          LastEvaluatedKey: { contextKey: "acme#wf-1#user-1", instanceId: "inst-1" },
        })
        .resolvesOnce({
          Items: [
            {
              contextKey: "acme#wf-1#user-1",
              instanceId: "inst-2",
              data: ctx2,
              isCompleted: false,
              startedAt: 1000,
              updatedAt: 1000,
            },
          ],
        });

      const result = await memory.getContexts("acme", "wf-1", "user-1");

      expect(result.map((c) => c.instanceId)).toEqual(["inst-1", "inst-2"]);
      expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(2);
    });
  });

  describe("saveContext", () => {
    it("writes the context with mirrored attributes", async () => {
      ddbMock.on(PutCommand).resolves({});

      await memory.saveContext("acme", "wf-1", "user-1", sampleContext);

      const calls = ddbMock.commandCalls(PutCommand);
      expect(calls).toHaveLength(1);
      const input = calls[0].args[0].input;
      expect(input.TableName).toBe(TABLE);
      expect(input.Item).toMatchObject({
        contextKey: "acme#wf-1#user-1",
        instanceId: "inst-1",
        domain: "acme",
        subjectId: "user-1",
        data: sampleContext,
        isCompleted: false,
        startedAt: 1000,
      });
      expect(typeof input.Item?.updatedAt).toBe("number");
    });

    it("mirrors isCompleted=true when context is completed", async () => {
      ddbMock.on(PutCommand).resolves({});
      const completed: Context = { ...sampleContext, isCompleted: true };

      await memory.saveContext("acme", "wf-1", "user-1", completed);

      const calls = ddbMock.commandCalls(PutCommand);
      expect(calls[0].args[0].input.Item).toMatchObject({
        isCompleted: true,
      });
    });

    it("treats undefined isCompleted as false", async () => {
      ddbMock.on(PutCommand).resolves({});

      await memory.saveContext("acme", "wf-1", "user-1", sampleContext);

      const calls = ddbMock.commandCalls(PutCommand);
      expect(calls[0].args[0].input.Item?.isCompleted).toBe(false);
    });
  });

  describe("saveContext retention (completedTtlSeconds)", () => {
    const withTtl = (extra = {}) =>
      new DynamoDBWorkflowMemory({
        client: new DynamoDBClient({}),
        tableName: TABLE,
        completedTtlSeconds: 180 * 24 * 3600,
        ...extra,
      });

    it("writes expiresAt = now + ttl on a completed context", async () => {
      ddbMock.on(PutCommand).resolves({});
      const before = Math.floor(Date.now() / 1000);
      await withTtl().saveContext("acme", "wf-1", "user-1", {
        ...sampleContext,
        isCompleted: true,
      });
      const item = ddbMock.commandCalls(PutCommand)[0].args[0].input.Item!;
      expect(item.expiresAt).toBeGreaterThanOrEqual(before + 180 * 24 * 3600);
      expect(item.expiresAt).toBeLessThanOrEqual(before + 180 * 24 * 3600 + 5);
    });

    it("does not set it on an active context", async () => {
      ddbMock.on(PutCommand).resolves({});
      await withTtl().saveContext("acme", "wf-1", "user-1", sampleContext);
      const item = ddbMock.commandCalls(PutCommand)[0].args[0].input.Item!;
      expect(item).not.toHaveProperty("expiresAt");
    });

    it("uses a custom attribute name", async () => {
      ddbMock.on(PutCommand).resolves({});
      await withTtl({ ttlAttributeName: "ttl" }).saveContext("acme", "wf-1", "user-1", {
        ...sampleContext,
        isCompleted: true,
      });
      const item = ddbMock.commandCalls(PutCommand)[0].args[0].input.Item!;
      expect(typeof item.ttl).toBe("number");
      expect(item).not.toHaveProperty("expiresAt");
    });

    it("writes nothing without the option", async () => {
      ddbMock.on(PutCommand).resolves({});
      await memory.saveContext("acme", "wf-1", "user-1", { ...sampleContext, isCompleted: true });
      const item = ddbMock.commandCalls(PutCommand)[0].args[0].input.Item!;
      expect(item).not.toHaveProperty("expiresAt");
    });
  });

  describe("saveContext optimistic locking", () => {
    it("writes version=1 and guards a brand-new instance (expected version 0)", async () => {
      ddbMock.on(PutCommand).resolves({});

      await memory.saveContext("acme", "wf-1", "user-1", sampleContext);

      const input = ddbMock.commandCalls(PutCommand)[0].args[0].input;
      expect(input.Item?.version).toBe(1);
      expect((input.Item?.data as Context).version).toBe(1);
      expect(input.ConditionExpression).toBe(
        "attribute_not_exists(#version) OR #version = :expected"
      );
      expect(input.ExpressionAttributeNames).toMatchObject({
        "#version": "version",
      });
      expect(input.ExpressionAttributeValues).toMatchObject({ ":expected": 0 });
    });

    it("guards on the read version and increments it", async () => {
      ddbMock.on(PutCommand).resolves({});

      await memory.saveContext("acme", "wf-1", "user-1", {
        ...sampleContext,
        version: 3,
      });

      const input = ddbMock.commandCalls(PutCommand)[0].args[0].input;
      expect(input.ExpressionAttributeValues).toMatchObject({ ":expected": 3 });
      expect(input.Item?.version).toBe(4);
      expect((input.Item?.data as Context).version).toBe(4);
    });

    it("throws OptimisticLockError on a conditional-check failure", async () => {
      ddbMock.on(PutCommand).rejects(
        new ConditionalCheckFailedException({
          $metadata: {},
          message: "The conditional request failed",
        })
      );

      await expect(
        memory.saveContext("acme", "wf-1", "user-1", sampleContext)
      ).rejects.toBeInstanceOf(OptimisticLockError);
    });

    // The document client does not unmarshall the item on an error.
    const conditionFailure = (saveId?: string) =>
      new ConditionalCheckFailedException({
        $metadata: {},
        message: "The conditional request failed",
        ...(saveId ? { Item: { saveId: { S: saveId } } } : {}),
      });

    it("takes its own repeated write for a success", async () => {
      ddbMock.on(PutCommand).callsFake((input) => {
        throw conditionFailure(input.Item.saveId);
      });

      await expect(
        memory.saveContext("acme", "wf-1", "user-1", sampleContext)
      ).resolves.toBeUndefined();
      expect(
        ddbMock.commandCalls(PutCommand)[0].args[0].input
          .ReturnValuesOnConditionCheckFailure
      ).toBe("ALL_OLD");
    });

    it("another write's item is still a conflict", async () => {
      ddbMock.on(PutCommand).rejects(conditionFailure("someone-else"));
      await expect(
        memory.saveContext("acme", "wf-1", "user-1", sampleContext)
      ).rejects.toBeInstanceOf(OptimisticLockError);
    });

    it("uses a new saveId for every save", async () => {
      ddbMock.on(PutCommand).resolves({});
      await memory.saveContext("acme", "wf-1", "user-1", sampleContext);
      await memory.saveContext("acme", "wf-1", "user-1", sampleContext);
      const ids = ddbMock
        .commandCalls(PutCommand)
        .map((c) => c.args[0].input.Item?.saveId);
      expect(new Set(ids).size).toBe(2);
    });

    it("marks a ValidationException as not retryable, other errors not at all", async () => {
      const named = (name: string) => Object.assign(new Error(name), { name });
      ddbMock.on(PutCommand).rejects(named("ValidationException"));
      await expect(
        memory.saveContext("acme", "wf-1", "user-1", sampleContext)
      ).rejects.toMatchObject({ name: "ValidationException", retryable: false });

      ddbMock.on(PutCommand).rejects(named("InternalServerError"));
      const error = await memory
        .saveContext("acme", "wf-1", "user-1", sampleContext)
        .catch((e) => e);
      expect(error.name).toBe("InternalServerError");
      expect(error).not.toHaveProperty("retryable");
    });
  });

  describe("deleteContext", () => {
    it("deletes by contextKey and instanceId", async () => {
      ddbMock.on(DeleteCommand).resolves({});

      await memory.deleteContext("acme", "wf-1", "user-1", "inst-1");

      const calls = ddbMock.commandCalls(DeleteCommand);
      expect(calls).toHaveLength(1);
      expect(calls[0].args[0].input).toMatchObject({
        TableName: TABLE,
        Key: { contextKey: "acme#wf-1#user-1", instanceId: "inst-1" },
      });
    });

    it("does not throw when item does not exist", async () => {
      ddbMock.on(DeleteCommand).resolves({});
      await expect(
        memory.deleteContext("acme", "wf-1", "user-1", "missing")
      ).resolves.toBeUndefined();
    });
  });

  describe("getContext", () => {
    it("returns the context when it exists", async () => {
      ddbMock.on(GetCommand).resolves({
        Item: {
          contextKey: "acme#wf-1#user-1",
          instanceId: "inst-1",
          data: sampleContext,
          isCompleted: false,
          startedAt: 1000,
          updatedAt: 1000,
        },
      });

      const result = await memory.getContext("acme", "wf-1", "user-1", "inst-1");

      expect(result).toEqual(sampleContext);
      const calls = ddbMock.commandCalls(GetCommand);
      expect(calls[0].args[0].input).toEqual({
        TableName: TABLE,
        Key: { contextKey: "acme#wf-1#user-1", instanceId: "inst-1" },
      });
    });

    it("returns null when the context does not exist", async () => {
      ddbMock.on(GetCommand).resolves({});
      const result = await memory.getContext(
        "acme",
        "wf-1",
        "user-1",
        "missing"
      );
      expect(result).toBeNull();
    });
  });

  describe("getAllContextsForSubject", () => {
    it("queries the GSI with domain and subjectId", async () => {
      ddbMock.on(QueryCommand).resolves({
        Items: [
          {
            contextKey: "acme#wf-1#user-1",
            instanceId: "inst-1",
            domain: "acme",
            subjectId: "user-1",
            data: sampleContext,
            isCompleted: false,
            startedAt: 1000,
            updatedAt: 1000,
          },
        ],
      });

      const result = await memory.getAllContextsForSubject("acme", "user-1");

      expect(result).toEqual([sampleContext]);
      const calls = ddbMock.commandCalls(QueryCommand);
      expect(calls).toHaveLength(1);
      expect(calls[0].args[0].input).toMatchObject({
        TableName: TABLE,
        IndexName: "domain-subjectId-index",
        KeyConditionExpression: "#domain = :domain AND subjectId = :subjectId",
        ExpressionAttributeNames: { "#domain": "domain" },
        ExpressionAttributeValues: { ":domain": "acme", ":subjectId": "user-1" },
      });
    });

    it("returns empty array when no items match", async () => {
      ddbMock.on(QueryCommand).resolves({});
      const result = await memory.getAllContextsForSubject("acme", "user-1");
      expect(result).toEqual([]);
    });
  });

  describe("getAllContexts", () => {
    it("queries the GSI with domain only and returns contexts with subjectId", async () => {
      ddbMock.on(QueryCommand).resolves({
        Items: [
          {
            contextKey: "acme#wf-1#user-1",
            instanceId: "inst-1",
            domain: "acme",
            subjectId: "user-1",
            data: sampleContext,
            isCompleted: false,
            startedAt: 1000,
            updatedAt: 1000,
          },
          {
            contextKey: "acme#wf-1#user-2",
            instanceId: "inst-2",
            domain: "acme",
            subjectId: "user-2",
            data: { ...sampleContext, instanceId: "inst-2" },
            isCompleted: false,
            startedAt: 2000,
            updatedAt: 2000,
          },
        ],
      });

      const result = await memory.getAllContexts("acme");

      expect(result).toHaveLength(2);
      expect(result[0]).toMatchObject({ ...sampleContext, subjectId: "user-1" });
      expect(result[1]).toMatchObject({ instanceId: "inst-2", subjectId: "user-2" });
      const calls = ddbMock.commandCalls(QueryCommand);
      expect(calls[0].args[0].input).toMatchObject({
        TableName: TABLE,
        IndexName: "domain-subjectId-index",
        KeyConditionExpression: "#domain = :domain",
        ExpressionAttributeNames: { "#domain": "domain" },
        ExpressionAttributeValues: { ":domain": "acme" },
      });
    });

    it("returns empty array when no items match", async () => {
      ddbMock.on(QueryCommand).resolves({});
      const result = await memory.getAllContexts("acme");
      expect(result).toEqual([]);
    });
  });

  describe("findContexts", () => {
    const item = (subjectId: string, data: Partial<Context>) => ({
      contextKey: `acme#wf-1#${subjectId}`,
      instanceId: data.instanceId ?? "inst-1",
      domain: "acme",
      subjectId,
      data: { ...sampleContext, ...data },
      isCompleted: Boolean(data.isCompleted),
      startedAt: 1000,
      updatedAt: 1000,
    });

    it("queries the GSI for the domain with a filter for workflow, node and status", async () => {
      ddbMock.on(QueryCommand).resolves({
        Items: [item("user-1", { currentNodeId: "node-1" })],
      });

      const result = await memory.findContexts("acme", {
        workflowId: "wf-1",
        currentNodeId: "node-1",
        isCompleted: false,
      });

      expect(result).toEqual([{ ...sampleContext, subjectId: "user-1" }]);
      expect(ddbMock.commandCalls(QueryCommand)[0].args[0].input).toEqual({
        TableName: TABLE,
        IndexName: "domain-subjectId-index",
        KeyConditionExpression: "#domain = :domain",
        FilterExpression:
          "begins_with(contextKey, :workflowPrefix) AND isCompleted = :isCompleted AND #data.#currentNodeId = :currentNodeId",
        ExpressionAttributeNames: {
          "#domain": "domain",
          "#data": "data",
          "#currentNodeId": "currentNodeId",
        },
        ExpressionAttributeValues: {
          ":domain": "acme",
          ":workflowPrefix": "acme#wf-1#",
          ":isCompleted": false,
          ":currentNodeId": "node-1",
        },
        ExclusiveStartKey: undefined,
      });
    });

    it("omits the filter for an empty query and pages through results", async () => {
      ddbMock
        .on(QueryCommand)
        .resolvesOnce({ Items: [item("user-1", {})], LastEvaluatedKey: { k: 1 } })
        .resolvesOnce({ Items: [item("user-2", { instanceId: "inst-2" })] });

      const result = await memory.findContexts("acme", {});

      expect(result.map((c) => c.subjectId)).toEqual(["user-1", "user-2"]);
      const calls = ddbMock.commandCalls(QueryCommand);
      expect(calls).toHaveLength(2);
      expect(calls[0].args[0].input.FilterExpression).toBeUndefined();
      expect(calls[1].args[0].input.ExclusiveStartKey).toEqual({ k: 1 });
    });

    it("re-checks items in process", async () => {
      ddbMock.on(QueryCommand).resolves({
        Items: [
          item("user-1", { currentNodeId: "node-1" }),
          item("user-2", { currentNodeId: "node-2", instanceId: "inst-2" }),
        ],
      });
      const result = await memory.findContexts("acme", { currentNodeId: "node-1" });
      expect(result.map((c) => c.subjectId)).toEqual(["user-1"]);
    });
  });
});
