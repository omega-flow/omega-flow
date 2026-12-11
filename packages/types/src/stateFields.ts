import type { Node } from "@xyflow/react";

/**
 * One field a node type promises to write into its state at runtime.
 *
 * This is the contract behind `{{state.<nodeId>.<path>}}` references: the
 * editor's dynamic value picker offers the declared fields, and the engine
 * node model that writes the state carries the same declaration
 * (`static stateFields`). Keep a host node's declaration in one React-free
 * module and import it on both sides so they cannot drift.
 */
export interface StateFieldDefinition {
  /** Path under `state.<nodeId>`, e.g. `"resolvedParams.price"` */
  path: string;
  /** Display label; defaults to {@link path} */
  label?: string;
  /**
   * Optional translation key for the label, resolved through the editor's
   * translation function (falls back to {@link label}, then {@link path}).
   */
  labelKey?: string;
  /** Value type hint, usable by inputs to filter offered fields */
  type?: StateFieldType;
}

/** Value type hint of a {@link StateFieldDefinition}. */
export type StateFieldType =
  | "string"
  | "number"
  | "boolean"
  | "object"
  | "array"
  | "any";

/**
 * How a node type declares its state fields: a fixed list, or a function of
 * the concrete node when the fields depend on its configuration (e.g. an
 * Action exposes `resolvedParams.<key>` for each configured param).
 */
export type StateFieldsDeclaration =
  | StateFieldDefinition[]
  | ((node: Node) => StateFieldDefinition[]);

/**
 * Evaluate a {@link StateFieldsDeclaration} for one node. Returns an empty
 * list for a missing declaration or when the function form throws.
 */
export function resolveStateFields(
  declaration: StateFieldsDeclaration | undefined | null,
  node: Node
): StateFieldDefinition[] {
  if (!declaration) {
    return [];
  }
  if (typeof declaration === "function") {
    try {
      return declaration(node) ?? [];
    } catch {
      return [];
    }
  }
  return declaration;
}
