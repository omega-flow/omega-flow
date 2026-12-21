import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Node, Workflow } from "@omega-flow/types";

import { WorkflowEditorProvider } from "../src/context/WorkflowEditorContext";
import { TranslationProvider, createTranslationFunction } from "../src/i18n";
import { DetailPanel } from "../src/components/DetailPanel";
import { defaultNodeTypes } from "../src/nodes";
import { defaultNodeName } from "../src/utils/nodeName";

const pos = { x: 0, y: 0 };
const typeOf = (type: string) => defaultNodeTypes.find((n) => n.type === type)!;

describe("defaultNodeName", () => {
  const english = createTranslationFunction({});
  const polish = createTranslationFunction({
    "nodeTypes.condition.label": "Warunek",
  });

  it("names a new node after its translated type label", () => {
    expect(defaultNodeName(typeOf("Condition"), polish, [])).toBe("Warunek");
    expect(defaultNodeName(typeOf("Condition"), english, [])).toBe("Condition");
    expect(defaultNodeName(typeOf("TriggerOrTimeout"), english, [])).toBe(
      "Trigger or Timeout",
    );
  });

  it("adds a number when the name is taken", () => {
    const nodes: Node[] = [
      { id: "a", type: "Condition", position: pos, data: { name: "Warunek" } },
      { id: "b", type: "Condition", position: pos, data: { name: "Warunek 2" } },
    ];
    expect(defaultNodeName(typeOf("Condition"), polish, nodes)).toBe("Warunek 3");
  });

  it("falls back to the type without a label", () => {
    expect(
      defaultNodeName({ type: "Custom", label: "" }, english, []),
    ).toBe("Custom");
  });
});

describe("DetailPanel type label", () => {
  const workflow = (data: Record<string, unknown>): Workflow => ({
    id: "w",
    name: "W",
    flow: {
      nodes: [
        { id: "t", type: "Trigger", position: pos, data, selected: true } as Node,
      ],
      edges: [],
    },
    options: { frequency: { type: "one_time" } },
  });

  const render = (data: Record<string, unknown>) =>
    renderToStaticMarkup(
      <TranslationProvider
        translations={{ "nodeTypes.trigger.label": "Wyzwalacz" }}
      >
        <WorkflowEditorProvider workflow={workflow(data)}>
          <DetailPanel />
        </WorkflowEditorProvider>
      </TranslationProvider>,
    );

  it("translates the type label of an unnamed node", () => {
    const html = render({});
    expect(html).toContain("Wyzwalacz");
    expect(html).not.toMatch(/>Trigger</);
  });

  it("shows the node's own name over the translated type", () => {
    const html = render({ name: "Start" });
    expect(html).toContain(">Start<");
    expect(html).toContain(">Wyzwalacz<");
  });
});
