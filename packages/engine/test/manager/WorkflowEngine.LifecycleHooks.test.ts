// @ts-nocheck
import type { Event, Workflow } from "@omega-flow/types";
import {
  WorkflowManager,
  InMemoryWorkflowStore,
  InMemoryWorkflowMemory,
} from "../../src/manager";
import nodeTypes from "../../src/nodes";

/**
 * Instance lifecycle hooks (Alfa A0.1): beforeStartInstance may refuse a
 * start, onInstanceStarted / onStep / onInstanceEnded report what an event
 * did to an instance after it is persisted.
 */
describe("WorkflowManager lifecycle hooks", () => {
  const domain = "shop";
  const MINUTE = 60_000;

  // start -> cond (total > 100) --true--> wait (1 min) -> end
  //                              --false-> exitNow
  const workflow: Workflow = {
    id: "w",
    name: "w",
    flow: {
      nodes: [
        { id: "start", type: "Trigger", data: { params: { event: "order.create" } }, position: { x: 0, y: 0 } },
        {
          id: "cond",
          type: "Condition",
          data: {
            conditions: {
              groups: [
                {
                  operator: "all",
                  conditions: [{ fact: "event.total", operator: "greaterThan", value: 100 }],
                },
              ],
            },
          },
          position: { x: 0, y: 0 },
        },
        { id: "wait", type: "Wait", data: { params: { duration: MINUTE } }, position: { x: 0, y: 0 } },
        { id: "end", type: "Exit", data: {}, position: { x: 0, y: 0 } },
        { id: "exitNow", type: "Exit", data: {}, position: { x: 0, y: 0 } },
      ],
      edges: [
        { id: "e1", source: "start", target: "cond" },
        { id: "e2", source: "cond", target: "wait", sourceHandle: "true" },
        { id: "e3", source: "cond", target: "exitNow", sourceHandle: "false" },
        { id: "e4", source: "wait", target: "end" },
      ],
    },
    options: { frequency: { type: "every_match" } },
  };

  let store: InMemoryWorkflowStore;
  let memory: InMemoryWorkflowMemory;
  let scheduled: Event[];
  let logs: { level: string; event: string; meta: any }[];
  let calls: { hook: string; payload: any }[];

  const record = (level) => (event, meta) => logs.push({ level, event, meta });

  /** Hooks that record every call; `overrides` replace single hooks. */
  const recordingHooks = (overrides = {}) => ({
    beforeStartInstance: (payload) => {
      calls.push({ hook: "beforeStartInstance", payload });
    },
    onInstanceStarted: (payload) => {
      calls.push({ hook: "onInstanceStarted", payload });
    },
    onStep: (payload) => {
      calls.push({ hook: "onStep", payload });
    },
    onInstanceEnded: (payload) => {
      calls.push({ hook: "onInstanceEnded", payload });
    },
    ...overrides,
  });

  const setup = (lifecycleHooks, wf: Workflow = workflow) => {
    store = new InMemoryWorkflowStore([{ domain, workflow: wf }]);
    memory = new InMemoryWorkflowMemory();
    scheduled = [];
    logs = [];
    return new WorkflowManager({
      workflowStore: store,
      workflowMemory: memory,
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
      lifecycleHooks,
    });
  };

  const order = (subjectId: string, total: number, id = `o-${subjectId}-${total}`) => ({
    id,
    type: "order.create",
    time: Date.now(),
    domain,
    subjectId,
    data: { total },
  });

  const allContexts = () => memory.findContexts(domain, {});
  const hookNames = () => calls.map((c) => c.hook);

  beforeEach(() => {
    calls = [];
  });

  describe("beforeStartInstance", () => {
    it("a refused start leaves no context and runs nothing past the start node", async () => {
      const manager = setup(
        recordingHooks({
          beforeStartInstance: (payload) => {
            calls.push({ hook: "beforeStartInstance", payload });
            return { allow: false, reason: "limit_reached" };
          },
        })
      );

      await manager.processEvent(order("client:1", 500));

      expect(await allContexts()).toEqual([]);
      expect(scheduled).toEqual([]); // the Wait node never ran
      expect(hookNames()).toEqual(["beforeStartInstance"]);
      expect(logs.find((l) => l.event === "instance.skipped")).toMatchObject({
        level: "info",
        meta: {
          domain,
          subjectId: "client:1",
          workflowId: "w",
          eventId: "o-client:1-500",
          eventType: "order.create",
          reason: "limit_reached",
          refusedBy: "beforeStartInstance",
        },
      });
      expect(logs.some((l) => l.event === "instance.started")).toBe(false);
    });

    it("`false` refuses with reason start_refused", async () => {
      const manager = setup({ beforeStartInstance: () => false });
      await manager.processEvent(order("client:1", 500));
      expect(await allContexts()).toEqual([]);
      expect(logs.find((l) => l.event === "instance.skipped").meta.reason).toBe(
        "start_refused"
      );
    });

    it("`undefined`, `true` and `{ allow: true }` let the start go on", async () => {
      for (const decision of [undefined, true, { allow: true }]) {
        const manager = setup({ beforeStartInstance: () => decision });
        await manager.processEvent(order("client:1", 500));
        expect(await allContexts()).toHaveLength(1);
      }
    });

    it("receives the instance, the workflow and the start node", async () => {
      const manager = setup(recordingHooks());
      const event = order("client:1", 500);
      await manager.processEvent(event);

      const [ctx] = await allContexts();
      expect(calls[0]).toEqual({
        hook: "beforeStartInstance",
        payload: {
          domain,
          subjectId: "client:1",
          workflowId: "w",
          instanceId: ctx.instanceId,
          event,
          workflow,
          startNodeId: "start",
        },
      });
    });

    it("is not called when the start node does not accept the event", async () => {
      const manager = setup(recordingHooks());
      await manager.processEvent({ ...order("client:1", 500), type: "client.edit" });
      expect(calls).toEqual([]);
    });

    it("is not called when the frequency allows no new instance", async () => {
      const manager = setup(recordingHooks(), {
        ...workflow,
        options: { frequency: { type: "one_time" } },
      });
      await manager.processEvent(order("client:1", 500, "a"));
      calls = [];
      await manager.processEvent(order("client:1", 500, "b"));
      expect(calls.some((c) => c.hook === "beforeStartInstance")).toBe(false);
    });

    it("a throwing gate persists nothing and makes the event retryable", async () => {
      const manager = setup({
        beforeStartInstance: () => {
          throw new Error("usage store down");
        },
      });
      await expect(
        manager.processEvent(order("client:1", 500))
      ).rejects.toMatchObject({ name: "ProcessEventError", retryable: true });
      expect(await allContexts()).toEqual([]);
      expect(logs.find((l) => l.event === "workflow.error").meta.error.message).toBe(
        "usage store down"
      );
    });

    it("an async refusal works", async () => {
      const manager = setup({
        beforeStartInstance: async () => {
          await new Promise((r) => setTimeout(r, 1));
          return { allow: false, reason: "paused" };
        },
      });
      await manager.processEvent(order("client:1", 500));
      expect(await allContexts()).toEqual([]);
    });
  });

  describe("notification hooks", () => {
    it("a start that ends at once on a condition still counts as started", async () => {
      const manager = setup(recordingHooks());
      const event = order("client:1", 50);
      await manager.processEvent(event);

      const [ctx] = await allContexts();
      expect(ctx.isCompleted).toBe(true);
      expect(hookNames()).toEqual([
        "beforeStartInstance",
        "onInstanceStarted",
        "onStep",
        "onStep",
        "onInstanceEnded",
      ]);
      const base = {
        domain,
        subjectId: "client:1",
        workflowId: "w",
        instanceId: ctx.instanceId,
        event,
      };
      expect(calls[1].payload).toEqual({
        ...base,
        startedAt: ctx.startedAt,
        startNodeId: "start",
      });
      expect(calls[2].payload).toEqual({
        ...base,
        fromNodeId: "start",
        toNodeId: "cond",
        fromNodeType: "Trigger",
        toNodeType: "Condition",
        edgeId: "e1",
        firstEntry: true,
        firstEdgeUse: true,
        time: expect.any(Number),
      });
      expect(calls[3].payload).toMatchObject({
        fromNodeId: "cond",
        toNodeId: "exitNow",
        edgeId: "e3",
        sourceHandle: "false",
      });
      expect(calls[4].payload).toEqual({
        ...base,
        reason: "completed",
        lastNodeId: "exitNow",
        startedAt: ctx.startedAt,
        endedAt: expect.any(Number),
        context: (await memory.getContexts(domain, "w", "client:1"))[0],
      });
    });

    it("onStep says whether a looping run enters a node or takes an edge again", async () => {
      // start -> cond --true--> end
      //           ^  --false--> paid (order.paid) -> upd (order.update) -> back to cond
      // Two triggers on different events, so each lap parks on a node.
      const trigger = (id, eventType) => ({
        id,
        type: "Trigger",
        data: { params: { event: eventType } },
        position: { x: 0, y: 0 },
      });
      const looping: Workflow = {
        ...workflow,
        flow: {
          nodes: [
            ...workflow.flow.nodes.filter((n) => ["start", "cond", "end"].includes(n.id)),
            trigger("paid", "order.paid"),
            trigger("upd", "order.update"),
          ],
          edges: [
            { id: "e1", source: "start", target: "cond" },
            { id: "eT", source: "cond", target: "end", sourceHandle: "true" },
            { id: "eF", source: "cond", target: "paid", sourceHandle: "false" },
            { id: "eP", source: "paid", target: "upd" },
            { id: "eBack", source: "upd", target: "cond" },
          ],
        },
      };
      const manager = setup(recordingHooks(), looping);
      const steps = () =>
        calls
          .filter((c) => c.hook === "onStep")
          .map(({ payload: p }) => [`${p.fromNodeId}->${p.toNodeId}`, p.edgeId, p.firstEntry, p.firstEdgeUse]);
      const send = async (type, n) => {
        calls = [];
        await manager.processEvent({ ...order("client:1", 50, `${type}-${n}`), type });
        return steps();
      };

      expect(await send("order.create", 1)).toEqual([
        ["start->cond", "e1", true, true],
        ["cond->paid", "eF", true, true],
      ]);
      expect(await send("order.paid", 1)).toEqual([["paid->upd", "eP", true, true]]);
      expect(await send("order.update", 1)).toEqual([
        ["upd->cond", "eBack", false, true],
        ["cond->paid", "eF", false, false],
      ]);
      expect(await send("order.paid", 2)).toEqual([["paid->upd", "eP", false, false]]);
    });

    it("onStep picks the edge by the reported branch when two edges join the same nodes", async () => {
      // Both branches of the condition lead to `end`.
      const joined: Workflow = {
        ...workflow,
        flow: {
          nodes: workflow.flow.nodes.filter((n) => ["start", "cond", "end"].includes(n.id)),
          edges: [
            { id: "e1", source: "start", target: "cond" },
            { id: "eT", source: "cond", target: "end", sourceHandle: "true" },
            { id: "eF", source: "cond", target: "end", sourceHandle: "false" },
          ],
        },
      };
      const manager = setup(recordingHooks(), joined);
      await manager.processEvent(order("client:1", 500));
      await manager.processEvent(order("client:2", 50));
      const toEnd = calls
        .filter((c) => c.hook === "onStep" && c.payload.toNodeId === "end")
        .map((c) => [c.payload.edgeId, c.payload.sourceHandle, c.payload.firstEdgeUse]);
      expect(toEnd).toEqual([
        ["eT", "true", true],
        ["eF", "false", true],
      ]);
    });

    it("fire after the context is persisted", async () => {
      let seen;
      const manager = setup({
        onInstanceStarted: async ({ domain: d, workflowId, subjectId }) => {
          seen = await memory.getContexts(d, workflowId, subjectId);
        },
      });
      await manager.processEvent(order("client:1", 500));
      expect(seen).toHaveLength(1);
    });

    it("a resume (timeout) reports steps and the end, never a start", async () => {
      const manager = setup(recordingHooks());
      await manager.processEvent(order("client:1", 500));
      expect(hookNames()).toEqual([
        "beforeStartInstance",
        "onInstanceStarted",
        "onStep",
        "onStep",
      ]);
      expect(calls[3].payload).toMatchObject({
        fromNodeId: "cond",
        toNodeId: "wait",
        sourceHandle: "true",
        toNodeType: "Wait",
      });

      calls = [];
      const timeout = scheduled[0];
      await manager.processEvent(timeout);

      expect(hookNames()).toEqual(["onStep", "onInstanceEnded"]);
      expect(calls[0].payload).toMatchObject({
        fromNodeId: "wait",
        toNodeId: "end",
        edgeId: "e4",
        event: timeout,
      });
      expect(calls[1].payload).toMatchObject({ reason: "completed", lastNodeId: "end" });
    });

    it("a resume by a non-accepted event fires nothing", async () => {
      const manager = setup(recordingHooks(), {
        ...workflow,
        options: { frequency: { type: "one_time" } },
      });
      await manager.processEvent(order("client:1", 500));
      calls = [];
      await manager.processEvent({ ...order("client:1", 500), id: "x", type: "client.edit" });
      expect(calls).toEqual([]);
    });

    it("a throwing hook is logged as hook.failed and does not stop the rest", async () => {
      const manager = setup(
        recordingHooks({
          onStep: () => {
            throw new Error("stats down");
          },
        })
      );
      await manager.processEvent(order("client:1", 50));

      const [ctx] = await allContexts();
      expect(ctx.isCompleted).toBe(true);
      expect(hookNames()).toEqual([
        "beforeStartInstance",
        "onInstanceStarted",
        "onInstanceEnded",
      ]);
      const failures = logs.filter((l) => l.event === "hook.failed");
      expect(failures).toHaveLength(2);
      expect(failures[0]).toMatchObject({
        level: "warn",
        meta: {
          hook: "onStep",
          workflowId: "w",
          instanceId: ctx.instanceId,
          error: { message: "stats down" },
        },
      });
    });

    it("endInstance reports onInstanceEnded with the host's reason", async () => {
      const manager = setup(recordingHooks());
      await manager.processEvent(order("client:1", 500));
      const [ctx] = await allContexts();
      calls = [];

      await manager.endInstance(domain, "w", "client:1", ctx.instanceId, {
        reason: "ended_by_user",
      });

      expect(hookNames()).toEqual(["onInstanceEnded"]);
      expect(calls[0].payload).toMatchObject({
        domain,
        subjectId: "client:1",
        workflowId: "w",
        instanceId: ctx.instanceId,
        reason: "ended_by_user",
        lastNodeId: "wait",
        startedAt: ctx.startedAt,
        event: { type: "system:end_instance" },
        context: { isCompleted: true, endReason: "ended_by_user" },
      });
    });

    it("an orphaned instance reports onInstanceEnded with reason orphaned", async () => {
      const manager = setup(recordingHooks(), {
        ...workflow,
        options: { frequency: { type: "one_time" } },
      });
      await manager.processEvent(order("client:1", 500));
      calls = [];
      await store.setWorkflow(domain, {
        ...workflow,
        options: { frequency: { type: "one_time" } },
        flow: {
          nodes: workflow.flow.nodes.filter((n) => n.id !== "wait"),
          edges: workflow.flow.edges.filter((e) => e.target !== "wait" && e.source !== "wait"),
        },
      });
      await manager.processEvent({ ...order("client:1", 1), id: "x", type: "client.edit" });

      expect(hookNames()).toEqual(["onInstanceEnded"]);
      expect(calls[0].payload).toMatchObject({ reason: "orphaned", lastNodeId: "wait" });
    });
  });

  describe("per-event resolution", () => {
    it("a factory is called with the event's routing, once per workflow run", async () => {
      const factory = jest.fn(() => recordingHooks());
      const manager = setup(factory);
      const event = order("client:1", 50);
      await manager.processEvent(event);

      expect(factory).toHaveBeenCalledTimes(1);
      expect(factory).toHaveBeenCalledWith({
        event,
        domain,
        subjectId: "client:1",
        workflowId: "w",
      });
      expect(hookNames()).toContain("onInstanceStarted");
    });
  });

  it("without hooks the manager behaves as before", async () => {
    const manager = setup(undefined);
    await manager.processEvent(order("client:1", 500));
    expect(await allContexts()).toHaveLength(1);
  });
});
