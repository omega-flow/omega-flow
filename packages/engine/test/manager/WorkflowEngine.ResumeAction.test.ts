// @ts-nocheck
import { type Event, type Workflow, RESUME_EVENT_TYPE } from "@omega-flow/types";
import {
  WorkflowManager,
  InMemoryWorkflowStore,
  InMemoryWorkflowMemory,
  createResumeEvent,
} from "../../src/manager";
import nodeTypes from "../../src/nodes";
import ActionModel from "../../src/nodes/ActionModel";

/**
 * Alfa A1.5: an action that declines an event (e.g. a send that hits a usage
 * limit) leaves the instance parked on the action; once the reason is gone
 * the host re-drives it with an instance-addressed `system:resume` event.
 */
describe("WorkflowManager: declining action re-driven by system:resume", () => {
  const domain = "shop";
  const gate = { open: false };
  let sends: string[];

  /** Sends only while the gate is open; otherwise declines and stays put. */
  class LimitedAction extends ActionModel {
    static create(node) {
      return new this(node);
    }
    async acceptEvent(event: Event) {
      if (!gate.open) {
        this.setState({ declined: true });
        return false;
      }
      sends.push(event.type);
      this.setState({ declined: false });
      return true;
    }
  }

  const workflow: Workflow = {
    id: "w",
    name: "w",
    flow: {
      nodes: [
        { id: "start", type: "Trigger", data: { params: { event: "order.create" } }, position: { x: 0, y: 0 } },
        { id: "send", type: "Action", data: { action: "email.send" }, position: { x: 0, y: 0 } },
        { id: "end", type: "Exit", data: {}, position: { x: 0, y: 0 } },
      ],
      edges: [
        { id: "e1", source: "start", target: "send" },
        { id: "e2", source: "send", target: "end" },
      ],
    },
    options: { frequency: { type: "one_time" } },
  };

  let memory: InMemoryWorkflowMemory;
  let manager: WorkflowManager;
  let calls: string[];
  let logs: { event: string; meta: any }[];

  beforeEach(() => {
    gate.open = false;
    sends = [];
    calls = [];
    logs = [];
    memory = new InMemoryWorkflowMemory();
    const log = (event, meta) => logs.push({ event, meta });
    manager = new WorkflowManager({
      workflowStore: new InMemoryWorkflowStore([{ domain, workflow }]),
      workflowMemory: memory,
      workflowScheduler: { schedule: async () => "s", cancel: async () => true },
      nodeModels: { ...nodeTypes, Action: LimitedAction },
      logger: { debug: log, info: log, warn: log, error: log },
      lifecycleHooks: {
        onInstanceStarted: () => calls.push("started"),
        onStep: ({ fromNodeId, toNodeId }) => calls.push(`${fromNodeId}->${toNodeId}`),
        onInstanceEnded: ({ reason }) => calls.push(`ended:${reason}`),
      },
    });
  });

  const start = () =>
    manager.processEvent({
      id: "o1",
      type: "order.create",
      time: Date.now(),
      domain,
      subjectId: "client:1",
      data: {},
    });

  it("parks the instance on the declining action, then completes it on resume", async () => {
    await start();

    // Parked on the action, persisted, counted as started.
    const parked = await manager.listInstancesOnNode(domain, "w", "send");
    expect(parked).toHaveLength(1);
    expect(sends).toEqual([]);
    expect(calls).toEqual(["started", "start->send"]);

    gate.open = true;
    calls = [];
    const resume = createResumeEvent({ ...parked[0], nodeId: "send" });
    expect(resume).toMatchObject({
      type: RESUME_EVENT_TYPE,
      domain,
      subjectId: "client:1",
      delivery: { workflowId: "w", instanceId: parked[0].instanceId, nodeId: "send" },
    });

    const result = await manager.processEvent(resume);

    expect(result.delivered).toBe(true);
    expect(sends).toEqual([RESUME_EVENT_TYPE]);
    expect(calls).toEqual(["send->end", "ended:completed"]);
    const [ctx] = await memory.getContexts(domain, "w", "client:1");
    expect(ctx.isCompleted).toBe(true);
  });

  it("a resume that is still declined keeps the instance parked", async () => {
    await start();
    const [ref] = await manager.listInstancesOnNode(domain, "w", "send");
    const result = await manager.processEvent(createResumeEvent({ ...ref, nodeId: "send" }));
    expect(result.delivered).toBe(false);
    expect(await manager.listInstancesOnNode(domain, "w", "send")).toHaveLength(1);
  });

  it("re-driving twice is harmless: the second resume is dropped", async () => {
    await start();
    const [ref] = await manager.listInstancesOnNode(domain, "w", "send");
    gate.open = true;
    await manager.processEvent(createResumeEvent({ ...ref, nodeId: "send" }));
    const again = await manager.processEvent(createResumeEvent({ ...ref, nodeId: "send" }));

    expect(again.delivered).toBe(false);
    expect(sends).toHaveLength(1);
    expect(logs.find((l) => l.event === "delivery.dropped").meta.reason).toBe(
      "instance_completed"
    );
  });

  it("a resume addressed at another node is dropped", async () => {
    await start();
    const [ref] = await manager.listInstancesOnNode(domain, "w", "send");
    gate.open = true;
    const result = await manager.processEvent(createResumeEvent({ ...ref, nodeId: "start" }));
    expect(result.delivered).toBe(false);
    expect(sends).toEqual([]);
    expect(logs.find((l) => l.event === "delivery.dropped").meta.reason).toBe(
      "node_advanced"
    );
  });

  it("a resume never starts an instance", async () => {
    gate.open = true;
    const result = await manager.processEvent(
      createResumeEvent({
        domain,
        workflowId: "w",
        subjectId: "client:9",
        instanceId: "nope",
        nodeId: "send",
      })
    );
    expect(result.delivered).toBe(false);
    expect(await memory.findContexts(domain, {})).toEqual([]);
  });
});
