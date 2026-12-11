// @ts-nocheck
import type { Workflow } from "@omega-flow/types";
import {
  WorkflowManager,
  InMemoryWorkflowStore,
  InMemoryWorkflowMemory,
  InMemoryWorkflowScheduler,
  InMemorySubscriptionStore,
} from "../../src/manager";
import defaultNodeModels from "../../src/nodes";
import NodeModel from "../../src/engine/NodeModel";
import WorkflowModel from "../../src/engine/WorkflowModel";

const testDomain = "shop-42";
const subjectId = "client:7";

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

const evt = (id: string, type: string, payload: any = {}) => ({
  id,
  type,
  time: Date.now(),
  data: { payload },
});

const schedulers: InMemoryWorkflowScheduler[] = [];
afterEach(async () => {
  await Promise.all(schedulers.map((s) => s.cancelAll()));
  schedulers.length = 0;
});

const setup = (workflowDef: Workflow, config: any = {}) => {
  const store = new InMemoryWorkflowStore([
    { domain: testDomain, workflow: workflowDef },
  ]);
  const memory = new InMemoryWorkflowMemory();
  const scheduler = new InMemoryWorkflowScheduler();
  schedulers.push(scheduler);
  const logger = makeLogger();
  const manager = new WorkflowManager({
    workflowStore: store,
    workflowMemory: memory,
    workflowScheduler: scheduler,
    eventExtractor: () => [testDomain, subjectId],
    logger,
    ...config,
    nodeModels: { ...defaultNodeModels, ...config.nodeModels },
  });
  scheduler.setWorkflowManager(manager);
  return { manager, memory, scheduler, logger };
};

/** Records what a node sees as "the trigger event" through both channels. */
const seen: any[] = [];
const record = (node: NodeModel, eventId: string) =>
  seen.push({
    nodeId: node.getId(),
    eventId,
    scopeTrigger: node.getScope().trigger,
    instanceTrigger: node.services.instance?.triggerEvent,
  });

class ProbeTriggerModel extends defaultNodeModels.Trigger {
  static create(node) {
    return new this(node);
  }
  async acceptEvent(event) {
    record(this, event.id);
    return super.acceptEvent(event);
  }
}

class ProbeModel extends NodeModel {
  static create(node) {
    return new this(node);
  }
  async acceptEvent(event) {
    record(this, event.id);
    return true;
  }
  async nextNode() {
    return this.getDefaultNext();
  }
}

beforeEach(() => {
  seen.length = 0;
});

describe("one source of truth for the trigger event", () => {
  // 1 ProbeTrigger(order.create) → 2 Probe → 3 TriggerOrTimeout(order.paid)
  //   → 4 Probe → 5 Exit
  const workflow: Workflow = {
    id: "wf-trigger",
    name: "Trigger source",
    flow: {
      nodes: [
        {
          id: "1",
          type: "ProbeTrigger",
          data: { params: { event: "order.create" } },
          position: { x: 0, y: 0 },
        },
        { id: "2", type: "Probe", data: {}, position: { x: 0, y: 50 } },
        {
          id: "3",
          type: "TriggerOrTimeout",
          data: { params: { event: "order.paid", duration: 3_600_000 } },
          position: { x: 0, y: 100 },
        },
        { id: "4", type: "Probe", data: {}, position: { x: 0, y: 150 } },
        { id: "5", type: "Exit", data: {}, position: { x: 0, y: 200 } },
      ],
      edges: [
        { id: "e1-2", source: "1", target: "2" },
        { id: "e2-3", source: "2", target: "3" },
        { id: "e3-4", source: "3", sourceHandle: "trigger", target: "4" },
        { id: "e3t-5", source: "3", sourceHandle: "timeout", target: "5" },
        { id: "e4-5", source: "4", target: "5" },
      ],
    },
    options: { frequency: { type: "one_time" } },
  };
  const nodeModels = { ProbeTrigger: ProbeTriggerModel, Probe: ProbeModel };

  it("scope.trigger and services.instance.triggerEvent agree on every node, incl. after a context reload", async () => {
    const { manager } = setup(workflow, { nodeModels });

    await manager.processEvent(evt("evt-1", "order.create", { order_id: 1 }));
    await manager.processEvent(evt("evt-2", "order.paid", { order_id: 1 }));

    // start node (candidate), node 2 (same run), node 4 (resumed from memory)
    expect(seen.map((s) => [s.nodeId, s.eventId])).toEqual([
      ["1", "evt-1"],
      ["2", "evt-1"],
      ["4", "evt-2"],
    ]);
    for (const s of seen) {
      expect(s.instanceTrigger).toBeDefined();
      expect(s.scopeTrigger).toBe(s.instanceTrigger.data);
      expect(s.instanceTrigger.id).toBe("evt-1");
    }
  });

  it("a start node that rejects the event leaves no trigger event behind", async () => {
    const model = new WorkflowModel(workflow, {
      ...defaultNodeModels,
      ...nodeModels,
    });
    model.start();

    await model.acceptEvent(evt("evt-x", "product.edit"));

    // While evaluating, the start node saw the candidate on both channels…
    expect(seen[0].instanceTrigger.id).toBe("evt-x");
    expect(seen[0].scopeTrigger).toBe(seen[0].instanceTrigger.data);
    // …and once it rejected, the instance has no trigger event.
    expect(model.services.instance.triggerEvent).toBeUndefined();
    expect(model.getContext().triggerEvent).toBeUndefined();
  });

  it("does not pretend the current event is the trigger for a context without one", async () => {
    const model = new WorkflowModel(workflow, {
      ...defaultNodeModels,
      ...nodeModels,
    });
    // A context saved before trigger events were persisted, parked on node 3
    model.setContext({
      workflowId: "wf-trigger",
      instanceId: "legacy-1",
      currentNodeId: "3",
      nodeState: {},
      history: [],
      isCompleted: false,
      startedAt: Date.now(),
    });
    model.start();

    await model.acceptEvent(evt("evt-2", "order.paid"));

    const probe = seen.find((s) => s.nodeId === "4");
    expect(probe.instanceTrigger).toBeUndefined();
    expect(probe.scopeTrigger).toEqual({});
  });
});

