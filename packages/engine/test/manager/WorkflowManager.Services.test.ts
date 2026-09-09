// @ts-nocheck
import type { Workflow } from "@omega-flow/types";
import {
  WorkflowManager,
  InMemoryWorkflowStore,
  InMemoryWorkflowMemory,
  InMemoryWorkflowScheduler,
} from "../../src/manager";
import defaultNodeModels from "../../src/nodes";
import NodeModel from "../../src/engine/NodeModel";

const testDomain = "shop-42";
const subjectId = "client:7";

/** Node that records the services it was handed on every visit. */
const seen: any[] = [];

class ProbeModel extends NodeModel {
  static create(node) {
    return new this(node);
  }

  async acceptEvent(event) {
    seen.push({
      services: this.services,
      instance: { ...this.services.instance },
      eventId: event.id,
    });
    return true;
  }

  async nextNode() {
    return this.getDefaultNext();
  }
}

const workflow: Workflow = {
  id: "wf-1",
  name: "Probe flow",
  flow: {
    nodes: [
      {
        id: "1",
        type: "Trigger",
        data: { params: { event: "order.create" } },
        position: { x: 0, y: 0 },
      },
      { id: "2", type: "Probe", data: {}, position: { x: 0, y: 100 } },
      { id: "3", type: "Exit", data: {}, position: { x: 0, y: 200 } },
    ],
    edges: [
      { id: "e1-2", source: "1", target: "2" },
      { id: "e2-3", source: "2", target: "3" },
    ],
  },
  options: { frequency: { type: "every_rematch" } },
};

const makeLogger = () => {
  const lines: any[] = [];
  const record = (level: string) => (event: string, meta: any) =>
    lines.push({ level, event, meta });
  return {
    lines,
    debug: record("debug"),
    info: record("info"),
    warn: record("warn"),
    error: record("error"),
  };
};

const setup = (config: any = {}, workflowDef: Workflow = workflow) => {
  const store = new InMemoryWorkflowStore([
    { domain: testDomain, workflow: workflowDef },
  ]);
  const memory = new InMemoryWorkflowMemory();
  const scheduler = new InMemoryWorkflowScheduler();
  const manager = new WorkflowManager({
    workflowStore: store,
    workflowMemory: memory,
    workflowScheduler: scheduler,
    nodeModels: { ...defaultNodeModels, Probe: ProbeModel },
    eventExtractor: () => [testDomain, subjectId],
    ...config,
  });
  scheduler.setWorkflowManager(manager);
  return { manager, memory, scheduler };
};

const orderCreated = (id = "evt-1") => ({
  id,
  type: "order.create",
  time: Date.now(),
  data: { storeId: testDomain, payload: { order_id: 5501 } },
});

beforeEach(() => {
  seen.length = 0;
});

describe("WorkflowManager node services", () => {
  it("hands nodes the engine-owned instance descriptor", async () => {
    const { manager, memory } = setup();

    await manager.processEvent(orderCreated());

    const probe = seen.find((s) => s.eventId === "evt-1");
    expect(probe).toBeDefined();
    expect(probe.instance.domain).toBe(testDomain);
    expect(probe.instance.subjectId).toBe(subjectId);
    expect(probe.instance.workflowId).toBe("wf-1");
    expect(probe.instance.instanceId).not.toBe("");

    // The id the node saw is the one that got persisted
    const contexts = await memory.getContexts(testDomain, "wf-1", subjectId);
    expect(contexts[0].instanceId).toBe(probe.instance.instanceId);
  });

  it("exposes the instance's trigger event to nodes", async () => {
    const { manager } = setup();

    await manager.processEvent(orderCreated());

    const probe = seen[seen.length - 1];
    expect(probe.instance.triggerEvent.id).toBe("evt-1");
    expect(probe.instance.triggerEvent.data.payload.order_id).toBe(5501);
  });

  it("merges host-provided nodeServices into every node", async () => {
    const shoperApi = { get: () => "ok" };
    const { manager } = setup({ nodeServices: { shoperApi } });

    await manager.processEvent(orderCreated());

    expect(seen[seen.length - 1].services.shoperApi).toBe(shoperApi);
  });

  it("builds nodeServices per event when given a factory", async () => {
    const calls: any[] = [];
    const { manager } = setup({
      nodeServices: (context) => {
        calls.push(context);
        return { account: `account-for-${context.event.id}` };
      },
    });

    await manager.processEvent(orderCreated("evt-a"));

    expect(calls).toHaveLength(1);
    expect(calls[0].domain).toBe(testDomain);
    expect(calls[0].subjectId).toBe(subjectId);
    expect(calls[0].workflowId).toBe("wf-1");
    expect(seen[seen.length - 1].services.account).toBe("account-for-evt-a");
  });

  it("does not let a host override engine-owned service keys", async () => {
    const { manager, scheduler } = setup({
      nodeServices: {
        scheduler: "hijacked",
        instance: { workflowId: "hijacked" },
      },
    });

    await manager.processEvent(orderCreated());

    const probe = seen[seen.length - 1];
    expect(probe.services.scheduler).toBe(scheduler);
    expect(probe.instance.workflowId).toBe("wf-1");
  });
});

