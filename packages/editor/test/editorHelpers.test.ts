import type { NodeChange } from "@xyflow/react";
import { countConditionRules } from "../src/utils/conditions";
import { isEditNodeChange } from "../src/utils/nodeChanges";
import { computePopoverPlacement } from "../src/utils/popover";

describe("countConditionRules (Condition node canvas summary)", () => {
  it("counts rules across groups of the shared Conditions format", () => {
    expect(
      countConditionRules({
        groups: [
          { operator: "all", conditions: [{ fact: "a", operator: "equal", value: 1 }] },
          {
            operator: "any",
            conditions: [
              { fact: "b", operator: "equal", value: 1 },
              { fact: "c", operator: "equal", value: 1 },
            ],
          },
        ],
      })
    ).toBe(3);
  });

  it("treats empty or missing conditions as no rules", () => {
    expect(countConditionRules(undefined)).toBe(0);
    expect(countConditionRules({ groups: [] })).toBe(0);
    expect(countConditionRules({ groups: [{ operator: "all" }] })).toBe(0);
  });

  it("still reads the legacy { all, any } shape", () => {
    expect(countConditionRules({ all: [{}, {}], any: [{}] })).toBe(3);
  });
});

describe("isEditNodeChange (dirty tracking)", () => {
  const change = (c: Record<string, unknown>) => c as unknown as NodeChange;

  it("ignores the measurements ReactFlow emits when a workflow opens", () => {
    expect(
      isEditNodeChange(
        change({ id: "1", type: "dimensions", dimensions: { width: 150, height: 60 } })
      )
    ).toBe(false);
    expect(
      isEditNodeChange(
        change({ id: "1", type: "dimensions", dimensions: { width: 150, height: 60 }, setAttributes: true })
      )
    ).toBe(false);
  });

  it("ignores selection", () => {
    expect(isEditNodeChange(change({ id: "1", type: "select", selected: true }))).toBe(false);
  });

  it("counts moves, removals and user resizes as edits", () => {
    expect(
      isEditNodeChange(change({ id: "1", type: "position", position: { x: 1, y: 2 }, dragging: true }))
    ).toBe(true);
    expect(isEditNodeChange(change({ id: "1", type: "remove" }))).toBe(true);
    expect(
      isEditNodeChange(
        change({ id: "1", type: "dimensions", dimensions: { width: 200, height: 60 }, resizing: true })
      )
    ).toBe(true);
  });
});

describe("computePopoverPlacement (dynamic value picker menu)", () => {
  const viewport = { width: 1200, height: 800 };

  it("opens below, right-aligned with the field", () => {
    const p = computePopoverPlacement(
      { top: 100, bottom: 130, left: 600, right: 900 },
      viewport
    );
    expect(p).toEqual({ placement: "below", top: 132, right: 300, maxHeight: 320 });
  });

  it("caps the height to the room left below", () => {
    const p = computePopoverPlacement(
      { top: 500, bottom: 530, left: 600, right: 900 },
      viewport
    );
    expect(p.placement).toBe("below");
    expect(p.maxHeight).toBe(800 - 530 - 2 - 8);
  });

  it("flips upwards near the bottom of the viewport", () => {
    const p = computePopoverPlacement(
      { top: 700, bottom: 730, left: 600, right: 900 },
      viewport
    );
    expect(p.placement).toBe("above");
    expect(p.bottom).toBe(800 - 700 + 2);
    expect(p.top).toBeUndefined();
    expect(p.maxHeight).toBe(320);
  });

  it("keeps a narrow-left field's menu inside the viewport", () => {
    const p = computePopoverPlacement(
      { top: 100, bottom: 130, left: 10, right: 120 },
      viewport
    );
    // right edge pulled in so the 200px-wide menu does not cross the left edge
    expect(viewport.width - p.right).toBeGreaterThanOrEqual(200 + 8);
  });
});
