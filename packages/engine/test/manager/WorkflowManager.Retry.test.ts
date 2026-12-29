// @ts-nocheck
import type { Event, Workflow } from "@omega-flow/types";
import {
  WorkflowManager,
  InMemoryWorkflowStore,
  InMemoryWorkflowMemory,
  InMemorySubscriptionStore,
  ProcessEventError,
} from "../../src/manager";
import { RetryableError } from "../../src/engine/retryable";
import nodeTypes from "../../src/nodes";
import { WorkflowBuilder } from "../helpers";

const domain = "shop";
const subjectId = "client:1";
const HOUR = 3_600_000;

/**
 * Memory like a remote store: contexts are copied in and out, writes are
 * version-checked, and single calls can be made to fail.
 */
class FlakyMemory extends InMemoryWorkflowMemory {
  /** (operation, workflowId) => "before" | "after" the write, or falsy */
  fail = (_op, _workflowId) => undefined;

  async getContexts(d, w, s) {
    if (this.fail("read", w)) throw new Error(`read failed: ${w}`);
    return structuredClone(await super.getContexts(d, w, s));
  }

  async saveContext(d, w, s, context) {
    const mode = this.fail("save", w);
    if (mode === "before") throw new Error(`save failed: ${w}`);
    const stored = (await super.getContexts(d, w, s)).find(
      (c) => c.instanceId === context.instanceId
    );
    if ((stored?.version ?? 0) !== (context.version ?? 0)) {
      throw new Error("version conflict");
    }
    await super.saveContext(
      d, w, s,
      structuredClone({ ...context, version: (context.version ?? 0) + 1 })
    );
    if (mode === "after") throw new Error(`response lost: ${w}`);
  }
}

/** trigger(order.create) -> action -> wait for order.paid (1 h) -> action -> exit */
const orderFlow = (id: string, frequency = { type: "every_match" }): Workflow => ({
  ...WorkflowBuilder.create(id, id)
    .addNode("start", "Trigger", { params: { event: "order.create" } })
    .addNode("welcome", "Action", { params: { action: "welcome" } })
    .addNode("paid", "TriggerOrTimeout", { params: { event: "order.paid", duration: HOUR } })
    .addNode("thanks", "Action", { params: { action: "thanks" } })
    .addNode("unpaid", "Action", { params: { action: "unpaid" } })
    .addNode("end", "Exit", {})
    .addEdge("start", "welcome")
    .addEdge("welcome", "paid")
    .addEdge("paid", "thanks", { sourceHandle: "trigger" })
    .addEdge("paid", "unpaid", { sourceHandle: "timeout" })
    .addEdge("thanks", "end")
    .addEdge("unpaid", "end")
    .build(),
  options: { frequency },
});

/** trigger(order.create) -> action -> exit: completes on the event itself */
const oneShot = (id: string, frequency): Workflow => ({
  ...WorkflowBuilder.create(id, id)
    .addNode("start", "Trigger", { params: { event: "order.create" } })
    .addNode("welcome", "Action", { params: { action: "welcome" } })
    .addNode("end", "Exit", {})
    .addEdge("start", "welcome")
    .addEdge("welcome", "end")
    .build(),
  options: { frequency },
});

