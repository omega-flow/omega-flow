// @ts-nocheck
import * as engine from "../../src";

describe("@omega-flow/engine public API", () => {
  it("exports the helpers custom nodes are built from", () => {
    // Custom Condition nodes need the evaluator to run the editor's
    // Conditions format against their own facts.
    expect(typeof engine.evaluateConditions).toBe("function");
    expect(typeof engine.resolveTemplate).toBe("function");
    expect(typeof engine.NodeModel).toBe("function");
    expect(typeof engine.WorkflowModel).toBe("function");
    expect(typeof engine.WorkflowManager).toBe("function");
  });

  it("exports a default logger that stays quiet below warn level", () => {
    const info = jest.spyOn(console, "log").mockImplementation(() => {});
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});

    engine.defaultLogger.debug("noisy", {});
    engine.defaultLogger.info("noisy", {});
    expect(info).not.toHaveBeenCalled();

    engine.defaultLogger.warn("something.odd", { a: 1 });
    expect(warn).toHaveBeenCalledWith("something.odd", { a: 1 });

    info.mockRestore();
    warn.mockRestore();
  });

  it("evaluates conditions from the public entry point", () => {
    const conditions = {
      groups: [
        {
          operator: "all",
          conditions: [
            { fact: "order.sum", operator: "greaterThan", value: 100 },
          ],
        },
      ],
    };
    expect(
      engine.evaluateConditions(conditions, { order: { sum: 150 } })
    ).toBe(true);
    expect(engine.evaluateConditions(conditions, { order: { sum: 50 } })).toBe(
      false
    );
  });
});

describe("trigger acceptance is overridable", () => {
  const { default: defaultNodeModels } = require("../../src/nodes");

  const node = (type, params) => ({ id: "n1", type, data: { params } });
  const event = (type, data = {}) => ({
    id: "e1",
    type,
    time: Date.now(),
    data,
  });

  it("Trigger delegates acceptance to matchesTriggerEvent", async () => {
    class OnlyEvenOrders extends defaultNodeModels.Trigger {
      matchesTriggerEvent(e) {
        return super.matchesTriggerEvent(e) && e.data.orderId % 2 === 0;
      }
    }

    const trigger = OnlyEvenOrders.create(
      node("Trigger", { event: "order.create" })
    );

    expect(await trigger.acceptEvent(event("order.create", { orderId: 2 }))).toBe(
      true
    );
    expect(await trigger.acceptEvent(event("order.create", { orderId: 3 }))).toBe(
      false
    );
    expect(await trigger.acceptEvent(event("order.edit", { orderId: 2 }))).toBe(
      false
    );
  });

  it("TriggerOrTimeout keeps its wait bookkeeping when the override rejects", async () => {
    class NeverMatches extends defaultNodeModels.TriggerOrTimeout {
      matchesTriggerEvent() {
        return false;
      }
    }

    const wait = NeverMatches.create(
      node("TriggerOrTimeout", { event: "order.paid", duration: 1000 })
    );

    const start = Date.now();
    // First visit starts the wait, as the built-in does
    expect(await wait.acceptEvent({ ...event("order.paid"), time: start })).toBe(
      false
    );
    // The rejected event must still be able to complete the timeout
    expect(
      await wait.acceptEvent({ ...event("order.paid"), time: start + 2000 })
    ).toBe(true);
    expect(wait.getState().resolvedBy).toBe("timeout");
  });
});
