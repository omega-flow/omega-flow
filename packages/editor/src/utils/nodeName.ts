import type { Node } from "@omega-flow/types";
import type { NodeTypeDefinition } from "../context/types";
import type { TranslationFunction } from "../i18n/types";
import { resolveTranslation } from "../i18n/resolve";

/**
 * Effective name of a node: the user-defined `data.name`, falling back to the
 * node type. Mirrors the engine's `NodeModel.getName()` so what the editor
 * shows is exactly what `{{state.<name>.…}}` templates resolve against.
 */
export function getNodeName(node: Node): string {
  const name = (node.data as Record<string, unknown> | undefined)?.name;
  if (typeof name === "string" && name.trim() !== "") {
    return name.trim();
  }
  return node.type ?? node.id;
}

/**
 * Return `base` if no node already uses it as its effective name, otherwise
 * the first free `base 2`, `base 3`, … suffix. Keeps node names unique so
 * the canvas, the run history and the dynamic value picker can tell nodes
 * apart (references themselves use the node id).
 */
export function uniqueNodeName(base: string, nodes: Node[]): string {
  const taken = new Set(nodes.map((node) => getNodeName(node)));
  if (!taken.has(base)) {
    return base;
  }
  let suffix = 2;
  while (taken.has(`${base} ${suffix}`)) {
    suffix++;
  }
  return `${base} ${suffix}`;
}

/**
 * Name of a node added to the canvas: the node type's display label,
 * translated through `labelKey` like in the `NodesPanel` (falling back to
 * `label`, then to the type), made unique among `nodes`.
 */
export function defaultNodeName(
  nodeType: Pick<NodeTypeDefinition, "type" | "label" | "labelKey">,
  t: TranslationFunction,
  nodes: Node[]
): string {
  const base =
    resolveTranslation(t, nodeType.labelKey, nodeType.label) || nodeType.type;
  return uniqueNodeName(base, nodes);
}
