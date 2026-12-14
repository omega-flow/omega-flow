import type { Event } from "@omega-flow/types";

import type NodeModel from "./NodeModel";

/**
 * The object all dynamic values (`{{path}}` templates, prefixed condition
 * facts) resolve against. Built fresh by the WorkflowModel before every node
 * call, so `state` always reflects what earlier nodes wrote — including
 * writes made earlier in the same event's processing chain.
 *
 * Besides the three engine-owned namespaces, a host can add its own through
 * scope extensions (`WorkflowManagerConfig.scopeExtensions`); those appear
 * here as extra top-level keys (e.g. `order`, `client`).
 */
export type ResolutionScope = {
  /** Data payload of the event currently being processed */
  event: Record<string, unknown>;
  /**
   * Data payload of the event that started this workflow instance. While the
   * start node evaluates an event, that event is the trigger candidate and is
   * exposed here (the same value as `services.instance.triggerEvent`).
   */
  trigger: Record<string, unknown>;
  /**
   * Every node's saved state, keyed by node id. References always use the
   * id — stable across renames; node names (`data.name`) are display-only
   * and never bound here.
   */
  state: Record<string, unknown>;
  /**
   * Host namespaces added by scope extensions. A lazy namespace is
   * `undefined` until it has been loaded (see `NodeModel.loadScope`).
   */
  [namespace: string]: unknown;
};

/** Namespaces owned by the engine; scope extensions can never replace them. */
export const ENGINE_SCOPE_NAMESPACES: readonly string[] = [
  "event",
  "trigger",
  "state",
];

/** An empty scope, used when a node runs outside a workflow (e.g. unit tests). */
export function emptyResolutionScope(): ResolutionScope {
  return { event: {}, trigger: {}, state: {} };
}

/**
 * Build the resolution scope for one node call.
 *
 * @param nodes - All nodes of the workflow (their state is exposed)
 * @param event - The event currently being processed
 * @param triggerEvent - The event that started the instance (or, while the
 *          start node evaluates, the trigger candidate)
 * @param extensions - Already resolved host namespaces to add. Keys that
 *          collide with an engine namespace are ignored.
 */
export function buildResolutionScope(
  nodes: NodeModel[],
  event: Event | undefined,
  triggerEvent: Event | undefined,
  extensions?: Record<string, unknown>
): ResolutionScope {
  const scope: ResolutionScope = {
    event: {},
    trigger: {},
    state: {},
  };
  if (extensions) {
    for (const [name, value] of Object.entries(extensions)) {
      if (!ENGINE_SCOPE_NAMESPACES.includes(name)) {
        scope[name] = value;
      }
    }
  }
  scope.event = asRecord(event?.data);
  scope.trigger = asRecord(triggerEvent?.data);
  scope.state = buildStateScope(nodes);
  return scope;
}

/**
 * Key every node's state by node id. Ids are the only reference format —
 * node names are a display concern and renaming must never break templates.
 */
export function buildStateScope(nodes: NodeModel[]): Record<string, unknown> {
  const state: Record<string, unknown> = {};
  for (const node of nodes) {
    state[node.getId()] = node.getState();
  }
  return state;
}

// One quantifier, trimmed in code: see PLACEHOLDER in nodes/templateResolver.
const TEMPLATE_PLACEHOLDER = /\{\{([^{}]+)\}\}/g;

/**
 * Root namespace of a dot-notation path: `order.tags` → `order`,
 * `items[0].id` → `items`.
 */
export function scopeNamespaceOf(path: string): string {
  return path.trim().split(/[.[]/, 1)[0];
}

/**
 * List the scope namespaces referenced by `{{path}}` templates anywhere in a
 * value (strings, arrays and plain objects are walked). Used to load only
 * the lazy namespaces a node actually needs.
 *
 * Condition facts are bare paths, not templates — callers that evaluate
 * facts add their roots with {@link scopeNamespaceOf}.
 */
export function findScopeReferences(value: unknown): string[] {
  const found = new Set<string>();
  const walk = (current: unknown) => {
    if (typeof current === "string") {
      if (!current.includes("{{")) {
        return;
      }
      for (const match of current.matchAll(TEMPLATE_PLACEHOLDER)) {
        const root = scopeNamespaceOf(match[1].trim());
        if (root) {
          found.add(root);
        }
      }
      return;
    }
    if (Array.isArray(current)) {
      current.forEach(walk);
      return;
    }
    if (current !== null && typeof current === "object") {
      Object.values(current).forEach(walk);
    }
  };
  walk(value);
  return [...found];
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}