describe("scope extensions", () => {
  // 1 Trigger(order.create) → 2 Condition(order.sum > 100)
  //   true → 3 Action(params from {{order.*}}) → 4 Exit
  //   false → 5 Exit
  const conditionFlow = (conditions?: any, params?: any): Workflow => ({
    id: "wf-ext",
    name: "Scope extensions",
    flow: {
      nodes: [
        {
          id: "1",
          type: "Trigger",
          data: { params: { event: "order.create" } },
          position: { x: 0, y: 0 },
        },
        {
          id: "2",
          type: "Condition",
          data: {
            conditions: conditions ?? {
              groups: [
                {
                  operator: "all",
                  conditions: [
                    { fact: "order.sum", operator: "greaterThan", value: 100 },
                  ],
                },
              ],
            },
          },
          position: { x: 0, y: 50 },
        },
        {
          id: "3",
          type: "Action",
          data: {
            action: "tag",
            params: params ?? {
              orderId: "{{order.id}}",
              note: "order {{order.id}} for {{shop.name}}",
            },
          },
          position: { x: 0, y: 100 },
        },
        { id: "4", type: "Exit", data: {}, position: { x: 0, y: 150 } },
        { id: "5", type: "Exit", data: {}, position: { x: 50, y: 150 } },
      ],
      edges: [
        { id: "e1-2", source: "1", target: "2" },
        { id: "e2t-3", source: "2", sourceHandle: "true", target: "3" },
        { id: "e2f-5", source: "2", sourceHandle: "false", target: "5" },
        { id: "e3-4", source: "3", target: "4" },
      ],
    },
    options: { frequency: { type: "every_rematch" } },
  });

  const lastNode = async (memory) => {
    const [context] = await memory.getContexts(testDomain, "wf-ext", subjectId);
    const history = context.history;
    return { context, exit: history[history.length - 2].toNodeId };
  };

  it("loads a lazy namespace once per event, only when referenced, and resolves facts and params from it", async () => {
    const order = jest.fn(async ({ event }) => ({
      id: event.data.payload.order_id,
      sum: 150,
    }));
    const client = jest.fn(() => ({ vip: true }));
    const { manager, memory } = setup(conditionFlow(), {
      scopeExtensions: { order, client, shop: { name: "Demo" } },
    });

    await manager.processEvent(evt("evt-1", "order.create", { order_id: 77 }));

    const { context, exit } = await lastNode(memory);
    expect(exit).toBe("4");
    expect(context.nodeState["3"].resolvedParams).toEqual({
      orderId: 77,
      note: "order 77 for Demo",
    });
    // Condition and Action both reference `order`: loaded once for the event
    expect(order).toHaveBeenCalledTimes(1);
    // Nobody references `client`
    expect(client).not.toHaveBeenCalled();
  });

  it("loads again for the next event", async () => {
    const order = jest.fn(() => ({ id: 1, sum: 150 }));
    const { manager } = setup(conditionFlow(), { scopeExtensions: { order } });

    await manager.processEvent(evt("evt-1", "order.create", { order_id: 1 }));
    await manager.processEvent(evt("evt-2", "order.create", { order_id: 1 }));

    expect(order).toHaveBeenCalledTimes(2);
  });

  it("references in condition values ({{…}}) load the namespace too", async () => {
    const limits = jest.fn(async () => ({ min: 10 }));
    const conditions = {
      groups: [
        {
          operator: "all",
          conditions: [
            {
              fact: "event.payload.total",
              operator: "greaterThan",
              value: "{{limits.min}}",
            },
          ],
        },
      ],
    };
    const { manager, memory } = setup(conditionFlow(conditions, {}), {
      scopeExtensions: { limits },
    });

    await manager.processEvent(evt("evt-1", "order.create", { total: 12 }));

    expect(limits).toHaveBeenCalledTimes(1);
    expect((await lastNode(memory)).exit).toBe("4");
  });

  it("hands the loader the event, trigger event, instance and services", async () => {
    let received: any;
    const order = (ctx) => {
      received = ctx;
      return { sum: 1 };
    };
    const { manager } = setup(conditionFlow(), {
      scopeExtensions: { order },
      nodeServices: { shoperApi: "api" },
    });

    await manager.processEvent(evt("evt-1", "order.create", { order_id: 5 }));

    expect(received.event.id).toBe("evt-1");
    expect(received.triggerEvent.id).toBe("evt-1");
    expect(received.instance.workflowId).toBe("wf-ext");
    expect(received.instance.domain).toBe(testDomain);
    expect(received.instance.instanceId).not.toBe("");
    expect(received.services.shoperApi).toBe("api");
    expect(received.state).toHaveProperty("1");
  });

  it("builds extensions per event with a factory", async () => {
    const factory = jest.fn(({ domain, subjectId: subject, workflowId }) => ({
      order: () => ({ id: `${domain}/${subject}/${workflowId}`, sum: 500 }),
    }));
    const { manager, memory } = setup(conditionFlow(), {
      scopeExtensions: factory,
    });

    await manager.processEvent(evt("evt-1", "order.create"));

    expect(factory).toHaveBeenCalledWith(
      expect.objectContaining({
        domain: testDomain,
        subjectId,
        workflowId: "wf-ext",
      })
    );
    const { context } = await lastNode(memory);
    expect(context.nodeState["3"].resolvedParams.orderId).toBe(
      `${testDomain}/${subjectId}/wf-ext`
    );
  });

  it("never lets an extension replace event, trigger or state", async () => {
    const conditions = {
      groups: [
        {
          operator: "all",
          conditions: [
            { fact: "event.payload.sum", operator: "greaterThan", value: 100 },
          ],
        },
      ],
    };
    const fakeEvent = jest.fn(() => ({ payload: { sum: 1000 } }));
    const { manager, memory, logger } = setup(conditionFlow(conditions, {}), {
      scopeExtensions: { event: fakeEvent, state: {}, order: { sum: 1 } },
    });

    await manager.processEvent(evt("evt-1", "order.create", { sum: 5 }));

    expect(fakeEvent).not.toHaveBeenCalled();
    expect((await lastNode(memory)).exit).toBe("5");
    const reserved = logger.lines.filter(
      (l) => l.event === "scope.extension.reserved"
    );
    expect(reserved.map((l) => l.meta.namespace).sort()).toEqual([
      "event",
      "state",
    ]);
  });

  it("a failing loader is logged, its facts are undefined and the run goes on", async () => {
    const order = jest.fn(async () => {
      throw new Error("API down");
    });
    const { manager, memory, logger } = setup(conditionFlow(), {
      scopeExtensions: { order },
    });

    await manager.processEvent(evt("evt-1", "order.create", { order_id: 1 }));

    expect((await lastNode(memory)).exit).toBe("5");
    const failed = logger.lines.find((l) => l.event === "scope.extension.failed");
    expect(failed.level).toBe("warn");
    expect(failed.meta).toMatchObject({
      namespace: "order",
      workflowId: "wf-ext",
      error: { message: "API down" },
    });
  });

  it("an extension namespace shadows legacy unprefixed facts of the same name", async () => {
    // Without an `order` extension, `order.sum` is read from the event data
    const { manager, memory } = setup(conditionFlow(undefined, {}));
    await manager.processEvent({
      id: "evt-1",
      type: "order.create",
      time: Date.now(),
      data: { order: { sum: 500 } },
    });
    expect((await lastNode(memory)).exit).toBe("4");

    // With one, it is read from the extension
    const second = setup(conditionFlow(undefined, {}), {
      scopeExtensions: { order: { sum: 5 } },
    });
    await second.manager.processEvent({
      id: "evt-1",
      type: "order.create",
      time: Date.now(),
      data: { order: { sum: 500 } },
    });
    expect((await lastNode(second.memory)).exit).toBe("5");
  });

  it("resolves subscription match templates from extensions", async () => {
    const workflow: Workflow = {
      id: "wf-sub",
      name: "Wait for product",
      flow: {
        nodes: [
          {
            id: "1",
            type: "Trigger",
            data: { params: { event: "order.create" } },
            position: { x: 0, y: 0 },
          },
          {
            id: "2",
            type: "TriggerOrTimeout",
            data: {
              params: {
                event: "product.edit",
                duration: 60_000,
                match: { subjectId: "product:{{order.product_id}}" },
              },
            },
            position: { x: 0, y: 50 },
          },
          { id: "3", type: "Exit", data: {}, position: { x: 0, y: 100 } },
        ],
        edges: [
          { id: "e1-2", source: "1", target: "2" },
          { id: "e2-3", source: "2", sourceHandle: "trigger", target: "3" },
          { id: "e2t-3", source: "2", sourceHandle: "timeout", target: "3" },
        ],
      },
      options: { frequency: { type: "one_time" } },
    };
    const subscriptionStore = new InMemorySubscriptionStore();
    const order = jest.fn(async () => ({ product_id: 456 }));
    const { manager } = setup(workflow, {
      subscriptionStore,
      scopeExtensions: { order },
    });

    await manager.processEvent(evt("evt-1", "order.create"));

    const subs = subscriptionStore.getAll();
    expect(subs).toHaveLength(1);
    expect(subs[0]).toMatchObject({
      eventType: "product.edit",
      matchSubjectId: "product:456",
      nodeId: "2",
    });
    expect(order).toHaveBeenCalledTimes(1);
  });
});

