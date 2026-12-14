// @ts-nocheck
import type { Event, Workflow } from "@omega-flow/types";
import {
  WorkflowManager,
  InMemoryWorkflowStore,
  InMemoryWorkflowMemory,
} from "../../src/manager";
import nodeTypes from "../../src/nodes";

/**
 * Addressed timeouts (issue #61): a Wait / TriggerOrTimeout schedules a
 * `system:timeout` carrying `delivery` addressing; the manager resumes only
 * the instance (and node) that scheduled it.
 */
describe("WorkflowManager timeouts", () => {
  const domain = "shop";
  const subjectId = "client:1";
  const T0 = 1_000_000;
  const MINUTE = 60_000;

  let store: InMemoryWorkflowStore;
  let memory: InMemoryWorkflowMemory;
  let scheduled: { event: Event; delayMs: number }[];
  let manager: WorkflowManager;

  /** start (Trigger) -> wait (Wait | TriggerOrTimeout) -> end */
  const waitWorkflow = (
    id: string,
    startEvent: string,
    waitNode: { type: string; params: any },
    frequency = { type: "every_match" }
  ): Workflow => ({
    id,
    name: id,
    flow: {
      nodes: [
        {
          id: "start",
          type: "Trigger",
          data: { params: { event: startEvent } },
          position: { x: 0, y: 0 },
        },
        {
          id: "wait",
          type: waitNode.type,
          data: { params: waitNode.params },
          position: { x: 0, y: 100 },
        },
        {
          id: "end",
          type: "Exit",
          data: {},
          position: { x: 0, y: 200 },
        },
        {
          id: "end-trigger",
          type: "Exit",
          data: {},
          position: { x: 100, y: 200 },
        },
      ],
      edges:
        waitNode.type === "TriggerOrTimeout"
          ? [
              { id: "e1", source: "start", target: "wait" },
              {
                id: "e2",
                source: "wait",
                sourceHandle: "timeout",
                target: "end",
              },
              {
                id: "e3",
                source: "wait",
                sourceHandle: "trigger",
                target: "end-trigger",
              },
            ]
          : [
              { id: "e1", source: "start", target: "wait" },
              { id: "e2", source: "wait", target: "end" },
            ],
    },
    options: { frequency },
  });

  const event = (id: string, type: string, time: number, extra = {}) => ({
    id,
    type,
    time,
    domain,
    subjectId,
    data: { n: id },
    ...extra,
  });

  const setup = (...workflows: Workflow[]) => {
    store = new InMemoryWorkflowStore(
      workflows.map((workflow) => ({ domain, workflow }))
    );
    memory = new InMemoryWorkflowMemory();
    scheduled = [];
    manager = new WorkflowManager({
      workflowStore: store,
      workflowMemory: memory,
      workflowScheduler: {
        schedule: async (e, delayMs) => {
          scheduled.push({ event: e, delayMs });
          return `s${scheduled.length}`;
        },
        cancel: async () => true,
      },
      nodeModels: nodeTypes,
    });
  };

  const contexts = (workflowId: string) =>
    memory.getContexts(domain, workflowId, subjectId);

  it("schedules a timeout addressed to the instance and node", async () => {
    setup(waitWorkflow("w", "order.create", { type: "Wait", params: { duration: MINUTE } }));
    await manager.processEvent(event("e1", "order.create", T0));

    const [ctx] = await contexts("w");
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0].delayMs).toBe(MINUTE);
    expect(scheduled[0].event).toMatchObject({
      type: "system:timeout",
      time: T0 + MINUTE,
      domain,
      subjectId,
      data: { n: "e1" },
      delivery: {
        workflowId: "w",
        instanceId: ctx.instanceId,
        nodeId: "wait",
        sourceSubjectId: subjectId,
      },
    });
  });

  it("resumes only the instance that scheduled the timeout", async () => {
    // Two workflows of one subject, both parked; B's deadline is earlier.
    setup(
      waitWorkflow("a", "order.create", { type: "Wait", params: { duration: 2 * MINUTE } }),
      waitWorkflow("b", "order.create", { type: "Wait", params: { duration: MINUTE } })
    );
    await manager.processEvent(event("e1", "order.create", T0));
    const timeoutA = scheduled.find((s) => s.event.delivery.workflowId === "a");

    const result = await manager.processEvent(timeoutA.event);

    expect(result.delivered).toBe(true);
    expect((await contexts("a"))[0].isCompleted).toBe(true);
    // B is past its own deadline, but A's timeout is not addressed to it.
    const [b] = await contexts("b");
    expect(b.isCompleted).toBe(false);
    expect(b.currentNodeId).toBe("wait");
  });

  it("keeps concurrent instances of one workflow apart", async () => {
    setup(waitWorkflow("w", "order.create", { type: "Wait", params: { duration: MINUTE } }));
    await manager.processEvent(event("e1", "order.create", T0));
    await manager.processEvent(event("e2", "order.create", T0 + 10_000));
    expect(scheduled).toHaveLength(2);

    // The second instance's timeout fires: the first (already overdue) stays.
    await manager.processEvent(scheduled[1].event);

    const all = await contexts("w");
    const first = all.find((c) => c.instanceId === scheduled[0].event.delivery.instanceId);
    const second = all.find((c) => c.instanceId === scheduled[1].event.delivery.instanceId);
    expect(second.isCompleted).toBe(true);
    expect(first.isCompleted).toBe(false);
  });

  it("drops the timeout when the instance has moved on", async () => {
    setup(
      waitWorkflow("w", "order.create", {
        type: "TriggerOrTimeout",
        params: { event: "order.paid", duration: MINUTE },
      })
    );
    await manager.processEvent(event("e1", "order.create", T0));
    await manager.processEvent(event("e2", "order.paid", T0 + 1000));
    const [ctx] = await contexts("w");
    expect(ctx.isCompleted).toBe(true);
    expect(ctx.nodeState.wait.resolvedBy).toBe("trigger");

    const result = await manager.processEvent(scheduled[0].event);
    expect(result.delivered).toBe(false);
  });

  it("never starts a workflow from a timeout", async () => {
    setup(
      waitWorkflow("w", "order.create", { type: "Wait", params: { duration: MINUTE } }),
      waitWorkflow("on-timeout", "system:timeout", { type: "Wait", params: { duration: MINUTE } })
    );
    await manager.processEvent(event("e1", "order.create", T0));
    await manager.processEvent(scheduled[0].event);
    // An unaddressed (pre-0.4.0) timeout does not start one either.
    await manager.processEvent(event("legacy", "system:timeout", T0 + 2 * MINUTE));

    expect(await contexts("on-timeout")).toHaveLength(0);
  });

  describe("a pending wait past its deadline", () => {
    it("is not resolved by an unrelated event; it re-arms its timeout", async () => {
      setup(waitWorkflow("w", "order.create", { type: "Wait", params: { duration: MINUTE } }));
      await manager.processEvent(event("e1", "order.create", T0));

      // The timeout got lost; an unrelated event arrives after the deadline.
      await manager.processEvent(event("e2", "client.edit", T0 + 2 * MINUTE));

      let [ctx] = await contexts("w");
      expect(ctx.currentNodeId).toBe("wait");
      expect(ctx.isCompleted).toBe(false);
      expect(scheduled).toHaveLength(2);
      const rearmed = scheduled[1];
      expect(rearmed.delayMs).toBe(0);
      // Distinct id, so FIFO dedup does not swallow it as the original.
      expect(rearmed.event.id).not.toBe(scheduled[0].event.id);
      expect(rearmed.event.id).toMatch(/_rearm_/);
      expect(rearmed.event).toMatchObject({
        type: "system:timeout",
        time: T0 + MINUTE,
        delivery: { workflowId: "w", instanceId: ctx.instanceId, nodeId: "wait" },
      });

      // Throttled: another event within a minute does not schedule again.
      await manager.processEvent(event("e3", "client.edit", T0 + 2 * MINUTE + 1000));
      expect(scheduled).toHaveLength(2);

      // The re-armed timeout resumes the wait; a duplicate of the original
      // timeout arriving late is then dropped.
      expect((await manager.processEvent(rearmed.event)).delivered).toBe(true);
      [ctx] = await contexts("w");
      expect(ctx.isCompleted).toBe(true);
      expect((await manager.processEvent(scheduled[0].event)).delivered).toBe(false);
    });

    it("TriggerOrTimeout: an unrelated event does not take the timeout branch", async () => {
      setup(
        waitWorkflow("w", "order.create", {
          type: "TriggerOrTimeout",
          params: { event: "order.paid", duration: MINUTE },
        })
      );
      await manager.processEvent(event("e1", "order.create", T0));
      await manager.processEvent(event("e2", "client.edit", T0 + 2 * MINUTE));

      let [ctx] = await contexts("w");
      expect(ctx.currentNodeId).toBe("wait");

      await manager.processEvent(scheduled[0].event);
      [ctx] = await contexts("w");
      expect(ctx.isCompleted).toBe(true);
      expect(ctx.currentNodeId).toBe("end");
      expect(ctx.nodeState.wait.resolvedBy).toBe("timeout");
    });

    it("still accepts an unaddressed (pre-0.4.0) system:timeout", async () => {
      setup(waitWorkflow("w", "order.create", { type: "Wait", params: { duration: MINUTE } }));
      await manager.processEvent(event("e1", "order.create", T0));

      await manager.processEvent({
        id: "timeout_wait_123",
        type: "system:timeout",
        time: T0 + MINUTE,
        domain,
        subjectId,
        data: {},
      });

      expect((await contexts("w"))[0].isCompleted).toBe(true);
    });

    it("ignores a stale timeout from an earlier visit of the node", async () => {
      setup(waitWorkflow("w", "order.create", { type: "Wait", params: { duration: MINUTE } }));
      await manager.processEvent(event("e1", "order.create", T0));
      const [ctx] = await contexts("w");

      // Same instance and node, but a deadline before this visit's one.
      const stale = {
        ...scheduled[0].event,
        id: "stale",
        time: T0 - 1,
      };
      await manager.processEvent(stale);
      expect((await contexts("w"))[0].currentNodeId).toBe("wait");
      expect(ctx.instanceId).toBe(stale.delivery.instanceId);
    });

    it("recovers after its timeout was dropped while the workflow was disabled", async () => {
      const workflow = waitWorkflow("w", "order.create", { type: "Wait", params: { duration: MINUTE } });
      setup(workflow);
      await manager.processEvent(event("e1", "order.create", T0));

      await store.setWorkflow(domain, { ...workflow, options: { ...workflow.options, enabled: false } });
      expect((await manager.processEvent(scheduled[0].event)).delivered).toBe(false);

      await store.setWorkflow(domain, workflow);
      await manager.processEvent(event("e2", "client.edit", T0 + 10 * MINUTE));
      expect((await contexts("w"))[0].isCompleted).toBe(false);

      await manager.processEvent(scheduled[1].event);
      expect((await contexts("w"))[0].isCompleted).toBe(true);
    });
  });

  describe("rearmOverdueWaits", () => {
    const disable = (wf: Workflow) =>
      store.setWorkflow(domain, { ...wf, options: { ...wf.options, enabled: false } });

    it("re-schedules the timeouts dropped while the workflow was disabled", async () => {
      const workflow = waitWorkflow("w", "order.create", { type: "Wait", params: { duration: MINUTE } });
      setup(workflow);
      const originalNow = Date.now;
      try {
        Date.now = jest.fn(() => T0);
        await manager.processEvent(event("e1", "order.create", T0));
        await disable(workflow);
        expect((await manager.processEvent(scheduled[0].event)).delivered).toBe(false);

        // Nothing to do while still disabled.
        Date.now = jest.fn(() => T0 + 10 * MINUTE);
        expect(await manager.rearmOverdueWaits(domain, "w")).toEqual([]);

        await store.setWorkflow(domain, workflow);
        const [ctx] = await contexts("w");
        const rearmed = await manager.rearmOverdueWaits(domain, "w");
        expect(rearmed).toEqual([
          expect.objectContaining({ subjectId, instanceId: ctx.instanceId, currentNodeId: "wait" }),
        ]);
        expect(scheduled).toHaveLength(2);
        expect(scheduled[1].delayMs).toBe(0);
        expect(scheduled[1].event).toMatchObject({
          type: "system:timeout",
          time: T0 + MINUTE,
          delivery: { workflowId: "w", instanceId: ctx.instanceId, nodeId: "wait" },
        });

        // Throttled: a second call right away schedules nothing.
        expect(await manager.rearmOverdueWaits(domain, "w")).toEqual([]);

        await manager.processEvent(scheduled[1].event);
        expect((await contexts("w"))[0].isCompleted).toBe(true);
      } finally {
        Date.now = originalNow;
      }
    });

    it("leaves waits whose deadline is still ahead, and non-waiting nodes", async () => {
      setup(
        waitWorkflow("w", "order.create", { type: "Wait", params: { duration: MINUTE } }),
        waitWorkflow("t", "order.create", { type: "Trigger", params: { event: "order.paid" } })
      );
      const originalNow = Date.now;
      try {
        Date.now = jest.fn(() => T0);
        await manager.processEvent(event("e1", "order.create", T0));
        Date.now = jest.fn(() => T0 + 1000);
        expect(await manager.rearmOverdueWaits(domain, "w")).toEqual([]);
        Date.now = jest.fn(() => T0 + 10 * MINUTE);
        expect(await manager.rearmOverdueWaits(domain, "t")).toEqual([]);
        expect(await manager.rearmOverdueWaits(domain, "missing")).toEqual([]);
        expect(scheduled).toHaveLength(1);
      } finally {
        Date.now = originalNow;
      }
    });

    it("re-arms TriggerOrTimeout, which then takes the timeout branch", async () => {
      setup(
        waitWorkflow("w", "order.create", {
          type: "TriggerOrTimeout",
          params: { event: "order.paid", duration: MINUTE },
        })
      );
      const originalNow = Date.now;
      try {
        Date.now = jest.fn(() => T0);
        await manager.processEvent(event("e1", "order.create", T0));
        Date.now = jest.fn(() => T0 + 5 * MINUTE);
        expect(await manager.rearmOverdueWaits(domain, "w")).toHaveLength(1);
        await manager.processEvent(scheduled[1].event);
        const [ctx] = await contexts("w");
        expect(ctx.currentNodeId).toBe("end");
        expect(ctx.nodeState.wait.resolvedBy).toBe("timeout");
      } finally {
        Date.now = originalNow;
      }
    });
  });
});
