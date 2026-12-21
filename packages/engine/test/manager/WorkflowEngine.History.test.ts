// @ts-nocheck
import { type Event, type Workflow } from "@omega-flow/types";
import {
  WorkflowManager,
  InMemoryWorkflowStore,
  InMemoryWorkflowMemory,
  createResumeEvent,
} from "../../src/manager";
import nodeTypes from "../../src/nodes";
import ActionModel from "../../src/nodes/ActionModel";

/**
 * Alfa A0.2: history items carry the event that caused them and the outcome
 * the node reported (condition branch, action result, trigger vs timeout);
 * a declined action leaves an `outcome` item; the history can be capped.
 */
describe("WorkflowManager: richer run history", () => {
  const domain = "shop";
  const pos = { x: 0, y: 0 };
  const gate = { open: true, fail: false };

  /** Declines while the gate is closed, reports failed when asked to. */
  class HostAction extends ActionModel {
    static create(node) {
      return new this(node);
    }
    async acceptEvent(event: Event) {
      // Once parked after a decline, only a resume is retried (the host's
      // job; other events reaching the parked node are ignored silently).
      if (this.getState()?.declined && event.type !== "system:resume") {
        return false;
      }
      if (!gate.open) {
        this.setState({ declined: true });
        this.reportOutcome({ result: "declined", reason: "limit_reached" });
        return false;
      }
      this.setState({ declined: false });
      if (gate.fail) {
        this.reportOutcome({ result: "failed", reason: "smtp_error", data: { code: 550 } });
      }
      return true;
    }
  }

  const conditionWorkflow: Workflow = {
    id: "cond",
    name: "cond",
    flow: {
      nodes: [
        { id: "start", type: "Trigger", data: { params: { event: "order.create" } }, position: pos },
        {
          id: "big",
          type: "Condition",
          data: {
            conditions: {
              groups: [
                { operator: "all", conditions: [{ fact: "amount", operator: "greaterThan", value: 100 }] },
              ],
            },
          },
          position: pos,
        },
        { id: "send", type: "Action", data: { action: "email.send" }, position: pos },
        { id: "end", type: "Exit", data: {}, position: pos },
      ],
      edges: [
        { id: "e1", source: "start", target: "big" },
        { id: "e2", source: "big", target: "send", sourceHandle: "true" },
        { id: "e3", source: "big", target: "end", sourceHandle: "false" },
        { id: "e4", source: "send", target: "end" },
      ],
    },
    options: { frequency: { type: "one_time" } },
  };

  let memory: InMemoryWorkflowMemory;
  let steps: any[];
  let ended: any[];

  const makeManager = (extra = {}) =>
    new WorkflowManager({
      workflowStore: new InMemoryWorkflowStore([{ domain, workflow: conditionWorkflow }]),
      workflowMemory: memory,
      workflowScheduler: { schedule: async () => "s", cancel: async () => true },
      nodeModels: { ...nodeTypes, Action: HostAction },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      lifecycleHooks: {
        onStep: (p) => steps.push(p),
        onInstanceEnded: (p) => ended.push(p),
      },
      ...extra,
    });

  const order = (id: string, amount: number): Event => ({
    id,
    type: "order.create",
    time: Date.now(),
    domain,
    subjectId: "client:1",
    data: { amount },
  });

  beforeEach(() => {
    gate.open = true;
    gate.fail = false;
    memory = new InMemoryWorkflowMemory();
    steps = [];
    ended = [];
  });

  const historyOf = async () => {
    const [ctx] = await memory.getContexts(domain, "cond", "client:1");
    return ctx.history;
  };

  it("records event id/type and the condition branch on each item", async () => {
    await makeManager().processEvent(order("o1", 50));

    const history = await historyOf();
    expect(history.map((h) => [h.type, h.fromNodeId, h.toNodeId])).toEqual([
      ["started", null, "start"],
      ["step", "start", "big"],
      ["step", "big", "end"],
      ["completed", "end", null],
    ]);
    for (const item of history) {
      expect(item.eventId).toBe("o1");
      expect(item.eventType).toBe("order.create");
    }
    expect(history[1].outcome).toBeUndefined();
    expect(history[2].outcome).toEqual({ branch: "false" });
    expect(steps[1].outcome).toEqual({ branch: "false" });
  });

  it("records an action result: done by default, failed when the node says so", async () => {
    await makeManager().processEvent(order("o1", 500));
    let history = await historyOf();
    expect(history[2].outcome).toEqual({ branch: "true" });
    expect(history[3]).toMatchObject({ type: "step", fromNodeId: "send", outcome: { result: "done" } });

    memory = new InMemoryWorkflowMemory();
    gate.fail = true;
    await makeManager().processEvent(order("o2", 500));
    history = await historyOf();
    expect(history[3].outcome).toEqual({ result: "failed", reason: "smtp_error", data: { code: 550 } });
  });

  it("a declined action leaves an outcome item; the resume step follows it", async () => {
    gate.open = false;
    const manager = makeManager();
    await manager.processEvent(order("o1", 500));

    let history = await historyOf();
    expect(history.at(-1)).toMatchObject({
      type: "outcome",
      fromNodeId: "send",
      toNodeId: "send",
      eventId: "o1",
      outcome: { result: "declined", reason: "limit_reached" },
    });
    // Outcome items are not steps: no onStep for them.
    expect(steps.map((s) => `${s.fromNodeId}->${s.toNodeId}`)).toEqual(["start->big", "big->send"]);

    gate.open = true;
    const [ref] = await manager.listInstancesOnNode(domain, "cond", "send");
    const resume = createResumeEvent({ ...ref, nodeId: "send" });
    await manager.processEvent(resume);

    history = await historyOf();
    expect(history.slice(-2).map((h) => [h.type, h.eventType, h.outcome])).toEqual([
      ["step", "system:resume", { result: "done" }],
      ["completed", "system:resume", undefined],
    ]);
    expect(ended).toHaveLength(1);
  });

  it("an ignored event leaves no history item", async () => {
    gate.open = false;
    const manager = makeManager();
    await manager.processEvent(order("o1", 500));
    const before = (await historyOf()).length;

    // Not addressed to the instance and not a start (one_time would not start a new
    // one under the same subject, so use another event type).
    await manager.processEvent({ ...order("x", 1), type: "product.update" });
    expect((await historyOf()).length).toBe(before);
  });

  it("caps the history: keeps the started item, drops the oldest, counts them", async () => {
    gate.open = false;
    const manager = makeManager({ maxHistoryItems: 3 });
    await manager.processEvent(order("o1", 500));
    const [ref] = await manager.listInstancesOnNode(domain, "cond", "send");

    // Each declined resume adds an outcome item.
    for (let i = 0; i < 4; i++) {
      await manager.processEvent(createResumeEvent({ ...ref, nodeId: "send" }));
    }
    let [ctx] = await memory.getContexts(domain, "cond", "client:1");
    // started, start->big, big->send, outcome + 4 outcomes = 8 recorded, 3 kept
    expect(ctx.history).toHaveLength(3);
    expect(ctx.history[0].type).toBe("started");
    expect(ctx.history.slice(1).every((h) => h.type === "outcome")).toBe(true);
    expect(ctx.historyDropped).toBe(5);

    // Hooks still see the new items after the cap dropped older ones.
    gate.open = true;
    steps = [];
    await manager.processEvent(createResumeEvent({ ...ref, nodeId: "send" }));
    [ctx] = await memory.getContexts(domain, "cond", "client:1");
    expect(steps.map((s) => `${s.fromNodeId}->${s.toNodeId}`)).toEqual(["send->end"]);
    // `send` was entered in a dropped item; `end` is new for this run.
    expect(steps[0]).toMatchObject({ firstEntry: true });
    expect(ended).toHaveLength(1);
    expect(ctx.history).toHaveLength(3);
    expect(ctx.historyDropped).toBe(7);
  });

  it("records the event on an ended item", async () => {
    gate.open = false;
    const manager = makeManager();
    await manager.processEvent(order("o1", 500));
    const [ref] = await manager.listInstancesOnNode(domain, "cond", "send");
    await manager.endInstance(domain, "cond", ref.subjectId, ref.instanceId, { reason: "ended_by_user" });

    const history = await historyOf();
    expect(history.at(-1)).toMatchObject({ type: "ended", reason: "ended_by_user" });
    expect(typeof history.at(-1).eventType).toBe("string");
  });
});