describe("WorkflowManager logging", () => {
  it("emits correlated lifecycle events", async () => {
    const logger = makeLogger();
    const { manager } = setup({ logger });

    await manager.processEvent(orderCreated());

    const names = logger.lines.map((l) => l.event);
    expect(names).toContain("instance.started");
    expect(names).toContain("instance.step");
    expect(names).toContain("instance.completed");

    const started = logger.lines.find((l) => l.event === "instance.started");
    expect(started.meta.domain).toBe(testDomain);
    expect(started.meta.subjectId).toBe(subjectId);
    expect(started.meta.workflowId).toBe("wf-1");
    expect(started.meta.instanceId).toBeTruthy();
    expect(started.meta.eventId).toBe("evt-1");
    // The trigger event payload must not be dumped into every line
    expect(started.meta.triggerEvent).toBeUndefined();
  });

  it("resolves a logger per event when given a factory", async () => {
    const loggers: Record<string, any> = {};
    const { manager } = setup({
      logger: (event) => {
        loggers[event.id] = loggers[event.id] ?? makeLogger();
        return loggers[event.id];
      },
    });

    await manager.processEvent(orderCreated("evt-x"));
    await manager.processEvent(orderCreated("evt-y"));

    expect(Object.keys(loggers).sort()).toEqual(["evt-x", "evt-y"]);
    expect(loggers["evt-x"].lines.every((l) => l.meta.eventId === "evt-x")).toBe(
      true
    );
  });

  it("reports a failing workflow instead of swallowing it", async () => {
    class BoomModel extends NodeModel {
      static create(node) {
        return new this(node);
      }
      async acceptEvent() {
        throw new Error("node exploded");
      }
      async nextNode() {
        return null;
      }
    }

    const logger = makeLogger();
    const store = new InMemoryWorkflowStore([
      {
        domain: testDomain,
        workflow: {
          ...workflow,
          flow: {
            ...workflow.flow,
            nodes: workflow.flow.nodes.map((n) =>
              n.id === "2" ? { ...n, type: "Boom" } : n
            ),
          },
        },
      },
    ]);
    const manager = new WorkflowManager({
      workflowStore: store,
      workflowMemory: new InMemoryWorkflowMemory(),
      workflowScheduler: new InMemoryWorkflowScheduler(),
      nodeModels: { ...defaultNodeModels, Boom: BoomModel },
      eventExtractor: () => [testDomain, subjectId],
      logger,
    });

    await manager.processEvent(orderCreated());

    const failure = logger.lines.find((l) => l.event === "instance.error");
    expect(failure.level).toBe("error");
    expect(failure.meta.phase).toBe("start");
    expect(failure.meta.error.message).toBe("node exploded");

    const swallowed = logger.lines.find((l) => l.event === "workflow.error");
    expect(swallowed.meta.workflowId).toBe("wf-1");
  });

  it("routes dropped deliveries to the configured logger", async () => {
    const logger = makeLogger();
    const { manager } = setup({ logger });
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});

    const delivered = await manager["deliverEvent"](
      testDomain,
      "wf-1",
      subjectId,
      "instance-that-never-existed",
      orderCreated(),
      logger
    );

    expect(delivered).toBe(false);
    const dropped = logger.lines.find((l) => l.event === "delivery.dropped");
    expect(dropped.level).toBe("warn");
    expect(dropped.meta.reason).toBe("instance_not_found");
    expect(dropped.meta.instanceId).toBe("instance-that-never-existed");
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("logs skipped workflows with a reason", async () => {
    const logger = makeLogger();
    const { manager } = setup({ logger }, { ...workflow, options: { enabled: false } });

    await manager.processEvent(orderCreated());

    const skipped = logger.lines.find((l) => l.event === "instance.skipped");
    expect(skipped.level).toBe("debug");
    expect(skipped.meta.reason).toBe("workflow_disabled");
  });
});
