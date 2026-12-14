// @ts-nocheck
import {
  findScopeReferences,
  scopeNamespaceOf,
  buildResolutionScope,
} from "../../src/engine/resolutionScope";
import {
  evaluateConditions,
  findConditionScopeReferences,
} from "../../src/nodes/conditionEvaluator";
import NodeModel from "../../src/engine/NodeModel";
import defaultNodeModels from "../../src/nodes";

describe("scope references", () => {
  it("finds template roots anywhere in a value", () => {
    expect(
      findScopeReferences({
        a: "{{order.id}}",
        b: ["x {{ client.tags[0] }} y", { c: "{{items[2].sku}}{{order.sum}}" }],
        d: 5,
        e: "order.plain-string-is-not-a-reference",
      }).sort()
    ).toEqual(["client", "items", "order"]);
    expect(findScopeReferences(undefined)).toEqual([]);
  });

  it("takes the root of a path", () => {
    expect(scopeNamespaceOf("order.sum")).toBe("order");
    expect(scopeNamespaceOf(" items[0].id")).toBe("items");
    expect(scopeNamespaceOf("plain")).toBe("plain");
  });

  it("finds condition fact roots and value templates", () => {
    const conditions = {
      groups: [
        {
          operator: "all",
          conditions: [
            { fact: "order.sum", operator: "greaterThan", value: "{{limits.min}}" },
            { fact: "legacyFlat", operator: "equal", value: 1 },
          ],
        },
      ],
    };
    expect(findConditionScopeReferences(conditions).sort()).toEqual([
      "limits",
      "order",
    ]);
    expect(findConditionScopeReferences(undefined)).toEqual([]);
  });

  it("evaluates facts of host namespaces against the scope", () => {
    const scope = buildResolutionScope([], undefined, undefined, {
      order: { tags: ["VIP"] },
      event: { hijack: true },
    });
    expect(scope.event).toEqual({});
    const conditions = {
      groups: [
        {
          operator: "all",
          conditions: [{ fact: "order.tags", operator: "contains", value: "VIP" }],
        },
      ],
    };
    expect(evaluateConditions(conditions, {}, scope)).toBe(true);
    // A namespace present but unloaded (undefined) never falls back to facts
    const unloaded = buildResolutionScope([], undefined, undefined, {
      order: undefined,
    });
    expect(
      evaluateConditions(conditions, { order: { tags: ["VIP"] } }, unloaded)
    ).toBe(false);
  });
});

describe("NodeModel.stateFields", () => {
  it("is empty unless the model declares it", () => {
    const node = new defaultNodeModels.Action({ id: "a", type: "Action", data: {} });
    expect(node.getStateFields()).toEqual([]);
  });

  it("accepts the list and the function form shared with the editor", () => {
    class FixedModel extends NodeModel {
      static stateFields = [{ path: "count", type: "number" }];
    }
    class DynamicModel extends NodeModel {
      static stateFields = (node) =>
        Object.keys(node.data.params).map((key) => ({ path: `out.${key}` }));
    }
    class BrokenModel extends NodeModel {
      static stateFields = () => {
        throw new Error("boom");
      };
    }
    expect(new FixedModel({ id: "1", data: {} }).getStateFields()).toEqual([
      { path: "count", type: "number" },
    ]);
    expect(
      new DynamicModel({ id: "2", data: { params: { a: 1, b: 2 } } }).getStateFields()
    ).toEqual([{ path: "out.a" }, { path: "out.b" }]);
    expect(new BrokenModel({ id: "3", data: {} }).getStateFields()).toEqual([]);
  });
});

describe("findScopeReferences on hostile input", () => {
  it("stays linear on unterminated placeholders", () => {
    const started = Date.now();
    expect(findScopeReferences(`{{{{${" ".repeat(50000)}z`)).toEqual([]);
    expect(findScopeReferences("{{  order.id }} and {{client.tags}}")).toEqual([
      "order",
      "client",
    ]);
    expect(Date.now() - started).toBeLessThan(500);
  });
});