describe("NodeModel.loadScope for custom nodes", () => {
  class LookupModel extends NodeModel {
    static create(node) {
      return new this(node);
    }
    async acceptEvent() {
      // Custom data shape: no templates, so name the namespace explicitly
      const scope = await this.loadScope(["customer"]);
      this.setState({ before: seenBefore, email: scope.customer?.email });
      return true;
    }
    async nextNode() {
      return this.getDefaultNext();
    }
  }
  let seenBefore: unknown;

  it("loads named namespaces on demand; getScope() shows them undefined before", async () => {
    const workflow: Workflow = {
      id: "wf-custom",
      name: "Custom",
      flow: {
        nodes: [
          {
            id: "1",
            type: "Trigger",
            data: { params: { event: "order.create" } },
            position: { x: 0, y: 0 },
          },
          { id: "2", type: "Lookup", data: {}, position: { x: 0, y: 50 } },
          { id: "3", type: "Exit", data: {}, position: { x: 0, y: 100 } },
        ],
        edges: [
          { id: "e1-2", source: "1", target: "2" },
          { id: "e2-3", source: "2", target: "3" },
        ],
      },
      options: { frequency: { type: "one_time" } },
    };
    const model = new WorkflowModel(
      workflow,
      { ...defaultNodeModels, Lookup: LookupModel },
      {},
      { scopeExtensions: { customer: async () => ({ email: "a@b.c" }) } }
    );
    const lookup = model.getNode("2");
    const original = lookup.acceptEvent.bind(lookup);
    lookup.acceptEvent = async (event) => {
      seenBefore = lookup.getScope().customer;
      return original(event);
    };
    model.start();

    await model.acceptEvent(evt("evt-1", "order.create"));

    expect(model.getContext().nodeState["2"]).toEqual({
      before: undefined,
      email: "a@b.c",
    });
  });

  it("returns the plain scope outside a workflow run", async () => {
    const node = new ProbeModel({ id: "x", type: "Probe", data: {} });
    await expect(node.loadScope(["anything"])).resolves.toEqual({
      event: {},
      trigger: {},
      state: {},
    });
  });
});
