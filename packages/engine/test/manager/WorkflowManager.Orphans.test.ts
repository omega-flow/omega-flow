// @ts-nocheck
import type { Event, Workflow } from "@omega-flow/types";
import {
  WorkflowManager,
  InMemoryWorkflowStore,
  InMemoryWorkflowMemory,
  InMemorySubscriptionStore,
} from "../../src/manager";
import nodeTypes from "../../src/nodes";

/**
 * Orphaned instances (WP1.10): an instance parked on a node that was deleted
 * from the workflow is ended instead of failing every resume; the host can
 * list and end the instances parked on a node before deleting it.
 */
describe("WorkflowManager orphaned instances and instance management", () => {
  const domain = "shop";
  const T0 = 1_000_000;
  const MINUTE = 60_000;

  let store: InMemoryWorkflowStore;
  let memory: InMemoryWorkflowMemory;
  let subscriptions: InMemorySubscriptionStore;
  let scheduled: Event[];
  let logs: { level: string; event: string; meta: any }[];
  let manager: WorkflowManager;

  // start -> wait (Wait 1 min) -> pay (Trigger order.paid, cross-subject match) -> end
  const workflow: Workflow = {
    id: "w",
    name: "w",
    flow: {
      nodes: [
        { id: "start", type: "Trigger", data: { params: { event: "order.create" } }, position: { x: 0, y: 0 } },
        { id: "wait", type: "Wait", data: { params: { duration: MINUTE } }, position: { x: 0, y: 0 } },
        {
          id: "pay",
          type: "Trigger",
          data: { params: { event: "order.paid", match: { subjectId: "order:{{trigger.orderId}}" } } },
          position: { x: 0, y: 0 },
        },
        { id: "end", type: "Exit", data: {}, position: { x: 0, y: 0 } },
      ],
      edges: [
        { id: "e1", source: "start", target: "wait" },
        { id: "e2", source: "wait", target: "pay" },
        { id: "e3", source: "pay", target: "end" },
      ],
    },
    options: { frequency: { type: "one_time" } },
  };

  const withoutNode = (wf: Workflow, nodeId: string): Workflow => ({
    ...wf,
    flow: {
      nodes: wf.flow.nodes.filter((n) => n.id !== nodeId),
      edges: wf.flow.edges.filter((e) => e.source !== nodeId && e.target !== nodeId),
    },
  });

  const record = (level) => (event, meta) => logs.push({ level, event, meta });

  const setup = (memoryImpl = new InMemoryWorkflowMemory()) => {
    store = new InMemoryWorkflowStore([{ domain, workflow }]);
    memory = memoryImpl;
    subscriptions = new InMemorySubscriptionStore();
    scheduled = [];
    logs = [];
    manager = new WorkflowManager({
      workflowStore: store,
      workflowMemory: memory,
      subscriptionStore: subscriptions,
      workflowScheduler: {
        schedule: async (e) => {
          scheduled.push(e);
          return `s${scheduled.length}`;
        },
        cancel: async () => true,
      },
      nodeModels: nodeTypes,
      logger: {
        debug: record("debug"),
        info: record("info"),
        warn: record("warn"),
        error: record("error"),
      },
    });
  };

  const start = (subjectId: string, orderId = subjectId) =>
    manager.processEvent({
      id: `start-${subjectId}`,
      type: "order.create",
      time: T0,
      domain,
      subjectId,
      data: { orderId },
    });

  const contextOf = async (subjectId: string) =>
    (await memory.getContexts(domain, "w", subjectId))[0];

  beforeEach(() => setup());

  describe("resume on a deleted node", () => {
    it("ends the instance with instance.orphaned instead of throwing", async () => {
      await start("client:1");
      expect((await contextOf("client:1")).currentNodeId).toBe("wait");

      await store.setWorkflow(domain, withoutNode(workflow, "wait"));
      await manager.processEvent({
        id: "e2",
        type: "client.edit",
        time: T0 + 1000,
        domain,
        subjectId: "client:1",
      });

      const ctx = await contextOf("client:1");
      expect(ctx.isCompleted).toBe(true);
      expect(ctx.endReason).toBe("orphaned");
      expect(ctx.currentNodeId).toBe("wait");
      expect(ctx.history.at(-1)).toMatchObject({
        type: "ended",
        fromNodeId: "wait",
        reason: "orphaned",
      });
      expect(logs.find((l) => l.event === "instance.orphaned")).toMatchObject({
        level: "warn",
        meta: { workflowId: "w", nodeId: "wait", instanceId: ctx.instanceId },
      });
      expect(logs.some((l) => l.level === "error")).toBe(false);
    });

    it("ends an orphan reached by an addressed timeout (not delivered)", async () => {
      await start("client:1");
      await store.setWorkflow(domain, withoutNode(workflow, "wait"));

      const result = await manager.processEvent(scheduled[0]);

      expect(result.delivered).toBe(false);
      expect((await contextOf("client:1")).endReason).toBe("orphaned");
    });

    it("removes the orphan's subscriptions", async () => {
      await start("client:1", "o1");
      // The wait's timeout moves the instance onto "pay", which subscribes.
      await manager.processEvent(scheduled[0]);
      expect((await contextOf("client:1")).currentNodeId).toBe("pay");
      expect(subscriptions.getAll()).toHaveLength(1);

      await store.setWorkflow(domain, withoutNode(workflow, "pay"));
      await manager.processEvent({
        id: "e3",
        type: "client.edit",
        time: T0 + 2 * MINUTE,
        domain,
        subjectId: "client:1",
      });

      const ctx = await contextOf("client:1");
      expect(ctx.endReason).toBe("orphaned");
      expect(ctx.subscriptions).toBeUndefined();
      expect(subscriptions.getAll()).toHaveLength(0);
    });

    it("keeps the ended context, so one_time does not restart", async () => {
      await start("client:1");
      await store.setWorkflow(domain, withoutNode(workflow, "wait"));
      await manager.processEvent({ id: "x", type: "client.edit", time: T0 + 1, domain, subjectId: "client:1" });
      await start("client:1");

      expect(await memory.getContexts(domain, "w", "client:1")).toHaveLength(1);
    });
  });

  describe("listInstancesOnNode / endInstancesOnNode", () => {
    beforeEach(async () => {
      await start("client:1");
      await start("client:2");
      await start("client:3");
      // client:3 moves on to "pay"
      await manager.processEvent(scheduled[2]);
    });

    it("lists active instances parked on a node across subjects", async () => {
      const onWait = await manager.listInstancesOnNode(domain, "w", "wait");
      expect(onWait.map((r) => r.subjectId).sort()).toEqual(["client:1", "client:2"]);
      expect(onWait[0]).toMatchObject({
        domain,
        workflowId: "w",
        currentNodeId: "wait",
        startedAt: expect.any(Number),
        instanceId: expect.any(String),
      });
      expect(await manager.listInstancesOnNode(domain, "w", "pay")).toHaveLength(1);
      expect(await manager.listInstancesOnNode(domain, "w", "end")).toHaveLength(0);
      expect(await manager.listInstancesOnNode(domain, "other", "wait")).toHaveLength(0);
      expect(await manager.listInstancesOnNode("other-shop", "w", "wait")).toHaveLength(0);
    });

    it("ends them where they stand; their timeouts are then dropped", async () => {
      const ended = await manager.endInstancesOnNode(domain, "w", "wait", {
        reason: "node_deleted",
      });

      expect(ended.map((r) => r.subjectId).sort()).toEqual(["client:1", "client:2"]);
      for (const subjectId of ["client:1", "client:2"]) {
        const ctx = await contextOf(subjectId);
        expect(ctx.isCompleted).toBe(true);
        expect(ctx.endReason).toBe("node_deleted");
        expect(ctx.history.at(-1)).toMatchObject({ type: "ended", reason: "node_deleted" });
      }
      expect((await contextOf("client:3")).isCompleted).toBe(false);
      expect(await manager.listInstancesOnNode(domain, "w", "wait")).toHaveLength(0);
      expect(
        logs.filter((l) => l.event === "instance.ended").map((l) => l.meta.reason)
      ).toEqual(["node_deleted", "node_deleted"]);

      expect((await manager.processEvent(scheduled[0])).delivered).toBe(false);
      expect((await contextOf("client:1")).history.at(-1).type).toBe("ended");
    });

    it("defaults the reason to ended_by_host and removes subscriptions", async () => {
      expect(subscriptions.getAll()).toHaveLength(1);
      const ended = await manager.endInstancesOnNode(domain, "w", "pay");
      expect(ended).toHaveLength(1);
      expect((await contextOf("client:3")).endReason).toBe("ended_by_host");
      expect(subscriptions.getAll()).toHaveLength(0);
    });

    it("also finds instances on a node already deleted from the definition", async () => {
      await store.setWorkflow(domain, withoutNode(workflow, "wait"));
      expect(await manager.listInstancesOnNode(domain, "w", "wait")).toHaveLength(2);
      expect(await manager.endInstancesOnNode(domain, "w", "wait")).toHaveLength(2);
    });

    it("endInstance skips an instance that moved on", async () => {
      const [ref] = await manager.listInstancesOnNode(domain, "w", "wait");
      expect(
        await manager.endInstance(domain, "w", ref.subjectId, ref.instanceId, {
          expectedNodeId: "pay",
        })
      ).toBe(false);
      expect(await manager.endInstance(domain, "w", ref.subjectId, ref.instanceId)).toBe(true);
      // already completed
      expect(await manager.endInstance(domain, "w", ref.subjectId, ref.instanceId)).toBe(false);
      expect(await manager.endInstance(domain, "w", "client:9", "nope")).toBe(false);
    });

    it("logs and skips an instance whose save fails", async () => {
      const save = memory.saveContext.bind(memory);
      let calls = 0;
      jest.spyOn(memory, "saveContext").mockImplementation(async (...args) => {
        if (calls++ === 0) throw new Error("conflict");
        return save(...args);
      });

      const ended = await manager.endInstancesOnNode(domain, "w", "wait");
      expect(ended).toHaveLength(1);
      expect(logs.some((l) => l.event === "instance.end_failed")).toBe(true);
    });
  });

  describe("memory support", () => {
    it("falls back to getAllContexts when findContexts is missing", async () => {
      const inner = new InMemoryWorkflowMemory();
      const legacyMemory = {
        getContexts: inner.getContexts.bind(inner),
        saveContext: inner.saveContext.bind(inner),
        deleteContext: inner.deleteContext.bind(inner),
        getAllContexts: (d) => inner.findContexts(d, {}),
      };
      setup(legacyMemory);
      await start("client:1");
      expect(await manager.listInstancesOnNode(domain, "w", "wait")).toHaveLength(1);
    });

    it("throws a clear error when the memory cannot list contexts", async () => {
      const inner = new InMemoryWorkflowMemory();
      setup({
        getContexts: inner.getContexts.bind(inner),
        saveContext: inner.saveContext.bind(inner),
        deleteContext: inner.deleteContext.bind(inner),
      });
      await expect(manager.listInstancesOnNode(domain, "w", "wait")).rejects.toThrow(
        /findContexts/
      );
    });
  });
});
