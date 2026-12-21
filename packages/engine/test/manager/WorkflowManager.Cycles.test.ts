// @ts-nocheck
import type { Event, Workflow } from "@omega-flow/types";
import {
  WorkflowManager,
  InMemoryWorkflowStore,
  InMemoryWorkflowMemory,
} from "../../src/manager";
import nodeTypes from "../../src/nodes";
import ActionModel from "../../src/nodes/ActionModel";

/**
 * Workflows whose graph cycles back into an earlier node. Users can draw
 * cycles in the editor; one event must never run an instance round a cycle
 * forever. A node's state is reset when the run enters it again, and a
 * per-event cap on transitions ends a run that still loops.
 */
describe("WorkflowManager cycles", () => {
  const domain = "shop";
  const subjectId = "client:1";
  const T0 = 1_000_000;
  const MINUTE = 60_000;

  let scheduled: { event: Event; delayMs: number }[];
  let logs: { level: string; event: string; meta: any }[];
  let ended: any[];
  let memory: InMemoryWorkflowMemory;

  /**
   * Logger that also guards the test run: without a fix the loop never
   * yields, so a jest timeout cannot stop it; throwing from the logger does.
   */
  const guardedLogger = () => {
    let steps = 0;
    const record = (level) => (event, meta) => {
      logs.push({ level, event, meta });
      if (event === "instance.step" && ++steps > 1_000) {
        throw new Error("test guard: run never stopped looping");
      }
    };
    return {
      debug: record("debug"),
      info: record("info"),
      warn: record("warn"),
      error: record("error"),
    };
  };

  const setup = (workflow: Workflow, config = {}, models = nodeTypes) => {
    scheduled = [];
    logs = [];
    ended = [];
    memory = new InMemoryWorkflowMemory();
    return new WorkflowManager({
      workflowStore: new InMemoryWorkflowStore([{ domain, workflow }]),
      workflowMemory: memory,
      workflowScheduler: {
        schedule: async (event, delayMs) => {
          scheduled.push({ event, delayMs });
          return `s${scheduled.length}`;
        },
        cancel: async () => true,
      },
      nodeModels: models,
      logger: guardedLogger(),
      lifecycleHooks: { onInstanceEnded: (p) => ended.push(p) },
      ...config,
    });
  };

  const node = (id, type, data = {}) => ({ id, type, data, position: { x: 0, y: 0 } });
  const trigger = (id, eventType) => node(id, "Trigger", { params: { event: eventType } });
  const wait = (id, duration = MINUTE) => node(id, "Wait", { params: { duration } });
  const bigOrder = node("cond", "Condition", {
    conditions: {
      groups: [
        {
          operator: "all",
          conditions: [{ fact: "event.total", operator: "greaterThan", value: 100 }],
        },
      ],
    },
  });

  const event = (id, type, time, data = { total: 50 }): Event => ({
    id,
    type,
    time,
    domain,
    subjectId,
    data,
  });

  const context = async (workflowId = "w") => {
    const contexts = await memory.findContexts(domain, {});
    return contexts.filter((c) => c.workflowId === workflowId)[0];
  };

  describe("re-entering a node resets its state", () => {
    // start -> cond --true--> end
    //           ^  --false--> wait (1 min) -> back to cond
    const waitLoop: Workflow = {
      id: "w",
      name: "w",
      flow: {
        nodes: [trigger("start", "order.create"), bigOrder, wait("wait"), node("end", "Exit")],
        edges: [
          { id: "e1", source: "start", target: "cond" },
          { id: "eT", source: "cond", target: "end", sourceHandle: "true" },
          { id: "eF", source: "cond", target: "wait", sourceHandle: "false" },
          { id: "eBack", source: "wait", target: "cond" },
        ],
      },
      options: { frequency: { type: "every_match" } },
    };

    it("a Wait in a cycle parks again on its own timeout instead of looping", async () => {
      const manager = setup(waitLoop);
      await manager.processEvent(event("o1", "order.create", T0));
      expect((await context()).currentNodeId).toBe("wait");
      expect(scheduled).toHaveLength(1);
      expect(scheduled[0].event.time).toBe(T0 + MINUTE);

      // The timeout runs one lap: wait -> cond -> wait, which waits anew.
      await manager.processEvent(scheduled[0].event);
      let ctx = await context();
      expect(ctx.isCompleted).toBe(false);
      expect(ctx.currentNodeId).toBe("wait");
      expect(ctx.nodeState.wait).toEqual({ waitStartsAt: T0 + MINUTE });
      expect(scheduled).toHaveLength(2);
      expect(scheduled[1]).toMatchObject({
        delayMs: MINUTE,
        event: { time: T0 + 2 * MINUTE, delivery: { nodeId: "wait", instanceId: ctx.instanceId } },
      });
      expect(ctx.history.map((h) => [h.type, h.fromNodeId, h.toNodeId])).toEqual([
        ["started", null, "start"],
        ["step", "start", "cond"],
        ["step", "cond", "wait"],
        ["step", "wait", "cond"],
        ["step", "cond", "wait"],
      ]);

      // And the next lap again.
      await manager.processEvent(scheduled[1].event);
      ctx = await context();
      expect(ctx.currentNodeId).toBe("wait");
      expect(scheduled).toHaveLength(3);
      expect(scheduled[2].event.time).toBe(T0 + 3 * MINUTE);
      expect(logs.some((l) => l.level === "error")).toBe(false);
    });

    it("a Wait re-entered by a later event waits its full duration again", async () => {
      // start -> wait (1 min) -> paid (order.paid) -> back to wait
      const manager = setup({
        id: "w",
        name: "w",
        flow: {
          nodes: [trigger("start", "order.create"), wait("wait"), trigger("paid", "order.paid")],
          edges: [
            { id: "e1", source: "start", target: "wait" },
            { id: "e2", source: "wait", target: "paid" },
            { id: "eBack", source: "paid", target: "wait" },
          ],
        },
        options: { frequency: { type: "every_match" } },
      });
      await manager.processEvent(event("o1", "order.create", T0));
      await manager.processEvent(scheduled[0].event);
      expect((await context()).currentNodeId).toBe("paid");

      await manager.processEvent(event("p1", "order.paid", T0 + 5 * MINUTE));
      const ctx = await context();
      expect(ctx.currentNodeId).toBe("wait");
      expect(ctx.nodeState.wait).toEqual({ waitStartsAt: T0 + 5 * MINUTE });
      // A fresh one-minute timeout, not the earlier visit's overdue deadline.
      expect(scheduled[scheduled.length - 1]).toMatchObject({
        delayMs: MINUTE,
        event: { time: T0 + 6 * MINUTE },
      });
    });

    it("a node can keep part of its state across visits by overriding enter()", async () => {
      class CountingAction extends ActionModel {
        static create(n) {
          return new this(n);
        }
        enter(event) {
          const laps = this.getState()?.laps ?? 0;
          super.enter(event);
          this.updateState({ laps });
        }
        async acceptEvent(event) {
          this.updateState({ laps: (this.getState().laps ?? 0) + 1 });
          return super.acceptEvent(event);
        }
      }
      // start -> count -> wait (1 min) -> back to count
      const manager = setup(
        {
          id: "w",
          name: "w",
          flow: {
            nodes: [trigger("start", "order.create"), node("count", "Count"), wait("wait")],
            edges: [
              { id: "e1", source: "start", target: "count" },
              { id: "e2", source: "count", target: "wait" },
              { id: "eBack", source: "wait", target: "count" },
            ],
          },
          options: { frequency: { type: "every_match" } },
        },
        {},
        { ...nodeTypes, Count: CountingAction }
      );
      await manager.processEvent(event("o1", "order.create", T0));
      await manager.processEvent(scheduled[0].event);
      await manager.processEvent(scheduled[1].event);
      const ctx = await context();
      expect(ctx.currentNodeId).toBe("wait");
      expect(ctx.nodeState.count).toEqual({ laps: 3 });
    });
  });

  describe("per-event step cap", () => {
    // start -> act -> again (order.create) -> back to act: the inner trigger
    // accepts the very event being processed, so nothing ever parks.
    const sameEventLoop: Workflow = {
      id: "w",
      name: "w",
      flow: {
        nodes: [trigger("start", "order.create"), node("act", "Action"), trigger("again", "order.create")],
        edges: [
          { id: "e1", source: "start", target: "act" },
          { id: "e2", source: "act", target: "again" },
          { id: "eBack", source: "again", target: "act" },
        ],
      },
      options: { frequency: { type: "every_match" } },
    };

    it("ends a run that loops without parking, with a logged error", async () => {
      const manager = setup(sameEventLoop);
      const result = await manager.processEvent(event("o1", "order.create", T0));
      expect(result).toBeDefined();

      const ctx = await context();
      expect(ctx.isCompleted).toBe(true);
      expect(ctx.endReason).toBe("step_limit");
      const steps = ctx.history.filter((h) => h.type === "step");
      expect(steps).toHaveLength(100);
      expect(ctx.history[ctx.history.length - 1]).toMatchObject({
        type: "ended",
        reason: "step_limit",
        eventId: "o1",
        toNodeId: null,
      });

      const errors = logs.filter((l) => l.level === "error");
      expect(errors).toEqual([
        expect.objectContaining({
          event: "instance.step_limit",
          meta: expect.objectContaining({
            workflowId: "w",
            instanceId: ctx.instanceId,
            eventId: "o1",
            maxStepsPerEvent: 100,
          }),
        }),
      ]);
      expect(ended).toEqual([
        expect.objectContaining({ reason: "step_limit", instanceId: ctx.instanceId }),
      ]);
    });

    it("maxStepsPerEvent sets the cap", async () => {
      const manager = setup(sameEventLoop, { maxStepsPerEvent: 7 });
      await manager.processEvent(event("o1", "order.create", T0));
      const ctx = await context();
      expect(ctx.endReason).toBe("step_limit");
      expect(ctx.history.filter((h) => h.type === "step")).toHaveLength(7);
    });

    it("counts per event, so a long run over many events is not capped", async () => {
      // start -> wait -> cond -> wait ... : each event runs a few steps only.
      const manager = setup(
        {
          id: "w",
          name: "w",
          flow: {
            nodes: [trigger("start", "order.create"), bigOrder, wait("wait")],
            edges: [
              { id: "e1", source: "start", target: "cond" },
              { id: "eF", source: "cond", target: "wait", sourceHandle: "false" },
              { id: "eBack", source: "wait", target: "cond" },
            ],
          },
          options: { frequency: { type: "every_match" } },
        },
        { maxStepsPerEvent: 3 }
      );
      await manager.processEvent(event("o1", "order.create", T0));
      for (let lap = 0; lap < 5; lap++) {
        await manager.processEvent(scheduled[scheduled.length - 1].event);
      }
      const ctx = await context();
      expect(ctx.isCompleted).toBe(false);
      expect(ctx.history.filter((h) => h.type === "step")).toHaveLength(2 + 5 * 2);
    });

    it("a cap of 0 turns the guard off", async () => {
      // Off, the same-event loop only stops at the test guard (the manager
      // logs the failing workflow and goes on).
      const manager = setup(sameEventLoop, { maxStepsPerEvent: 0 });
      await manager.processEvent(event("o1", "order.create", T0));
      expect(logs.filter((l) => l.event === "workflow.error")).toEqual([
        expect.objectContaining({
          meta: expect.objectContaining({
            error: expect.objectContaining({ message: expect.stringContaining("test guard") }),
          }),
        }),
      ]);
      expect(logs.some((l) => l.event === "instance.step_limit")).toBe(false);
    });
  });
});