describe("WorkflowManager retry after a transient failure", () => {
  let memory: FlakyMemory;
  let subscriptions: InMemorySubscriptionStore;
  let scheduled: Event[];
  let actions: string[];
  let hooks: string[];
  let logs: { level: string; event: string; meta: any }[];
  let onAction: (workflowId: string, action: string) => void;
  let scheduleError: Error | undefined;

  class RecordingAction extends nodeTypes.Action {
    static create(node) {
      return new this(node);
    }
    async acceptEvent(event) {
      const { workflowId } = this.services.instance;
      const { action } = this.getData().params;
      actions.push(`${workflowId}:${action}`);
      onAction(workflowId, action);
      return super.acceptEvent(event);
    }
  }

  const setup = (workflows: Workflow[], config = {}) => {
    const record = (level) => (event, meta) => logs.push({ level, event, meta });
    return new WorkflowManager({
      workflowStore: new InMemoryWorkflowStore(
        workflows.map((workflow) => ({ domain, workflow }))
      ),
      workflowMemory: memory,
      workflowScheduler: {
        schedule: async (event) => {
          if (scheduleError) throw scheduleError;
          scheduled.push(event);
          return `s${scheduled.length}`;
        },
        cancel: async () => true,
      },
      subscriptionStore: subscriptions,
      nodeModels: { ...nodeTypes, Action: RecordingAction },
      logger: {
        debug: record("debug"),
        info: record("info"),
        warn: record("warn"),
        error: record("error"),
      },
      lifecycleHooks: {
        onInstanceStarted: (p) => void hooks.push(`${p.workflowId}:started`),
        onInstanceEnded: (p) => void hooks.push(`${p.workflowId}:ended`),
      },
      ...config,
    });
  };

  const event = (type: string, over = {}): Event => ({
    id: `evt-${type}`,
    type,
    time: 1_700_000_000_000,
    domain,
    subjectId,
    data: {},
    ...over,
  });

  const contexts = (workflowId?: string) => memory.findContexts(domain, { workflowId });
  const failOnce = (op, workflowId, mode = "before") => {
    let left = 1;
    memory.fail = (o, w) => (o === op && w === workflowId && left-- > 0 ? mode : undefined);
  };
  const rejection = (promise) => promise.then(() => undefined, (e) => e);

  beforeEach(() => {
    memory = new FlakyMemory();
    subscriptions = new InMemorySubscriptionStore();
    scheduled = [];
    actions = [];
    hooks = [];
    logs = [];
    onAction = () => {};
    scheduleError = undefined;
  });

  describe("reporting", () => {
    it.each(["read", "save"])(
      "a failed %s of one workflow is reported after the others were handled",
      async (op) => {
        const manager = setup([orderFlow("a"), orderFlow("b"), orderFlow("c")]);
        failOnce(op, "b");

        const error = await rejection(manager.processEvent(event("order.create")));

        expect(error).toBeInstanceOf(ProcessEventError);
        expect(error).toMatchObject({
          retryable: true,
          eventId: "evt-order.create",
          eventType: "order.create",
          failures: [{ workflowId: "b", error: { message: `${op} failed: b` } }],
          cause: { message: `${op} failed: b` },
        });
        expect((await contexts()).map((c) => c.workflowId).sort()).toEqual(["a", "c"]);
        expect(logs.find((l) => l.event === "workflow.error").meta).toMatchObject({
          workflowId: "b",
          retryable: true,
        });
      }
    );

    it("collects the failures of several workflows", async () => {
      const manager = setup([orderFlow("a"), orderFlow("b"), orderFlow("c")]);
      memory.fail = (op, w) => (op === "save" && w !== "b" ? "before" : undefined);
      const error = await rejection(manager.processEvent(event("order.create")));
      expect(error.failures.map((f) => f.workflowId)).toEqual(["a", "c"]);
    });

    it("reports a timeout that could not be scheduled", async () => {
      const manager = setup([orderFlow("a")]);
      scheduleError = new Error("scheduler down");
      const error = await rejection(manager.processEvent(event("order.create")));
      expect(error.cause).toBe(scheduleError);
      expect(await contexts()).toEqual([]);

      scheduleError = undefined;
      await manager.processEvent(event("order.create"));
      expect(await contexts()).toHaveLength(1);
      expect(scheduled).toHaveLength(1);
    });

    it("reports a start gate that threw", async () => {
      const manager = setup([orderFlow("a")], {
        lifecycleHooks: {
          beforeStartInstance: () => {
            throw "usage store down";
          },
        },
      });
      const error = await rejection(manager.processEvent(event("order.create")));
      expect(error.cause.message).toBe("usage store down");
    });

    it("does not report a node error or an invalid definition", async () => {
      const broken = orderFlow("broken");
      broken.flow.nodes[1].type = "NoSuchNode";
      const manager = setup([broken, orderFlow("throws"), orderFlow("ok")]);
      onAction = (workflowId) => {
        if (workflowId === "throws") throw new Error("bug in a node");
      };
      await expect(manager.processEvent(event("order.create"))).resolves.toEqual({
        deliveries: [],
      });
      expect((await contexts()).map((c) => c.workflowId)).toEqual(["ok"]);
      expect(
        logs.filter((l) => l.event === "workflow.error").map((l) => l.meta.retryable)
      ).toEqual([false, false]);
    });

    it("an error's own `retryable` decides over its origin", async () => {
      const manager = setup([orderFlow("a")]);
      onAction = () => {
        throw new RetryableError("mail service throttled");
      };
      expect(await rejection(manager.processEvent(event("order.create")))).toBeInstanceOf(
        ProcessEventError
      );

      onAction = () => {};
      memory.saveContext = async () => {
        throw Object.assign(new Error("item too large"), { retryable: false });
      };
      await expect(manager.processEvent(event("order.create"))).resolves.toBeDefined();
    });

    it("isRetryableError can turn the reporting off", async () => {
      const seen = [];
      const manager = setup([orderFlow("a")], {
        isRetryableError: (error, info) => {
          seen.push([error.message, info.workflowId, info.retryable]);
          return false;
        },
      });
      failOnce("save", "a");
      await expect(manager.processEvent(event("order.create"))).resolves.toBeDefined();
      expect(seen).toEqual([["save failed: a", "a", true]]);
    });

    it("an addressed event rejects with the original error", async () => {
      const manager = setup([orderFlow("a")]);
      await manager.processEvent(event("order.create"));
      failOnce("save", "a");
      const error = await rejection(manager.processEvent(scheduled[0]));
      expect(error).not.toBeInstanceOf(ProcessEventError);
      expect(error.message).toBe("save failed: a");
    });
  });

  describe("redelivery", () => {
    it.each([
      ["every_match", { type: "every_match" }],
      ["every_rematch", { type: "every_rematch" }],
      ["one_time", { type: "one_time" }],
      ["default", undefined],
    ])("starts only the missing run (%s)", async (_name, frequency) => {
      for (const build of [orderFlow, oneShot]) {
        memory = new FlakyMemory();
        actions = [];
        hooks = [];
        const manager = setup(["a", "b", "c"].map((id) => build(id, frequency)));
        failOnce("save", "b");
        await rejection(manager.processEvent(event("order.create")));
        await manager.processEvent(event("order.create"));
        await manager.processEvent(event("order.create"));

        expect((await contexts()).map((c) => c.workflowId).sort()).toEqual(["a", "b", "c"]);
        expect(hooks.filter((h) => h.endsWith(":started")).sort()).toEqual([
          "a:started",
          "b:started",
          "c:started",
        ]);
        // The action of the failed attempt ran, and has to run again.
        expect(actions.sort()).toEqual(["a:welcome", "b:welcome", "b:welcome", "c:welcome"]);
      }
    });

    it("advances only the instance that missed the event", async () => {
      const manager = setup([orderFlow("a"), orderFlow("b")]);
      await manager.processEvent(event("order.create"));
      actions = [];
      failOnce("save", "b");
      await rejection(manager.processEvent(event("order.paid")));
      await manager.processEvent(event("order.paid"));

      expect(actions).toEqual(["a:thanks", "b:thanks", "b:thanks"]);
      expect((await contexts()).every((c) => c.isCompleted)).toBe(true);
      expect(hooks.filter((h) => h.endsWith(":ended"))).toEqual(["a:ended", "b:ended"]);

      // The timeouts of the finished waits change nothing.
      for (const timeout of scheduled) {
        expect((await manager.processEvent(timeout)).delivered).toBe(false);
      }
      expect(actions).not.toContain("a:unpaid");
    });

    it("an instance the event completed does not make room for a new one", async () => {
      // The start trigger is also the event that ends the running instance.
      const loop = {
        ...WorkflowBuilder.create("loop", "loop")
          .addNode("start", "Trigger", { params: { event: "ping" } })
          .addNode("mid", "Trigger", { params: { event: "mid" } })
          .addNode("again", "Trigger", { params: { event: "ping" } })
          .addNode("end", "Exit", {})
          .addEdge("start", "mid")
          .addEdge("mid", "again")
          .addEdge("again", "end")
          .build(),
        options: { frequency: { type: "every_rematch" } },
      };
      const manager = setup([loop, orderFlow("b")]);
      await manager.processEvent(event("ping", { id: "p1" }));
      await manager.processEvent(event("mid"));

      memory.fail = (op, w) => (op === "read" && w === "b" ? "before" : undefined);
      await rejection(manager.processEvent(event("ping", { id: "p2" })));
      memory.fail = () => undefined;
      await manager.processEvent(event("ping", { id: "p2" }));

      expect(await contexts("loop")).toEqual([
        expect.objectContaining({ isCompleted: true }),
      ]);
    });

    it("a save that went through although it failed is not repeated", async () => {
      const manager = setup([orderFlow("a")]);
      failOnce("save", "a", "after");
      await rejection(manager.processEvent(event("order.create")));
      await manager.processEvent(event("order.create"));
      expect(await contexts()).toHaveLength(1);
      expect(actions).toEqual(["a:welcome"]);
      expect(logs.filter((l) => l.event === "instance.skipped")).toEqual([
        expect.objectContaining({
          level: "info",
          meta: expect.objectContaining({ workflowId: "a", reason: "already_processed" }),
        }),
      ]);
    });

    it("recognises its start after the instance has moved on", async () => {
      const manager = setup([orderFlow("a")]);
      await manager.processEvent(event("order.create"));
      await manager.processEvent(event("order.paid"));
      await manager.processEvent(event("order.create"));
      expect(await contexts()).toHaveLength(1);
    });

    it("a stale read cannot store a second run", async () => {
      const manager = setup([orderFlow("a")]);
      await manager.processEvent(event("order.create"));
      jest.spyOn(memory, "getContexts").mockResolvedValueOnce([]);
      const error = await rejection(manager.processEvent(event("order.create")));
      expect(error.cause.message).toBe("version conflict");
      expect(await contexts()).toHaveLength(1);
    });

    it("keeps the instance id and the timeout of the failed attempt", async () => {
      const ids = [];
      const manager = setup([orderFlow("a")], {
        lifecycleHooks: { beforeStartInstance: (p) => void ids.push(p.instanceId) },
      });
      failOnce("save", "a");
      await rejection(manager.processEvent(event("order.create")));
      await manager.processEvent(event("order.create"));

      expect(ids[0]).toBe(ids[1]);
      expect(scheduled).toHaveLength(2);
      expect(scheduled[0]).toEqual(scheduled[1]);
      // Both timeouts may fire; the instance takes one.
      expect((await manager.processEvent(scheduled[0])).delivered).toBe(true);
      expect((await manager.processEvent(scheduled[1])).delivered).toBe(false);
      expect(actions.filter((a) => a === "a:unpaid")).toHaveLength(1);
    });

    it("tells events with the same id apart by their time", async () => {
      const manager = setup([orderFlow("a")]);
      await manager.processEvent(event("order.create"));
      await manager.processEvent(event("order.create", { time: 1_700_000_000_001 }));
      expect(await contexts()).toHaveLength(2);
    });

    it("gives every workflow, subject and domain its own instance id", async () => {
      const manager = setup([orderFlow("a"), orderFlow("b")]);
      await manager.processEvent(event("order.create"));
      await manager.processEvent(event("order.create", { subjectId: "client:2" }));
      const ids = (await contexts()).map((c) => c.instanceId);
      expect(new Set(ids).size).toBe(4);
    });
  });

  describe("a node asking for a retry", () => {
    /** trigger -> mail -> tag -> wait for order.paid (1 h) -> thanks | unpaid -> after */
    const mailThenTag = (id: string, frequency = { type: "every_match" }): Workflow => ({
      ...WorkflowBuilder.create(id, id)
        .addNode("start", "Trigger", { params: { event: "order.create" } })
        .addNode("mail", "Action", { params: { action: "mail" } })
        .addNode("tag", "Action", { params: { action: "tag" } })
        .addNode("paid", "TriggerOrTimeout", { params: { event: "order.paid", duration: HOUR } })
        .addNode("thanks", "Action", { params: { action: "thanks" } })
        .addNode("unpaid", "Action", { params: { action: "unpaid" } })
        .addNode("after", "Action", { params: { action: "after" } })
        .addEdge("start", "mail")
        .addEdge("mail", "tag")
        .addEdge("tag", "paid")
        .addEdge("paid", "thanks", { sourceHandle: "trigger" })
        .addEdge("paid", "unpaid", { sourceHandle: "timeout" })
        .addEdge("unpaid", "after")
        .build(),
      options: { frequency },
    });
    const throttle = (action: string, times: number, make = () => new RetryableError("throttled")) => {
      let left = times;
      onAction = (_w, a) => {
        if (a === action && left-- > 0) throw make();
      };
    };

    it.each([["every_match"], ["every_rematch"], ["one_time"]])(
      "goes on from that node on every redelivery (%s)",
      async (type) => {
        const steps = [];
        const manager = setup([mailThenTag("a", { type })], {
          lifecycleHooks: {
            beforeStartInstance: () => void steps.push("gate"),
            onInstanceStarted: () => void steps.push("started"),
            onStep: (p) => void steps.push(p.toNodeId),
          },
        });
        throttle("tag", 3);
        for (let i = 0; i < 3; i++) {
          const error = await rejection(manager.processEvent(event("order.create")));
          expect(error).toMatchObject({ retryable: true, cause: { message: "throttled" } });
          expect(await contexts()).toEqual([
            expect.objectContaining({
              currentNodeId: "tag",
              isCompleted: false,
              pendingEvent: { id: "evt-order.create", time: 1_700_000_000_000 },
            }),
          ]);
        }
        await manager.processEvent(event("order.create"));
        await manager.processEvent(event("order.create"));

        expect(actions).toEqual(["a:mail", "a:tag", "a:tag", "a:tag", "a:tag"]);
        expect(steps).toEqual(["gate", "started", "mail", "tag", "paid"]);
        const [context] = await contexts();
        expect(context.currentNodeId).toBe("paid");
        expect(context).not.toHaveProperty("pendingEvent");
        expect(context.history.map((h) => h.type)).toEqual(["started", "step", "step", "step"]);
      }
    );

    it("goes on after a timeout, whose own node the instance has left", async () => {
      const manager = setup([mailThenTag("a")]);
      await manager.processEvent(event("order.create"));
      actions = [];
      throttle("after", 2);
      const [timeout] = scheduled;
      for (let i = 0; i < 2; i++) {
        const error = await rejection(manager.processEvent(timeout));
        expect(error.message).toBe("throttled");
      }
      expect((await manager.processEvent(timeout)).delivered).toBe(true);
      expect((await manager.processEvent(timeout)).delivered).toBe(false);
      expect(actions).toEqual(["a:unpaid", "a:after", "a:after", "a:after"]);
      expect((await contexts())[0].isCompleted).toBe(true);
      expect(hooks).toEqual(["a:started", "a:ended"]);
    });

    it("handles the workflow's other instances, and starts the new one", async () => {
      const manager = setup([mailThenTag("a")]);
      await manager.processEvent(event("order.create", { id: "o1" }));
      await manager.processEvent(event("order.create", { id: "o2" }));
      actions = [];
      throttle("thanks", 1);
      await rejection(manager.processEvent(event("order.paid")));
      expect((await contexts()).map((c) => c.isCompleted).sort()).toEqual([false, true]);
      await manager.processEvent(event("order.paid"));
      expect((await contexts()).every((c) => c.isCompleted)).toBe(true);
      expect(actions).toEqual(["a:thanks", "a:thanks", "a:thanks"]);
    });

    it("keeps the state the node set before throwing", async () => {
      const seen = [];
      class Marking extends nodeTypes.Action {
        static create(node) {
          return new this(node);
        }
        async acceptEvent(e) {
          seen.push(this.getState().attempted);
          if (!this.getState().attempted) {
            this.updateState({ attempted: true });
            throw new RetryableError("response lost");
          }
          return super.acceptEvent(e);
        }
      }
      const manager = setup([oneShot("a", { type: "every_match" })], {
        nodeModels: { ...nodeTypes, Action: Marking },
      });
      await rejection(manager.processEvent(event("order.create")));
      await manager.processEvent(event("order.create"));
      expect(seen).toEqual([undefined, true]);
    });

    it("saves nothing when the host does not want the retry", async () => {
      const manager = setup([mailThenTag("a")], { isRetryableError: () => false });
      throttle("tag", 1);
      await manager.processEvent(event("order.create"));
      expect(await contexts()).toEqual([]);
    });

    it("repeats the attempt when the progress could not be saved", async () => {
      const manager = setup([mailThenTag("a")]);
      throttle("tag", 1);
      failOnce("save", "a");
      const error = await rejection(manager.processEvent(event("order.create")));
      expect(error.cause.message).toBe("throttled");
      expect(logs.some((l) => l.event === "instance.progress_not_saved")).toBe(true);
      await manager.processEvent(event("order.create"));
      expect(actions).toEqual(["a:mail", "a:tag", "a:mail", "a:tag"]);
    });

    it("does not save a wait whose timeout was not scheduled", async () => {
      const manager = setup([mailThenTag("a")]);
      scheduleError = "scheduler down" as any; // wrapped in a RetryableError
      await rejection(manager.processEvent(event("order.create")));
      expect(await contexts()).toEqual([]);
    });

    it("reaches the node when a scope loader throws it", async () => {
      let down = true;
      const loads = [];
      const flow = {
        ...WorkflowBuilder.create("c", "c")
          .addNode("start", "Trigger", { params: { event: "order.create" } })
          .addNode("mail", "Action", { params: { action: "mail" } })
          .addNode("check", "Condition", {
            conditions: {
              groups: [
                { operator: "all", conditions: [{ fact: "order.sum", operator: "greaterThan", value: 5 }] },
              ],
            },
          })
          .addNode("yes", "Action", { params: { action: "yes" } })
          .addNode("no", "Action", { params: { action: "no" } })
          .addEdge("start", "mail")
          .addEdge("mail", "check")
          .addEdge("check", "yes", { sourceHandle: "true" })
          .addEdge("check", "no", { sourceHandle: "false" })
          .build(),
        options: { frequency: { type: "every_match" } },
      };
      const manager = setup([flow], {
        scopeExtensions: {
          order: async () => {
            loads.push(down);
            if (down) throw new RetryableError("api throttled");
            return { sum: 10 };
          },
        },
      });
      await rejection(manager.processEvent(event("order.create")));
      down = false;
      await manager.processEvent(event("order.create"));
      expect(actions).toEqual(["c:mail", "c:yes"]);
      expect(loads).toEqual([true, false]);
      expect(logs.some((l) => l.event === "scope.extension.failed")).toBe(false);
    });
  });

  describe("subscriptions", () => {
    /** start -> wait for product.update of product:1 -> order.paid -> wait again */
    const twice: Workflow = {
      ...WorkflowBuilder.create("twice", "twice")
        .addNode("start", "Trigger", { params: { event: "order.create" } })
        .addNode("w1", "TriggerOrTimeout", {
          params: { event: "product.update", duration: HOUR, match: { subjectId: "product:1" } },
        })
        .addNode("w2", "TriggerOrTimeout", {
          params: { event: "product.update", duration: HOUR, match: { subjectId: "product:1" } },
        })
        .addNode("end", "Exit", {})
        .addEdge("start", "w1")
        .addNode("between", "Trigger", { params: { event: "order.paid" } })
        .addEdge("w1", "between", { sourceHandle: "trigger" })
        .addEdge("between", "w2")
        .addEdge("w2", "end", { sourceHandle: "trigger" })
        .build(),
      options: { frequency: { type: "every_match" } },
    };

    it("still schedules deliveries, and a redelivered copy advances once", async () => {
      const manager = setup([twice, orderFlow("b")]);
      await manager.processEvent(event("order.create"));
      scheduled = [];
      const update = event("product.update", { subjectId: "product:1" });

      memory.fail = (op, w) => (op === "read" && w === "b" ? "before" : undefined);
      await rejection(manager.processEvent(update));
      memory.fail = () => undefined;
      expect(scheduled).toHaveLength(1);
      expect((await manager.processEvent(scheduled[0])).delivered).toBe(true);

      await manager.processEvent(event("order.paid"));
      scheduled = [];
      await manager.processEvent(update);
      expect(scheduled).toHaveLength(1); // now addressed to w2
      expect((await manager.processEvent(scheduled[0])).delivered).toBe(false);
      expect((await contexts("twice"))[0].currentNodeId).toBe("w2");

      const next = event("product.update", { id: "evt-2", subjectId: "product:1" });
      scheduled = [];
      await manager.processEvent(next);
      expect((await manager.processEvent(scheduled[0])).delivered).toBe(true);
    });

    it("a failed subscription cleanup does not lose the hooks", async () => {
      const manager = setup([twice]);
      await manager.processEvent(event("order.create"));
      hooks = [];
      jest.spyOn(subscriptions, "delete").mockRejectedValue(new Error("down"));
      for (const id of ["u1", "u2"]) {
        scheduled = [];
        await manager.processEvent(event("product.update", { id, subjectId: "product:1" }));
        // The leftover subscription of w1 matches too; its copy is dropped.
        for (const copy of [...scheduled]) await manager.processEvent(copy);
        if (id === "u1") await manager.processEvent(event("order.paid"));
      }
      expect(hooks).toEqual(["twice:ended"]);
      expect(logs.some((l) => l.event === "subscription.cleanup_failed")).toBe(true);
    });
  });
});
