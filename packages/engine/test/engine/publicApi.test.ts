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
